// Pure helpers shared by the Blob -> S3/R2 media migration scripts.
// No I/O here except through injected `fetch` / S3 client, so every step is testable.

export const BLOB_API = 'https://blob.vercel-storage.com'
export const BLOB_API_VERSION = '7'
export const MEDIA_FILE_ROUTE = '/api/media/file/'
const BLOB_HOST_SUFFIX = '.public.blob.vercel-storage.com'

export function parseArgs(argv) {
  const opts = { apply: false, prefix: 'media/', concurrency: 4 }
  for (const arg of argv) {
    if (arg === '--apply') opts.apply = true
    else if (arg === '--dry-run') opts.apply = false
    else if (arg.startsWith('--prefix=')) opts.prefix = arg.slice('--prefix='.length)
    else if (arg.startsWith('--concurrency=')) {
      const n = Number(arg.slice('--concurrency='.length))
      if (!Number.isInteger(n) || n < 1 || n > 32) throw new Error('--concurrency must be 1..32')
      opts.concurrency = n
    } else throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

export function requireEnv(env, keys) {
  const missing = keys.filter((key) => !env[key]?.trim())
  if (missing.length) throw new Error(`Missing environment variables: ${missing.join(', ')}`)
}

// Lists every Blob object under `prefix`, following the encoded `cursor` pagination.
export async function* listBlobs({ token, prefix = '', fetchImpl = fetch, limit = 1000 }) {
  let cursor
  do {
    const params = new URLSearchParams({ limit: String(limit) })
    if (prefix) params.set('prefix', prefix)
    if (cursor) params.set('cursor', cursor)
    const response = await fetchImpl(`${BLOB_API}/?${params}`, {
      headers: { authorization: `Bearer ${token}`, 'x-api-version': BLOB_API_VERSION },
    })
    if (!response.ok) throw new Error(`Blob list failed with HTTP ${response.status}`)
    const page = await response.json()
    for (const blob of page.blobs ?? []) yield blob
    cursor = page.hasMore ? page.cursor : undefined
  } while (cursor)
}

// Returns the size of an existing object, or null when it does not exist.
export async function headObjectSize(client, HeadObjectCommand, bucket, key) {
  try {
    const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
    return Number(head.ContentLength)
  } catch (error) {
    const status = error?.$metadata?.httpStatusCode
    if (error?.name === 'NotFound' || error?.name === 'NoSuchKey' || status === 404) return null
    throw error
  }
}

// Copy plan for one object: skip when the target already holds the same size.
export function planObject(blob, targetSize) {
  if (targetSize === null) return 'copy'
  return targetSize === Number(blob.size) ? 'skip' : 'overwrite'
}

export async function runPool(items, concurrency, worker) {
  const queue = [...items]
  const runners = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) await worker(queue.shift())
  })
  await Promise.all(runners)
}

export async function migrateBlobs({
  blobs,
  client,
  commands,
  bucket,
  apply,
  concurrency = 4,
  fetchImpl = fetch,
  log = () => {},
}) {
  const { HeadObjectCommand, PutObjectCommand } = commands
  const summary = { total: 0, skipped: 0, copied: 0, planned: 0, failed: 0, bytes: 0 }
  await runPool(blobs, concurrency, async (blob) => {
    summary.total++
    const key = blob.pathname
    try {
      const action = planObject(blob, await headObjectSize(client, HeadObjectCommand, bucket, key))
      if (action === 'skip') {
        summary.skipped++
        return
      }
      if (!apply) {
        summary.planned++
        summary.bytes += Number(blob.size) || 0
        log(`${action}: ${key} (${blob.size} bytes)`)
        return
      }
      const response = await fetchImpl(blob.downloadUrl ?? blob.url)
      if (!response.ok) throw new Error(`download HTTP ${response.status}`)
      const body = Buffer.from(await response.arrayBuffer())
      if (body.length !== Number(blob.size)) throw new Error('downloaded size mismatch')
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentLength: body.length,
          ContentType: response.headers.get('content-type') ?? 'application/octet-stream',
          CacheControl: 'public, max-age=31536000, immutable',
        }),
      )
      summary.copied++
      summary.bytes += body.length
      log(`${action === 'copy' ? 'copied' : 'replaced'}: ${key}`)
    } catch (error) {
      summary.failed++
      log(`failed: ${key}: ${error instanceof Error ? error.message : 'unknown error'}`)
    }
  })
  return summary
}

// Absolute Vercel Blob URL under media/ -> Payload file route. Anything else -> null.
export function rewriteBlobURL(value) {
  if (typeof value !== 'string' || !value) return null
  let url
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || !url.hostname.endsWith(BLOB_HOST_SUFFIX)) return null
  const match = /^\/media\/([^/]+)$/.exec(url.pathname)
  if (!match) return null
  return `${MEDIA_FILE_ROUTE}${match[1]}`
}

// Media URL columns: `url` plus Payload's flattened `sizes_<name>_url` columns.
export function isMediaURLColumn(name) {
  return name === 'url' || /^sizes_[a-z0-9_]+_url$/.test(name)
}

// Builds the list of updates for rows of { id, <column>: value }.
export function planURLRewrites(rows, columns) {
  const updates = []
  const unmapped = []
  for (const row of rows) {
    for (const column of columns) {
      const value = row[column]
      if (typeof value !== 'string' || !value.includes(BLOB_HOST_SUFFIX)) continue
      const next = rewriteBlobURL(value)
      if (next) updates.push({ id: row.id, column, from: value, to: next })
      else unmapped.push({ id: row.id, column, value })
    }
  }
  return { updates, unmapped }
}

export function quoteIdent(name) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unsafe SQL identifier: ${name}`)
  return `"${name}"`
}
