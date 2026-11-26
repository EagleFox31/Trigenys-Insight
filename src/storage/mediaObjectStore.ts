import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { put } from '@vercel/blob'
import {
  MEDIA_PREFIX,
  type MediaStorageConfig,
  mediaFileURL,
  resolveMediaStorage,
  s3ClientConfig,
} from './config'

export type MediaContentType = 'image/png' | 'image/jpeg' | 'image/webp'

export type StoredMediaObject = {
  // URL persisted on the media record (absolute Blob URL, or the Payload file route).
  url: string
  // Final object filename, without the prefix.
  filename: string
}

// Minimal write surface the editorial automation needs: store new bytes under a
// fresh, never-overwritten `media/<stem>-<suffix><ext>` key.
export interface MediaObjectStore {
  readonly kind: 's3' | 'vercel-blob'
  putUnique(input: {
    name: string
    data: Buffer
    contentType: MediaContentType
  }): Promise<StoredMediaObject>
}

type BlobPut = typeof put

export function createBlobMediaStore(token: string, putImpl: BlobPut = put): MediaObjectStore {
  return {
    kind: 'vercel-blob',
    async putUnique({ name, data, contentType }) {
      const uploaded = await putImpl(`${MEDIA_PREFIX}/${name}`, data, {
        token,
        access: 'public',
        addRandomSuffix: true,
        allowOverwrite: false,
        contentType,
      })
      return { url: uploaded.url, filename: path.posix.basename(uploaded.pathname) }
    },
  }
}

type S3Send = Pick<S3Client, 'send'>

export function uniqueFilename(name: string, suffix = randomBytes(12).toString('base64url')) {
  const ext = path.posix.extname(name)
  const stem = ext ? name.slice(0, -ext.length) : name
  return `${stem}-${suffix.replace(/[^A-Za-z0-9]/g, '')}${ext}`
}

export function createS3MediaStore(
  client: S3Send,
  bucket: string,
  suffix: () => string = () => randomBytes(12).toString('base64url'),
): MediaObjectStore {
  return {
    kind: 's3',
    async putUnique({ name, data, contentType }) {
      const filename = uniqueFilename(name, suffix())
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: `${MEDIA_PREFIX}/${filename}`,
          Body: data,
          ContentType: contentType,
          ContentLength: data.length,
          // Never overwrite an existing object (conditional write).
          IfNoneMatch: '*',
        }),
      )
      return { url: mediaFileURL(filename), filename }
    },
  }
}

let cachedS3: { key: string; client: S3Client } | undefined

export function mediaObjectStore(
  config: MediaStorageConfig = resolveMediaStorage(),
): MediaObjectStore | null {
  if (config.kind === 'vercel-blob') return createBlobMediaStore(config.token)
  if (config.kind !== 's3') return null
  const key = `${config.endpoint ?? ''}|${config.region}|${config.credentials?.accessKeyId ?? ''}`
  if (cachedS3?.key !== key) cachedS3 = { key, client: new S3Client(s3ClientConfig(config)) }
  return createS3MediaStore(cachedS3.client, config.bucket)
}
