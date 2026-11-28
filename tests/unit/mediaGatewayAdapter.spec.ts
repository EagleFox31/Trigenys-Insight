// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { PayloadRequest } from 'payload'
import { DEFAULT_MEDIA_GATEWAY_URL, mediaGatewayHosts, resolveMediaStorage } from '@/storage/config'
import { gatewayAdapter, gatewayClient } from '@/storage/gatewayAdapter'
import { createGatewayMediaStore, mediaObjectStore } from '@/storage/mediaObjectStore'
import { CLIENT_UPLOAD_HANDLERS, mediaStoragePlugin } from '@/storage/mediaPlugin'
import { uploadOriginalEditorialMedia } from '@/automation/socialMediaUpload'
import { publicMediaURL } from '@/integrations/buffer/socialAsset'

const URL_ = 'https://media.example.workers.dev'
const TOKEN = 'gateway-secret-value'
const gateway = { kind: 'gateway' as const, url: URL_, token: TOKEN }
const r2 = { S3_BUCKET: 'insight-media', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' }

function fakeFetch(status = 201, body: BodyInit | null = null, headers: HeadersInit = {}) {
  return vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(body, { status, headers }),
  )
}

describe('media gateway selection', () => {
  it('takes priority over S3 and Blob and normalizes the origin', () => {
    expect(
      resolveMediaStorage({
        ...r2,
        BLOB_READ_WRITE_TOKEN: 'blob',
        MEDIA_GATEWAY_URL: `${URL_}/`,
        MEDIA_GATEWAY_TOKEN: TOKEN,
      }),
    ).toEqual(gateway)
  })
  it('requires both variables, https and a plain origin, without echoing the token', () => {
    expect(() => resolveMediaStorage({ MEDIA_GATEWAY_URL: URL_ })).toThrow(/MEDIA_GATEWAY_TOKEN/)
    let message = ''
    try {
      resolveMediaStorage({ MEDIA_GATEWAY_TOKEN: TOKEN })
    } catch (error) {
      message = String(error)
    }
    expect(message).toMatch(/MEDIA_GATEWAY_URL/)
    expect(message).not.toContain(TOKEN)
    const env = (url: string) => ({ MEDIA_GATEWAY_URL: url, MEDIA_GATEWAY_TOKEN: TOKEN })
    expect(() => resolveMediaStorage(env('http://media.example'))).toThrow(/https/)
    expect(() => resolveMediaStorage(env(`${URL_}?x=1`))).toThrow(/plain origin/)
    expect(resolveMediaStorage(env('http://localhost:8787'))).toMatchObject({
      url: 'http://localhost:8787',
    })
  })
  it('allows the default and the configured Worker hosts', () => {
    expect([...mediaGatewayHosts({})]).toEqual([new URL(DEFAULT_MEDIA_GATEWAY_URL).hostname])
    expect(mediaGatewayHosts({ MEDIA_GATEWAY_URL: URL_ }).has('media.example.workers.dev')).toBe(
      true,
    )
  })
  it('keeps the import map stable and disables local storage in gateway mode', async () => {
    const config = await mediaStoragePlugin(gateway)({
      collections: [{ slug: 'media', fields: [], upload: true }],
    } as never)
    expect(Object.keys(config.admin?.dependencies ?? {})).toEqual(
      expect.arrayContaining([...CLIENT_UPLOAD_HANDLERS]),
    )
    const media = config.collections?.find((c) => c.slug === 'media')
    expect(media?.upload).toMatchObject({ disableLocalStorage: true })
    expect(media?.fields.some((field) => 'name' in field && field.name === 'prefix')).toBe(true)
    expect(mediaObjectStore(gateway)?.kind).toBe('gateway')
  })
})

describe('media gateway adapter', () => {
  const adapter = (fetchImpl: typeof fetch) =>
    gatewayAdapter(gateway, fetchImpl)({ collection: { slug: 'media' } as never, prefix: 'media' })

  it('points public URLs at the Worker', () => {
    const generated = adapter(fakeFetch()).generateURL?.({
      collection: {} as never,
      data: {},
      filename: 'a b.png',
      prefix: 'media',
    })
    expect(generated).toBe(`${URL_}/media/a%20b.png`)
  })
  it('uploads and deletes with the bearer token', async () => {
    const fetchImpl = fakeFetch()
    const a = adapter(fetchImpl as never)
    const data = { prefix: 'media' }
    await a.handleUpload({
      clientUploadContext: undefined,
      collection: {} as never,
      data,
      file: { buffer: Buffer.from('png'), filename: 'x.png', filesize: 3, mimeType: 'image/png' },
      req: {} as never,
    })
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe(`${URL_}/media/x.png`)
    expect(init?.method).toBe('PUT')
    expect(init?.headers).toMatchObject({
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'image/png',
      'content-length': '3',
    })
    await a.handleDelete({
      collection: {} as never,
      doc: { prefix: 'media' } as never,
      filename: 'x.png',
      req: {} as never,
    })
    expect(fetchImpl.mock.calls[1][1]).toMatchObject({ method: 'DELETE' })
  })
  it('reports gateway failures without the token', async () => {
    const client = gatewayClient(gateway, fakeFetch(413, 'Payload too large.') as never)
    const error = await client.put('media/x.png', Buffer.from('x'), 'image/png').catch((e) => e)
    expect(String(error)).toMatch(/413/)
    expect(String(error)).not.toContain(TOKEN)
    await expect(gatewayClient(gateway, fakeFetch(404) as never).delete('media/x')).resolves.toBe(
      undefined,
    )
  })
  it('proxies the static route with range and conditional headers', async () => {
    const fetchImpl = fakeFetch(206, 'ng', {
      'content-type': 'image/png',
      'content-range': 'bytes 1-2/3',
      etag: '"e"',
    })
    const req = {
      headers: new Headers({ range: 'bytes=1-2', cookie: 'payload-token=x' }),
      searchParams: new URLSearchParams(),
    } as unknown as PayloadRequest
    const response = await adapter(fetchImpl as never).staticHandler(req, {
      params: { collection: 'media', filename: 'x.png' },
    })
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 1-2/3')
    const forwarded = fetchImpl.mock.calls[0][1]?.headers as Headers
    expect(forwarded.get('range')).toBe('bytes=1-2')
    expect(forwarded.has('cookie')).toBe(false)
    expect(forwarded.has('authorization')).toBe(false)
  })
})

describe('original upload through the gateway', () => {
  it('stores a create-only object and persists the absolute Worker URL', async () => {
    const payload = {
      find: vi.fn(async () => ({ docs: [] })),
      create: vi.fn(async () => ({ id: 80 })),
      update: vi.fn(async () => ({ id: 80 })),
    }
    const fetchImpl = fakeFetch()
    const gatewayURL = DEFAULT_MEDIA_GATEWAY_URL
    const store = createGatewayMediaStore(
      { ...gateway, url: gatewayURL },
      fetchImpl as never,
      () => 'abc',
    )
    const result = await uploadOriginalEditorialMedia(
      { payload } as unknown as PayloadRequest,
      { name: 'banner.webp', data: Buffer.from('x'), alt: 'Alt', mimeType: 'image/webp' },
      { width: 1080, height: 1350 },
      store,
    )
    const url = `${gatewayURL}/media/banner-abc.webp`
    expect(result).toMatchObject({ id: 80, url, reused: false })
    expect(fetchImpl.mock.calls[0][1]?.headers).toMatchObject({ 'if-none-match': '*' })
    expect(publicMediaURL(url)).toBe(url)
  })
})
