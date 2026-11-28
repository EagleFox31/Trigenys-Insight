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

// Public URL of workers/media-gateway (workers.dev: trigenys.com is not a Cloudflare zone).
export const DEFAULT_MEDIA_GATEWAY_URL =
  'https://trigenys-insight-media.lawrynnjennifer.workers.dev'

// Media gateway Worker (workers/media-gateway): an R2 binding behind HTTP, no S3 key.
export type GatewayMediaStorage = {
  kind: 'gateway'
  // Public origin of the Worker, without a trailing slash.
  url: string
  token: string
}

export type MediaStorageConfig =
  GatewayMediaStorage | S3MediaStorage | { kind: 'vercel-blob'; token: string } | { kind: 'local' }

type Env = Record<string, string | undefined>

const value = (env: Env, key: string) => env[key]?.trim() || undefined

const isLocalHost = (hostname: string) => hostname === 'localhost' || hostname === '127.0.0.1'

// Validates an absolute https origin (http only on localhost) and drops the trailing slash.
export function gatewayOrigin(raw: string, variable = 'MEDIA_GATEWAY_URL') {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`Media storage: ${variable} must be an absolute https URL.`)
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHost(url.hostname)))
    throw new Error(`Media storage: ${variable} must use https outside local development.`)
  if (url.search || url.hash || url.username || url.password)
    throw new Error(`Media storage: ${variable} must be a plain origin (no query or credentials).`)
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

// Priority: media gateway, then S3 (a bucket is configured), then a Blob token (the
// historical Vercel Blob behaviour); with none, Payload's local filesystem storage.
export function resolveMediaStorage(env: Env = process.env): MediaStorageConfig {
  const gatewayURL = value(env, 'MEDIA_GATEWAY_URL')
  const gatewayToken = value(env, 'MEDIA_GATEWAY_TOKEN')
  if (gatewayURL || gatewayToken) {
    if (!gatewayURL || !gatewayToken)
      throw new Error(
        'Media storage: set both MEDIA_GATEWAY_URL and MEDIA_GATEWAY_TOKEN, or neither.',
      )
    return { kind: 'gateway', url: gatewayOrigin(gatewayURL), token: gatewayToken }
  }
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
      if (url.protocol !== 'https:' && !isLocalHost(url.hostname))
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

// Public URL of a media object served by the gateway Worker.
export function gatewayFileURL(origin: string, filename: string) {
  return `${origin}/${MEDIA_PREFIX}/${encodeURIComponent(filename)}`
}

// Hostnames that serve gateway media: the configured Worker and the default one.
export function mediaGatewayHosts(env: Env = process.env) {
  const hosts = new Set([new URL(DEFAULT_MEDIA_GATEWAY_URL).hostname])
  const configured = value(env, 'MEDIA_GATEWAY_URL')
  if (configured) hosts.add(new URL(gatewayOrigin(configured)).hostname)
  return hosts
}
