// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PayloadRequest } from 'payload'
import { PutObjectCommand } from '@aws-sdk/client-s3'
import { resolveMediaStorage, s3ClientConfig, mediaFileURL } from '@/storage/config'
import {
  createBlobMediaStore,
  createS3MediaStore,
  mediaObjectStore,
  uniqueFilename,
} from '@/storage/mediaObjectStore'
import { CLIENT_UPLOAD_HANDLERS, mediaStoragePlugin } from '@/storage/mediaPlugin'
import { uploadOriginalEditorialMedia } from '@/automation/socialMediaUpload'
import { publicMediaURL } from '@/integrations/buffer/socialAsset'

const r2 = {
  S3_BUCKET: 'insight-media',
  S3_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
  S3_ACCESS_KEY_ID: 'key-id',
  S3_SECRET_ACCESS_KEY: 'key-secret',
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('media storage selection', () => {
  it('selects S3 when a bucket is configured, with region auto by default', () => {
    expect(resolveMediaStorage({ ...r2, BLOB_READ_WRITE_TOKEN: 'blob' })).toEqual({
      kind: 's3',
      bucket: 'insight-media',
      region: 'auto',
      endpoint: r2.S3_ENDPOINT,
      credentials: { accessKeyId: 'key-id', secretAccessKey: 'key-secret' },
    })
    expect(resolveMediaStorage({ ...r2, S3_REGION: 'eu-west-3' })).toMatchObject({
      region: 'eu-west-3',
    })
  })
  it('falls back to Vercel Blob with a token, then to local storage', () => {
    expect(resolveMediaStorage({ BLOB_READ_WRITE_TOKEN: 'blob' })).toEqual({
      kind: 'vercel-blob',
      token: 'blob',
    })
    expect(resolveMediaStorage({ S3_BUCKET: '  ', BLOB_READ_WRITE_TOKEN: '' })).toEqual({
      kind: 'local',
    })
  })
  it('rejects half-configured credentials and insecure endpoints without echoing secrets', () => {
    expect(() => resolveMediaStorage({ S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'secret-id' })).toThrow(
      /S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY/,
    )
    expect(() => resolveMediaStorage({ S3_BUCKET: 'b', S3_ENDPOINT: 'http://r2.example' })).toThrow(
      /https/,
    )
    try {
      resolveMediaStorage({ S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'secret-id' })
    } catch (error) {
      expect(String(error)).not.toContain('secret-id')
    }
  })
  it('builds an R2-compatible client configuration', () => {
    const config = resolveMediaStorage(r2)
    if (config.kind !== 's3') throw new Error('expected s3')
    expect(s3ClientConfig(config)).toMatchObject({
      region: 'auto',
      endpoint: r2.S3_ENDPOINT,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    })
  })
  it('registers both client upload handlers whichever adapter is active', async () => {
    for (const env of [r2, { BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_store_random' }, {}]) {
      const config = await mediaStoragePlugin(resolveMediaStorage(env))({
        collections: [{ slug: 'media', fields: [], upload: true }],
      } as never)
      expect(Object.keys(config.admin?.dependencies ?? {})).toEqual(
        expect.arrayContaining([...CLIENT_UPLOAD_HANDLERS]),
      )
    }
  })
  it('creates no object store in local mode', () => {
    expect(mediaObjectStore({ kind: 'local' })).toBeNull()
    expect(mediaObjectStore({ kind: 'vercel-blob', token: 't' })?.kind).toBe('vercel-blob')
    expect(mediaObjectStore(resolveMediaStorage(r2))?.kind).toBe('s3')
  })
})

describe('media object stores', () => {
  const data = Buffer.from('original bytes')
  it('writes S3 objects under media/ with a unique, non-overwriting key', async () => {
    const send = vi.fn(async (_command: unknown) => ({}))
    const store = createS3MediaStore({ send } as never, 'insight-media', () => 'Ab1-_x')
    expect(await store.putUnique({ name: 'cover.webp', data, contentType: 'image/webp' })).toEqual(
      { filename: 'cover-Ab1x.webp', url: '/api/media/file/cover-Ab1x.webp' },
    )
    const command = send.mock.calls[0]?.[0] as unknown as PutObjectCommand
    expect(command.input).toMatchObject({
      Bucket: 'insight-media',
      Key: 'media/cover-Ab1x.webp',
      ContentType: 'image/webp',
      ContentLength: data.length,
      IfNoneMatch: '*',
    })
  })
  it('keeps the historical Blob put contract', async () => {
    const put = vi.fn(async () => ({
      url: 'https://x.public.blob.vercel-storage.com/media/cover-r4nd.webp',
      pathname: 'media/cover-r4nd.webp',
    }))
    const store = createBlobMediaStore('token', put as never)
    expect(await store.putUnique({ name: 'cover.webp', data, contentType: 'image/webp' })).toEqual(
      {
        url: 'https://x.public.blob.vercel-storage.com/media/cover-r4nd.webp',
        filename: 'cover-r4nd.webp',
      },
    )
    expect(put).toHaveBeenCalledWith(
      'media/cover.webp',
      data,
      expect.objectContaining({ addRandomSuffix: true, allowOverwrite: false, access: 'public' }),
    )
  })
  it('derives unique filenames without unsafe characters', () => {
    expect(uniqueFilename('a.b.png', 'x/y+z')).toBe('a.b-xyz.png')
    expect(uniqueFilename('noext', 'abc')).toBe('noext-abc')
    expect(mediaFileURL('a b.png')).toBe('/api/media/file/a%20b.png')
  })
  it('turns the Payload file route into an absolute public URL for Buffer', () => {
    expect(publicMediaURL('/api/media/file/cover-Ab1x.webp')).toBe(
      'https://insight.trigenys.com/api/media/file/cover-Ab1x.webp',
    )
  })
})

describe('original upload through S3', () => {
  const input = { name: 'banner.webp', data: Buffer.from('x'), alt: 'Alt', mimeType: 'image/webp' as const }
  function fixture() {
    const payload = {
      find: vi.fn(async () => ({ docs: [] })),
      create: vi.fn(async () => ({ id: 80 })),
      update: vi.fn(async () => ({ id: 80 })),
    }
    return { payload, req: { payload } as unknown as PayloadRequest }
  }
  it('persists the Payload file route for the canonical original', async () => {
    const f = fixture()
    const send = vi.fn(async () => ({}))
    const store = createS3MediaStore({ send } as never, 'insight-media', () => 'abc')
    const url = '/api/media/file/banner-abc.webp'
    expect(
      await uploadOriginalEditorialMedia(f.req, input, { width: 1080, height: 1350 }, store),
    ).toMatchObject({ id: 80, url, reused: false })
    expect(f.payload.update).toHaveBeenCalledWith(
      expect.objectContaining({
        context: { skipCloudStorage: true },
        data: expect.objectContaining({
          filename: 'banner-abc.webp',
          prefix: 'media',
          url,
          sizes: expect.objectContaining({
            og: expect.objectContaining({ filename: 'banner-abc.webp', url }),
          }),
        }),
      }),
    )
  })
  it('fails closed when no object store is configured', async () => {
    const f = fixture()
    await expect(
      uploadOriginalEditorialMedia(f.req, input, { width: 1080, height: 1350 }, null),
    ).rejects.toMatchObject({ code: 'social_original_upload_failed' })
    expect(f.payload.update).not.toHaveBeenCalled()
  })
  it('hides S3 errors behind the stable error code', async () => {
    const f = fixture()
    const send = vi.fn(async () => {
      throw new Error('PreconditionFailed key-secret')
    })
    const store = createS3MediaStore({ send } as never, 'insight-media')
    await expect(
      uploadOriginalEditorialMedia(f.req, input, { width: 1080, height: 1350 }, store),
    ).rejects.toMatchObject({ message: 'social_original_upload_failed' })
  })
})
