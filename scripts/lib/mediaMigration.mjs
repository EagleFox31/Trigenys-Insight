import { createHash } from 'node:crypto'
// Pure helpers shared by the Blob -> S3/R2 media migration scripts.
// No I/O here except through injected `fetch` / S3 / pg clients, so every step is testable.

export const BLOB_API = 'https://blob.vercel-storage.com'
export const BLOB_API_VERSION = '7'
export const MEDIA_FILE_ROUTE = '/api/media/file/'
const BLOB_HOST_SUFFIX = '.public.blob.vercel-storage.com'

// Value of --neon-role=<role>, a Postgres role name.
export function parseNeonRole(arg) {
  const role = arg.slice('--neon-role='.length)
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(role))
    throw new Error('--neon-role must be a role name')
  return role
}

export function parseArgs(argv) {
  /** @type {{ apply: boolean, prefix: string, concurrency: number, neonRole?: string }} */
  const opts = { apply: false, prefix: 'media/', concurrency: 4 }
  for (const arg of argv) {
    if (arg === '--apply') opts.apply = true
    else if (arg === '--dry-run') opts.apply = false
    else if (arg.startsWith('--prefix=')) opts.prefix = arg.slice('--prefix='.length)
    else if (arg.startsWith('--neon-role=')) opts.neonRole = parseNeonRole(arg)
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

// Normalised identity of a Blob URL (host + decoded path), or null for anything else.
export function normalizeBlobURL(value) {
  if (typeof value !== 'string' || !value) return null
  let url
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || !url.hostname.endsWith(BLOB_HOST_SUFFIX)) return null
  try {
    return `${url.hostname}${decodeURIComponent(url.pathname)}`
  } catch {
    return null
  }
}

// Media URL columns: `url` plus Payload's flattened `sizes_<name>_url` columns.
export function isMediaURLColumn(name) {
  return name === 'url' || /^sizes_[a-z0-9_]+_url$/.test(name)
}

// `url` -> `filename`, `sizes_<name>_url` -> `sizes_<name>_filename`.
export function filenameColumnFor(urlColumn) {
  return urlColumn === 'url' ? 'filename' : urlColumn.replace(/_url$/, '_filename')
}

export function quoteIdent(name) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unsafe SQL identifier: ${name}`)
  return `"${name}"`
}

// Reads the media URL and filename columns through a pg-compatible client.
export async function loadMediaRows(client, table = 'media') {
  const { rows: columnRows } = await client.query(
    `select column_name from information_schema.columns
      where table_schema = current_schema() and table_name = $1`,
    [table],
  )
  const names = new Set(columnRows.map((row) => row.column_name))
  const urlColumns = [...names].filter(isMediaURLColumn).sort()
  if (!urlColumns.length) throw new Error(`No URL columns found on table ${table}`)
  const filenameColumns = urlColumns.map(filenameColumnFor).filter((name) => names.has(name))
  const selected = ['id', ...urlColumns, ...filenameColumns].map(quoteIdent).join(', ')
  const { rows } = await client.query(`select ${selected} from ${quoteIdent(table)}`)
  return { rows, urlColumns }
}

// Blob references held by media rows: one entry per (row, URL column) holding a Blob
// URL, with the Payload filename that names the object under the S3 adapter.
export const PAYLOAD_FILE_PATH = '/api/media/file/'

/** @param {unknown} value */
export function isPayloadFileURL(value) {
  return typeof value === 'string' && value.startsWith(PAYLOAD_FILE_PATH)
}

export function mediaReferences(rows, urlColumns) {
  const refs = []
  for (const row of rows) {
    for (const column of urlColumns) {
      const url = row[column]
      // Relative Payload URLs (/api/media/file/<filename>) are served from the storage
      // adapter too, so their object must be copied even though no Blob URL is stored.
      if (!normalizeBlobURL(url) && !isPayloadFileURL(url)) continue
      const filename = row[filenameColumnFor(column)]
      refs.push({
        id: row.id,
        column,
        url,
        filename: typeof filename === 'string' && filename ? filename : null,
      })
    }
  }
  return refs
}

// Decides which Blob object lands under which bucket key.
//
// With database references (`refs` array): each referenced Blob URL is copied to
// `<prefix><filename>` from the same row, the key the S3 adapter reads. Several Blob
// objects can share a listing `pathname` (re-uploads under a new random suffix); only
// the one whose URL the database references is copied. Unreferenced objects are counted,
// not copied.
//
// Without database (`refs === null`): keys fall back to the listing `pathname`, and paths
// held by several objects are returned in `arbitrate` without choosing any of them.
export function planCopies(blobs, refs, prefix = 'media/') {
  const byPathname = new Map()
  for (const blob of blobs) {
    const group = byPathname.get(blob.pathname) ?? []
    group.push(blob)
    byPathname.set(blob.pathname, group)
  }
  const copies = []
  const arbitrate = []
  if (refs === null) {
    for (const [key, group] of byPathname) {
      if (group.length === 1) copies.push({ key, blob: group[0] })
      else arbitrate.push({ key, candidates: group.map((blob) => blob.url), reason: 'no database' })
    }
    return { copies, arbitrate, missing: [], unreferenced: 0 }
  }
  const byURL = new Map(blobs.map((blob) => [normalizeBlobURL(blob.url), blob]))
  const chosen = new Map()
  const conflicted = new Set()
  const missing = []
  for (const ref of refs) {
    if (!ref.filename) {
      missing.push({ ...ref, reason: 'no filename' })
      continue
    }
    const key = `${prefix}${ref.filename}`
    let blob = byURL.get(normalizeBlobURL(ref.url))
    if (!blob) {
      const group = byPathname.get(key) ?? []
      if (group.length > 1) {
        arbitrate.push({
          key,
          candidates: group.map((item) => item.url),
          reason: 'referenced URL not listed',
        })
        conflicted.add(key)
        continue
      }
      blob = group[0]
    }
    if (!blob) {
      missing.push({ ...ref, reason: 'object not found' })
      continue
    }
    const previous = chosen.get(key)
    if (previous && previous !== blob) {
      arbitrate.push({
        key,
        candidates: [previous.url, blob.url],
        reason: 'conflicting references',
      })
      conflicted.add(key)
      continue
    }
    chosen.set(key, blob)
  }
  for (const [key, blob] of chosen) if (!conflicted.has(key)) copies.push({ key, blob })
  const used = new Set(copies.map((item) => item.blob))
  return {
    copies,
    arbitrate,
    missing,
    unreferenced: blobs.filter((blob) => !used.has(blob)).length,
  }
}

// Settles arbitrations whose candidates are byte-identical: copying any of them gives
// the same object, so the first is kept. Others stay to arbitrate. Without a database
// (`no database`) nothing is settled, since the key itself is provisional.
/**
 * @param {{ key: string, candidates: string[], reason: string }[]} arbitrate
 * @param {{ url: string }[]} blobs
 * @param {(url: string) => Promise<Uint8Array>} fetchBytes
 */
export async function settleIdentical(arbitrate, blobs, fetchBytes) {
  const byURL = new Map(blobs.map((blob) => [blob.url, blob]))
  const copies = []
  const remaining = []
  for (const item of arbitrate) {
    const group = item.candidates.map((url) => byURL.get(url))
    if (item.reason === 'no database' || group.some((blob) => !blob)) {
      remaining.push(item)
      continue
    }
    const digests = new Set()
    for (const url of item.candidates)
      digests.add(
        createHash('sha256')
          .update(await fetchBytes(url))
          .digest('hex'),
      )
    if (digests.size === 1) copies.push({ key: item.key, blob: group[0] })
    else remaining.push(item)
  }
  return { copies, remaining }
}

// S3 target ({ size, put }) over an AWS SDK client.
export function s3Target({ client, commands, bucket }) {
  const { HeadObjectCommand, PutObjectCommand } = commands
  return {
    size: (key) => headObjectSize(client, HeadObjectCommand, bucket, key),
    put: ({ key, body, contentType, cacheControl }) =>
      client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentLength: body.length,
          ContentType: contentType,
          CacheControl: cacheControl,
        }),
      ),
  }
}

export const MEDIA_CACHE_CONTROL = 'public, max-age=31536000, immutable'

// Copies planned items ({ key, blob }) to a target exposing size(key) -> bytes | null and
// put({ key, body, contentType, cacheControl }). Idempotent per key. For compatibility,
// an S3 client, its commands and a bucket may be passed instead of a target.
/**
 * @param {{ items: any[], apply: boolean, target?: any, client?: any, commands?: any, bucket?: string,
 *   concurrency?: number, fetchImpl?: typeof fetch, log?: (line: string) => void }} options
 */
export async function migrateBlobs({
  items,
  target,
  client,
  commands,
  bucket,
  apply,
  concurrency = 4,
  fetchImpl = fetch,
  log = () => {},
}) {
  const store = target ?? s3Target({ client, commands, bucket })
  const summary = { total: 0, skipped: 0, copied: 0, planned: 0, failed: 0, bytes: 0 }
  await runPool(items, concurrency, async ({ key, blob }) => {
    summary.total++
    try {
      const action = planObject(blob, await store.size(key))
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
      await store.put({
        key,
        body,
        contentType: response.headers.get('content-type') ?? 'application/octet-stream',
        cacheControl: MEDIA_CACHE_CONTROL,
      })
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

// Rewrite target: the public origin of the media gateway Worker (`<origin>/media/<filename>`),
// or null for Payload's file route (`/api/media/file/<filename>`, S3 adapter).
export function rewriteTarget(gatewayURL) {
  if (gatewayURL == null) return null
  let url
  try {
    url = new URL(gatewayURL)
  } catch {
    throw new Error('Gateway URL must be an absolute https URL.')
  }
  if (url.protocol !== 'https:' || url.search || url.hash || url.username || url.password)
    throw new Error('Gateway URL must be a plain https origin.')
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

// Blob URL -> URL of the row's stored filename on the target (gateway origin, or the
// Payload file route when `gatewayOrigin` is null). Both serve `media/<filename>`, so the
// stored filename is used, not the Blob URL basename (which carries an extra random
// suffix for image sizes). Anything else -> null.
/** @param {unknown} value @param {unknown} filename @param {string | null} [gatewayOrigin] */
export function rewriteBlobURL(value, filename, gatewayOrigin = null) {
  const id = normalizeBlobURL(value)
  if (!id || !id.slice(id.indexOf('/')).startsWith('/media/')) return null
  if (typeof filename !== 'string' || !filename) return null
  const encoded = encodeURIComponent(filename)
  return gatewayOrigin ? `${gatewayOrigin}/media/${encoded}` : `${MEDIA_FILE_ROUTE}${encoded}`
}

// Builds the list of updates for rows of { id, <url column>, <filename column> }.
/** @param {Record<string, unknown>[]} rows @param {string[]} columns @param {string | null} [gatewayOrigin] */
export function planURLRewrites(rows, columns, gatewayOrigin = null) {
  const updates = []
  const unmapped = []
  for (const row of rows) {
    for (const column of columns) {
      const value = row[column]
      if (typeof value !== 'string' || !value.includes(BLOB_HOST_SUFFIX)) continue
      const next = rewriteBlobURL(value, row[filenameColumnFor(column)], gatewayOrigin)
      if (next) updates.push({ id: row.id, column, from: value, to: next })
      else unmapped.push({ id: row.id, column, value })
    }
  }
  return { updates, unmapped }
}
