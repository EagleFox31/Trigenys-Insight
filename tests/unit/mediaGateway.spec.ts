// @vitest-environment node
import { describe, expect, it } from 'vitest'
import worker, {
  IMMUTABLE_CACHE,
  objectKey,
  sameSecret,
} from '../../workers/media-gateway/handlers.mjs'

type Stored = { body: Uint8Array; contentType?: string; etag: string; uploaded: Date }
type Range = { offset?: number; length?: number; suffix?: number }

// In-memory stand-in for the R2 binding: the subset of the API the gateway uses.
function fakeBucket() {
  const objects = new Map<string, Stored>()
  let version = 0
  const meta = (key: string, stored: Stored) => ({
    key,
    size: stored.body.byteLength,
    httpEtag: `"${stored.etag}"`,
    uploaded: stored.uploaded,
    writeHttpMetadata(headers: Headers) {
      if (stored.contentType) headers.set('content-type', stored.contentType)
    },
  })
  const parseRange = (headers: Headers, size: number): Range | undefined => {
    const match = /^bytes=(\d*)-(\d*)$/.exec(headers.get('range') ?? '')
    if (!match) return undefined
    if (match[1] === '') return { suffix: Number(match[2]) }
    const offset = Number(match[1])
    const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
    return { offset, length: end - offset + 1 }
  }
  return {
    objects,
    async head(key: string) {
      const stored = objects.get(key)
      return stored ? meta(key, stored) : null
    },
    async get(key: string, options: { range?: Headers; onlyIf?: Headers } = {}) {
      const stored = objects.get(key)
      if (!stored) return null
      const ifMatch = options.onlyIf?.get('if-match')
      if (ifMatch && ifMatch !== `"${stored.etag}"`) return meta(key, stored)
      const range = options.range ? parseRange(options.range, stored.body.byteLength) : undefined
      let bytes = stored.body
      if (range?.suffix !== undefined) bytes = bytes.slice(bytes.byteLength - range.suffix)
      else if (range) bytes = bytes.slice(range.offset, (range.offset ?? 0) + (range.length ?? 0))
      return { ...meta(key, stored), range, body: new Response(bytes).body }
    },
    async put(
      key: string,
      body: ReadableStream | null,
      options: { httpMetadata?: { contentType?: string }; onlyIf?: Headers } = {},
    ) {
      if (options.onlyIf?.get('if-none-match') === '*' && objects.has(key)) return null
      const bytes = new Uint8Array(await new Response(body).arrayBuffer())
      const stored = {
        body: bytes,
        contentType: options.httpMetadata?.contentType,
        etag: `v${++version}`,
        uploaded: new Date('2026-11-28T00:00:00Z'),
      }
      objects.set(key, stored)
      return meta(key, stored)
    },
    async delete(key: string) {
      objects.delete(key)
    },
  }
}

const TOKEN = 'test-gateway-token'
const BASE = 'https://gateway.test'
function setup(env: Record<string, unknown> = {}) {
  const bucket = fakeBucket()
  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`${BASE}${path}`, init), {
      MEDIA: bucket,
      MEDIA_GATEWAY_TOKEN: TOKEN,
      ...env,
    }) as Promise<Response>
  return { bucket, call }
}
const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4, 5, 6])
const put = (body: Uint8Array, headers: Record<string, string> = {}) => ({
  method: 'PUT',
  body,
  headers: {
    authorization: `Bearer ${TOKEN}`,
    'content-type': 'image/png',
    'content-length': String(body.byteLength),
    ...headers,
  },
})

describe('media gateway keys and secrets', () => {
  it('serves only media/ keys and rejects traversal', () => {
    expect(objectKey('/media/cover.webp')).toBe('media/cover.webp')
    expect(objectKey('/media/a%20b.png')).toBe('media/a b.png')
    expect(objectKey('/media/')).toBeNull()
    expect(objectKey('/other/cover.webp')).toBeNull()
    expect(objectKey('/media/../secret')).toBeNull()
    expect(objectKey('/media/%2e%2e/secret')).toBeNull()
    expect(objectKey('/media//x.png')).toBeNull()
    expect(objectKey('/media/%E0%A4%A')).toBeNull()
    expect(objectKey(`/media/${'a'.repeat(600)}`)).toBeNull()
  })
  it('compares secrets without depending on their length', async () => {
    expect(await sameSecret(TOKEN, TOKEN)).toBe(true)
    expect(await sameSecret('x', TOKEN)).toBe(false)
    expect(await sameSecret(`${TOKEN}x`, TOKEN)).toBe(false)
  })
})

