import { cloudStoragePlugin } from '@payloadcms/plugin-cloud-storage'
import { s3Storage } from '@payloadcms/storage-s3'
import { vercelBlobStorage } from '@payloadcms/storage-vercel-blob'
import type { Plugin } from 'payload'
import {
  type GatewayMediaStorage,
  MEDIA_PREFIX,
  type MediaStorageConfig,
  resolveMediaStorage,
  s3ClientConfig,
} from './config'
import { gatewayAdapter } from './gatewayAdapter'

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

// Same shape as the official storage plugins: the collection stops writing to the
// local filesystem and the cloud storage plugin wires the adapter's hooks.
function gatewayStorage(config: GatewayMediaStorage): Plugin {
  return (incoming) =>
    cloudStoragePlugin({
      alwaysInsertFields: true,
      collections: {
        media: {
          adapter: gatewayAdapter(config),
          // Media are public: URLs point at the gateway Worker, not at a Payload route.
          disablePayloadAccessControl: true,
          prefix: MEDIA_PREFIX,
        },
      },
    })({
      ...incoming,
      collections: (incoming.collections ?? []).map((collection) =>
        collection.slug === 'media'
          ? {
              ...collection,
              upload: {
                ...(typeof collection.upload === 'object' ? collection.upload : {}),
                disableLocalStorage: true,
              },
            }
          : collection,
      ),
    })
}

function selectAdapter(config: MediaStorageConfig): Plugin {
  if (config.kind === 'gateway') return gatewayStorage(config)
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
