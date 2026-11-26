// Storage targets for the media migration that need no S3 access key: the Cloudflare R2
// REST API (with the `wrangler login` OAuth token) and, as a fallback, the wrangler CLI.
// Both expose size(key) -> bytes | null and put({ key, body, contentType, cacheControl }).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4'

export class TargetAuthError extends Error {}

// Each key segment is percent-encoded; the slashes of the key are kept.
export function encodeObjectKey(key) {
  return key.split('/').map(encodeURIComponent).join('/')
}

export function r2RestTarget({
  accountId,
  bucket,
  token,
  fetchImpl = fetch,
  api = CLOUDFLARE_API,
}) {
  const objectURL = (key) =>
    `${api}/accounts/${accountId}/r2/buckets/${bucket}/objects/${encodeObjectKey(key)}`
  const auth = { authorization: `Bearer ${token}` }
  const check = (response, action) => {
    if (response.status === 401 || response.status === 403)
      throw new TargetAuthError(`R2 API refused the token (${action}: HTTP ${response.status})`)
    if (!response.ok) throw new Error(`R2 API ${action}: HTTP ${response.status}`)
  }
  return {
    kind: 'r2-rest',
    async size(key) {
      const response = await fetchImpl(objectURL(key), { headers: auth })
      if (response.status === 404) {
        await response.body?.cancel?.()
        return null
      }
      check(response, 'get')
      const length = response.headers.get('content-length')
      if (length !== null) {
        await response.body?.cancel?.()
        return Number(length)
      }
      return (await response.arrayBuffer()).byteLength
    },
    async put({ key, body, contentType, cacheControl }) {
      const response = await fetchImpl(objectURL(key), {
        method: 'PUT',
        headers: {
          ...auth,
          'content-type': contentType,
          'cache-control': cacheControl,
          'content-length': String(body.length),
        },
        body,
      })
      check(response, 'put')
      await response.body?.cancel?.()
    },
  }
}

// wrangler reports a missing object on stderr; any other failure is an error.
const NOT_FOUND = /not found|does not exist|NoSuchKey|10007/i

export function wranglerTarget({ bucket, run, tmpDir = os.tmpdir() }) {
  return {
    kind: 'wrangler',
    async size(key) {
      const result = run(['r2', 'object', 'get', `${bucket}/${key}`, '--pipe', '--remote'], {
        encoding: 'buffer',
      })
      if (result.status === 0) return Buffer.byteLength(result.stdout)
      if (NOT_FOUND.test(String(result.stderr))) return null
      throw new Error(`wrangler r2 object get failed (exit ${result.status})`)
    },
    async put({ key, body, contentType, cacheControl }) {
      const dir = fs.mkdtempSync(path.join(tmpDir, 'r2-put-'))
      const file = path.join(dir, 'object')
      try {
        fs.writeFileSync(file, body)
        const result = run([
          'r2',
          'object',
          'put',
          `${bucket}/${key}`,
          '--file',
          file,
          '--content-type',
          contentType,
          '--cache-control',
          cacheControl,
          '--remote',
        ])
        if (result.status !== 0)
          throw new Error(`wrangler r2 object put failed (exit ${result.status})`)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}

// Uses the primary target until it refuses its credentials, then the fallback for good.
export function fallbackTarget(primary, makeFallback, onSwitch = () => {}) {
  let active = primary
  let fallback
  const call = async (method, arg) => {
    if (active === primary) {
      try {
        return await primary[method](arg)
      } catch (error) {
        if (!(error instanceof TargetAuthError)) throw error
        fallback ??= makeFallback()
        if (active === primary) onSwitch(error)
        active = fallback
      }
    }
    return active[method](arg)
  }
  return {
    get kind() {
      return active.kind
    },
    size: (key) => call('size', key),
    put: (item) => call('put', item),
  }
}
