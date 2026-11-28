// Media gateway: serves the R2 bucket bound as MEDIA over HTTP, without any S3 key.
//
//   GET|HEAD /media/<key>   public, immutable cache, ETag, Range, conditional requests
//   PUT      /media/<key>   Bearer MEDIA_GATEWAY_TOKEN, Content-Length <= MAX_UPLOAD_BYTES,
//                           optional `If-None-Match: *` (412 when the key exists)
//   DELETE   /media/<key>   Bearer MEDIA_GATEWAY_TOKEN, idempotent (204)
//
// Keys keep the `media/<filename>` layout already used by Vercel Blob and the R2 copy,
// so the objects are served unchanged. Nothing outside `media/` is reachable.

export const KEY_PREFIX = 'media/'
export const MAX_KEY_LENGTH = 512
export const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024
export const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'
export const ALLOWED_CONTENT_TYPES = [
  'image/avif',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/svg+xml',
  'image/webp',
  'application/pdf',
  'video/mp4',
  'video/webm',
]

const encoder = new TextEncoder()

function text(status, body, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  })
}

// Returns the object key for a request path, or null when the path is not a media key.
export function objectKey(pathname) {
  let key
  try {
    key = decodeURIComponent(pathname.replace(/^\/+/, ''))
  } catch {
    return null
  }
  if (!key.startsWith(KEY_PREFIX) || key.length <= KEY_PREFIX.length) return null
  if (key.length > MAX_KEY_LENGTH) return null
  // No traversal, empty segments, backslashes or control characters.
  if (key.split('/').some((part) => part === '' || part === '.' || part === '..')) return null
  if (/[\\\u0000-\u001f\u007f]/.test(key)) return null
  return key
}

async function digest(value) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))
}

// Constant-time comparison: both sides are hashed first, so length leaks nothing.
export async function sameSecret(given, expected) {
  const [a, b] = await Promise.all([digest(given), digest(expected)])
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i]
  return diff === 0
}

async function authorize(request, env) {
  const expected = env.MEDIA_GATEWAY_TOKEN
  if (!expected) return text(503, 'Writes are disabled: MEDIA_GATEWAY_TOKEN is not set.')
  const header = request.headers.get('authorization') ?? ''
  const match = /^Bearer (.+)$/.exec(header)
  if (!match || !(await sameSecret(match[1], expected)))
    return text(401, 'Unauthorized', { 'www-authenticate': 'Bearer' })
  return null
}

function maxUploadBytes(env) {
  const parsed = Number.parseInt(env.MAX_UPLOAD_BYTES ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_UPLOAD_BYTES
}

function objectHeaders(object) {
  const headers = new Headers()
  object.writeHttpMetadata(headers)
  headers.set('etag', object.httpEtag)
  headers.set('accept-ranges', 'bytes')
  headers.set('cache-control', IMMUTABLE_CACHE)
  headers.set('x-content-type-options', 'nosniff')
  if (object.uploaded) headers.set('last-modified', new Date(object.uploaded).toUTCString())
  return headers
}

async function read(request, env, key) {
  const head = request.method === 'HEAD'
  const object = head
    ? await env.MEDIA.head(key)
    : await env.MEDIA.get(key, { range: request.headers, onlyIf: request.headers })
  if (!object) return text(404, 'Not found')
  const headers = objectHeaders(object)
  const ifNoneMatch = request.headers.get('if-none-match')
  if (ifNoneMatch && ifNoneMatch.split(',').some((tag) => tag.trim() === object.httpEtag))
    return new Response(null, { status: 304, headers })
  if (head) {
    headers.set('content-length', String(object.size))
    return new Response(null, { status: 200, headers })
  }
  // A failed precondition (If-Match, If-Unmodified-Since...) returns metadata without a body.
  if (!('body' in object) || !object.body) return new Response(null, { status: 412, headers })
  const range = object.range
  if (range && request.headers.has('range')) {
    const offset = range.offset ?? (range.suffix !== undefined ? object.size - range.suffix : 0)
    const length = range.length ?? range.suffix ?? object.size - offset
    headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${object.size}`)
    headers.set('content-length', String(length))
    return new Response(object.body, { status: 206, headers })
  }
  headers.set('content-length', String(object.size))
  return new Response(object.body, { status: 200, headers })
}

async function write(request, env, key) {
  const denied = await authorize(request, env)
  if (denied) return denied
  const declared = request.headers.get('content-length')
  if (declared === null || !/^\d+$/.test(declared)) return text(411, 'Content-Length is required.')
  const size = Number(declared)
  if (size === 0) return text(400, 'Empty body.')
  if (size > maxUploadBytes(env)) return text(413, 'Payload too large.')
  const contentType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (!ALLOWED_CONTENT_TYPES.includes(contentType)) return text(415, 'Unsupported content type.')
  const createOnly = request.headers.get('if-none-match') === '*'
  const object = await env.MEDIA.put(key, request.body, {
    httpMetadata: { contentType, cacheControl: IMMUTABLE_CACHE },
    ...(createOnly ? { onlyIf: new Headers({ 'if-none-match': '*' }) } : {}),
  })
  if (!object) return text(412, 'An object already exists under this key.')
  return new Response(JSON.stringify({ key, size: object.size, etag: object.httpEtag }), {
    status: 201,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

async function remove(request, env, key) {
  const denied = await authorize(request, env)
  if (denied) return denied
  await env.MEDIA.delete(key)
  return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
}

export async function handleRequest(request, env) {
  const url = new URL(request.url)
  if (url.pathname === '/' || url.pathname === '/health') return text(200, 'ok')
  const key = objectKey(url.pathname)
  if (!key) return text(404, 'Not found')
  switch (request.method) {
    case 'GET':
    case 'HEAD':
      return read(request, env, key)
    case 'PUT':
      return write(request, env, key)
    case 'DELETE':
      return remove(request, env, key)
    default:
      return text(405, 'Method not allowed', { allow: 'GET, HEAD, PUT, DELETE' })
  }
}

const worker = {
  fetch(request, env) {
    return handleRequest(request, env)
  },
}
export default worker