describe('media gateway writes', () => {
  it('requires the bearer token for PUT and DELETE', async () => {
    const { call, bucket } = setup()
    const anonymous = await call('/media/x.png', {
      ...put(png),
      headers: { 'content-type': 'image/png' },
    })
    expect(anonymous.status).toBe(401)
    const wrong = await call('/media/x.png', put(png, { authorization: 'Bearer nope' }))
    expect(wrong.status).toBe(401)
    expect((await call('/media/x.png', { method: 'DELETE' })).status).toBe(401)
    expect(bucket.objects.size).toBe(0)
  })
  it('refuses writes when no token is configured', async () => {
    const { call } = setup({ MEDIA_GATEWAY_TOKEN: undefined })
    expect((await call('/media/x.png', put(png))).status).toBe(503)
  })
  it('stores an upload with its content type and the immutable cache policy', async () => {
    const { call, bucket } = setup()
    const response = await call('/media/x.png', put(png))
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({ key: 'media/x.png', size: png.byteLength })
    expect(bucket.objects.get('media/x.png')?.contentType).toBe('image/png')
  })
  it('enforces the size limit, the content type and create-only uploads', async () => {
    const { call } = setup({ MAX_UPLOAD_BYTES: '4' })
    expect((await call('/media/x.png', put(png))).status).toBe(413)
    const small = new Uint8Array([1, 2])
    expect((await call('/media/x.html', put(small, { 'content-type': 'text/html' }))).status).toBe(
      415,
    )
    expect((await call('/media/x.png', put(small, { 'if-none-match': '*' }))).status).toBe(201)
    expect((await call('/media/x.png', put(small, { 'if-none-match': '*' }))).status).toBe(412)
  })
  it('deletes idempotently', async () => {
    const { call, bucket } = setup()
    await call('/media/x.png', put(png))
    const auth = { authorization: `Bearer ${TOKEN}` }
    expect((await call('/media/x.png', { method: 'DELETE', headers: auth })).status).toBe(204)
    expect((await call('/media/x.png', { method: 'DELETE', headers: auth })).status).toBe(204)
    expect(bucket.objects.size).toBe(0)
  })
})

describe('media gateway reads', () => {
  it('serves objects publicly with an immutable cache, an ETag and byte ranges', async () => {
    const { call } = setup()
    await call('/media/x.png', put(png))
    const full = await call('/media/x.png')
    expect(full.status).toBe(200)
    expect(full.headers.get('cache-control')).toBe(IMMUTABLE_CACHE)
    expect(full.headers.get('content-type')).toBe('image/png')
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(png)
    const etag = full.headers.get('etag') ?? ''
    expect(etag).toMatch(/^".+"$/)

    const partial = await call('/media/x.png', { headers: { range: 'bytes=2-5' } })
    expect(partial.status).toBe(206)
    expect(partial.headers.get('content-range')).toBe(`bytes 2-5/${png.byteLength}`)
    expect(new Uint8Array(await partial.arrayBuffer())).toEqual(png.slice(2, 6))

    const suffix = await call('/media/x.png', { headers: { range: 'bytes=-3' } })
    expect(suffix.status).toBe(206)
    expect(suffix.headers.get('content-range')).toBe(`bytes 7-9/${png.byteLength}`)

    const cached = await call('/media/x.png', { headers: { 'if-none-match': etag } })
    expect(cached.status).toBe(304)
    expect(await cached.text()).toBe('')
  })
  it('answers HEAD without a body and 404 for missing or foreign keys', async () => {
    const { call } = setup()
    await call('/media/x.png', put(png))
    const head = await call('/media/x.png', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe(String(png.byteLength))
    expect((await call('/media/missing.png')).status).toBe(404)
    expect((await call('/secret.txt')).status).toBe(404)
    expect((await call('/media/x.png', { method: 'POST' })).status).toBe(405)
  })
})
