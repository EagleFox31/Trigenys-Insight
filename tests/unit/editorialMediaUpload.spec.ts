// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import type { PayloadRequest } from 'payload'
import { executeEditorialOperation } from '@/automation/service'
import {
  uploadOriginalEditorialMedia,
  uploadOriginalSocialMedia,
} from '@/automation/socialMediaUpload'

vi.mock('@payload-config', () => ({ default: {} }))
vi.mock('@/automation/socialMediaUpload', () => ({
  uploadOriginalEditorialMedia: vi.fn(async () => ({ ok: true, id: 72, reused: false })),
  uploadOriginalSocialMedia: vi.fn(async () => ({ ok: true, id: 73, reused: false })),
}))

function fixture() {
  const payload = {
    find: vi.fn(async () => ({ docs: [] })),
    create: vi.fn(async () => ({ id: 74, url: '/local-cover.png' })),
  }
  return { payload, req: { payload } as unknown as PayloadRequest }
}

async function input(width = 1600, height = 900, filename = 'hero.png') {
  const data = await sharp({
    create: { width, height, channels: 3, background: '#d7c8ad' },
  })
    .png()
    .toBuffer()
  return {
    operation: 'upload-media' as const,
    filename,
    mimeType: 'image/png' as const,
    alt: 'Reviewed original editorial illustration',
    dataBase64: data.toString('base64'),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('BLOB_READ_WRITE_TOKEN', '')
  vi.stubEnv('MEDIA_GATEWAY_URL', '')
  vi.stubEnv('MEDIA_GATEWAY_TOKEN', '')
  vi.stubEnv('S3_BUCKET', '')
  vi.stubEnv('S3_ACCESS_KEY_ID', '')
  vi.stubEnv('S3_SECRET_ACCESS_KEY', '')
})
afterEach(() => vi.unstubAllEnvs())

describe('editorial upload entry point after the storage migration', () => {
  for (const backend of ['gateway', 's3', 'vercel-blob']) {
    describe(backend, () => {
      beforeEach(() => {
        if (backend === 'gateway') {
          vi.stubEnv('MEDIA_GATEWAY_URL', 'https://media.example.workers.dev')
          vi.stubEnv('MEDIA_GATEWAY_TOKEN', 'test-gateway-token')
        } else if (backend === 's3') {
          vi.stubEnv('S3_BUCKET', 'test-insight-media')
        } else {
          vi.stubEnv('BLOB_READ_WRITE_TOKEN', 'test-blob-token')
        }
      })

      it('routes Hero bytes through the canonical durable upload without a Blob dependency', async () => {
        const f = fixture()
        const media = await input()
        await expect(executeEditorialOperation(f.req, media)).resolves.toMatchObject({ id: 72 })
        expect(uploadOriginalEditorialMedia).toHaveBeenCalledWith(
          f.req,
          expect.objectContaining({
            data: Buffer.from(media.dataBase64, 'base64'),
            alt: media.alt,
            mimeType: media.mimeType,
          }),
          { width: 1600, height: 900 },
        )
        expect(uploadOriginalSocialMedia).not.toHaveBeenCalled()
        expect(f.payload.create).not.toHaveBeenCalled()
      })

      it('keeps the original social-banner path and archive protection', async () => {
        const f = fixture()
        const banner = await input(1080, 1350, '00-PRINCIPAL_social-fr.png')
        await expect(executeEditorialOperation(f.req, banner)).resolves.toMatchObject({ id: 73 })
        expect(uploadOriginalSocialMedia).toHaveBeenCalledWith(
          f.req,
          expect.objectContaining({ data: Buffer.from(banner.dataBase64, 'base64') }),
        )
        await expect(
          executeEditorialOperation(f.req, { ...banner, filename: 'ARCHIVE_social-fr.png' }),
        ).rejects.toMatchObject({ code: 'social_asset_archived_or_missing' })
        expect(uploadOriginalSocialMedia).toHaveBeenCalledTimes(1)
        expect(f.payload.create).not.toHaveBeenCalled()
      })
    })
  }

  it('still rejects production uploads with no durable storage before creating a record', async () => {
    const f = fixture()
    await expect(executeEditorialOperation(f.req, await input())).rejects.toMatchObject({
      code: 'durable_media_storage_unavailable',
    })
    expect(f.payload.find).not.toHaveBeenCalled()
    expect(f.payload.create).not.toHaveBeenCalled()
    expect(uploadOriginalEditorialMedia).not.toHaveBeenCalled()
  })

  it('retains local filesystem uploads for development only', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    const f = fixture()
    const media = await input()
    await expect(executeEditorialOperation(f.req, media)).resolves.toMatchObject({ id: 74 })
    expect(f.payload.create).toHaveBeenCalledWith(
      expect.objectContaining({
        file: expect.objectContaining({ data: Buffer.from(media.dataBase64, 'base64') }),
      }),
    )
    expect(uploadOriginalEditorialMedia).not.toHaveBeenCalled()
  })

  it('rejects incomplete gateway configuration without falling back to Blob or the filesystem', async () => {
    vi.stubEnv('MEDIA_GATEWAY_URL', 'https://media.example.workers.dev')
    vi.stubEnv('BLOB_READ_WRITE_TOKEN', 'test-blob-token')
    const f = fixture()
    await expect(executeEditorialOperation(f.req, await input())).rejects.toThrow(
      /MEDIA_GATEWAY_TOKEN/,
    )
    expect(f.payload.create).not.toHaveBeenCalled()
    expect(uploadOriginalEditorialMedia).not.toHaveBeenCalled()
  })
})
