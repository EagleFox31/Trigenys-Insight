import { s3Storage } from '@payloadcms/storage-s3'
import { vercelBlobStorage } from '@payloadcms/storage-vercel-blob'
import type { Plugin } from 'payload'
import { MEDIA_PREFIX, type MediaStorageConfig, resolveMediaStorage, s3ClientConfig } from './config'

// Client upload handlers of both adapters. Each adapter registers its own handler
// in the admin import map; registering both keeps the generated import map
// identical whichever adapter the environment selects.
export const CLIENT_UPLOAD_HANDLERS = [
  '@payloadcms/storage-s3/client#S3ClientUploadHandler',
  '@payloadcms/storage-vercel-blob/client#VercelBlobClientUploadHandler',
] as const

const withStableImportMap =
  (plugin: Plugin): Plugin =>
  async (incoming) => {
    const config = await plugin(incoming)
    config.admin ??= {}
    config.admin.dependencies ??= {}
    for (const path of CLIENT_UPLOAD_HANDLERS)
      config.admin.dependencies[path] ??= { type: 'function', path }
    return config
  }

// Selects the Payload storage adapter for the media collection from the environment.
// Both adapters insert the same `prefix` field, so the schema does not depend on
// which one is active.
export function mediaStoragePlugin(config: MediaStorageConfig = resolveMediaStorage()): Plugin {
  return withStableImportMap(selectAdapter(config))
}

function selectAdapter(config: MediaStorageConfig): Plugin {
  if (config.kind === 's3')
    return s3Storage({
      alwaysInsertFields: true,
      bucket: config.bucket,
      collections: {
        media: {
          // disablePayloadAccessControl stays unset (false): there is no public bucket
          // domain, so Payload streams files from /api/media/file/<filename>.
          prefix: MEDIA_PREFIX,
        },
      },
      config: s3ClientConfig(config),
    })
  return vercelBlobStorage({
    addRandomSuffix: true,
    alwaysInsertFields: true,
    clientUploads: true,
    collections: {
      media: {
        // Article media are public. Returning the Blob CDN URL avoids proxying every
        // image request through a Payload serverless route.
        disablePayloadAccessControl: true,
        prefix: MEDIA_PREFIX,
      },
    },
    enabled: config.kind === 'vercel-blob',
    token: config.kind === 'vercel-blob' ? config.token : undefined,
  })
}
