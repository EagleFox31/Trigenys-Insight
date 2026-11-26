import type { S3ClientConfig } from '@aws-sdk/client-s3'

// Object key prefix shared by every media adapter. Vercel Blob and S3/R2 use the
// same `media/<filename>` keys, so objects can be copied between them unchanged.
export const MEDIA_PREFIX = 'media'

// Path served by Payload's upload handler when it proxies stored files.
export const MEDIA_FILE_ROUTE = '/api/media/file/'

export type S3MediaStorage = {
  kind: 's3'
  bucket: string
  region: string
  endpoint?: string
  credentials?: { accessKeyId: string; secretAccessKey: string }
}

export type MediaStorageConfig =
  | S3MediaStorage
  | { kind: 'vercel-blob'; token: string }
  | { kind: 'local' }

type Env = Record<string, string | undefined>

const value = (env: Env, key: string) => env[key]?.trim() || undefined

// S3 wins when a bucket is configured; otherwise a Blob token keeps the historical
// Vercel Blob behaviour; with neither, Payload's local filesystem storage is used.
export function resolveMediaStorage(env: Env = process.env): MediaStorageConfig {
  const bucket = value(env, 'S3_BUCKET')
  if (bucket) {
    const accessKeyId = value(env, 'S3_ACCESS_KEY_ID')
    const secretAccessKey = value(env, 'S3_SECRET_ACCESS_KEY')
    if (Boolean(accessKeyId) !== Boolean(secretAccessKey))
      throw new Error(
        'Media storage: set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither to use the default AWS credential chain.',
      )
    const endpoint = value(env, 'S3_ENDPOINT')
    if (endpoint) {
      let url: URL
      try {
        url = new URL(endpoint)
      } catch {
        throw new Error('Media storage: S3_ENDPOINT must be an absolute https URL.')
      }
      if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1')
        throw new Error('Media storage: S3_ENDPOINT must use https outside local development.')
    }
    return {
      kind: 's3',
      bucket,
      region: value(env, 'S3_REGION') ?? 'auto',
      ...(endpoint ? { endpoint } : {}),
      ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {}),
    }
  }
  const token = value(env, 'BLOB_READ_WRITE_TOKEN')
  return token ? { kind: 'vercel-blob', token } : { kind: 'local' }
}

export function s3ClientConfig(config: S3MediaStorage): S3ClientConfig {
  return {
    region: config.region,
    ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    ...(config.credentials ? { credentials: config.credentials } : {}),
    // R2 and other S3-compatible stores do not all accept the SDK's default
    // flexible checksums; only send them when an operation requires one.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  }
}

export function mediaFileURL(filename: string) {
  return `${MEDIA_FILE_ROUTE}${encodeURIComponent(filename)}`
}
