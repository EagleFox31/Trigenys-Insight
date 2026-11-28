import fs from 'node:fs/promises'
import path from 'node:path'
import type { Adapter } from '@payloadcms/plugin-cloud-storage/types'
import { getFileKey } from '@payloadcms/plugin-cloud-storage/utilities'
import { type GatewayMediaStorage, MEDIA_PREFIX } from './config'

type Fetch = typeof fetch

// HTTP client of the media gateway Worker (workers/media-gateway). The token is only
// sent in the Authorization header and never appears in errors.
export function gatewayClient(config: GatewayMediaStorage, fetchImpl: Fetch = fetch) {
  const objectURL = (key: string) =>
    `${config.url}/${key.split('/').map(encodeURIComponent).join('/')}`
  const auth = { authorization: `Bearer ${config.token}` }
  const fail = async (what: string, response: Response) => {
    const detail = (await response.text().catch(() => '')).slice(0, 200)
    return new Error(
      `Media gateway ${what} failed (${response.status})${detail ? `: ${detail}` : ''}`,
    )
  }
  return {
    objectURL,
    async put(
      key: string,
      body: Buffer,
      contentType: string,
      { createOnly = false }: { createOnly?: boolean } = {},
    ) {
      const response = await fetchImpl(objectURL(key), {
        method: 'PUT',
        body: new Uint8Array(body),
        headers: {
          ...auth,
          'content-type': contentType,
          'content-length': String(body.length),
          ...(createOnly ? { 'if-none-match': '*' } : {}),
        },
      })
      if (!response.ok) throw await fail(`PUT ${key}`, response)
    },
    async delete(key: string) {
      const response = await fetchImpl(objectURL(key), { method: 'DELETE', headers: auth })
      if (!response.ok && response.status !== 404) throw await fail(`DELETE ${key}`, response)
    },
    // Public read, forwarded with the caller's conditional and range headers.
    get(key: string, headers?: Headers) {
      const forwarded = new Headers()
      for (const name of ['range', 'if-none-match', 'if-modified-since']) {
        const value = headers?.get(name)
        if (value) forwarded.set(name, value)
      }
      return fetchImpl(objectURL(key), { headers: forwarded })
    },
  }
}

const PASSTHROUGH_HEADERS = [
  'accept-ranges',
  'cache-control',
  'content-length',
  'content-range',
  'content-type',
  'etag',
  'last-modified',
]

// Payload storage adapter backed by the gateway. Media URLs point at the Worker, so
// readers never go through Payload; the static handler only serves direct
// /api/media/file/<filename> requests by proxying the Worker.
export function gatewayAdapter(config: GatewayMediaStorage, fetchImpl: Fetch = fetch): Adapter {
  const client = gatewayClient(config, fetchImpl)
  return ({ prefix = MEDIA_PREFIX }) => {
    const key = (filename: string, docPrefix?: string) =>
      getFileKey({ collectionPrefix: prefix, docPrefix, filename }).fileKey
    return {
      name: 'media-gateway',
      generateURL: ({ filename, prefix: docPrefix }) => client.objectURL(key(filename, docPrefix)),
      async handleUpload({ data, file }) {
        const body = file.tempFilePath ? await fs.readFile(file.tempFilePath) : file.buffer
        await client.put(key(file.filename, data?.prefix), body, file.mimeType)
        return data
      },
      async handleDelete({ doc, filename }) {
        await client.delete(key(filename, doc.prefix))
      },
      async staticHandler(req, { headers: incoming, params: { filename } }) {
        const docPrefix = req.searchParams?.get('prefix') ?? undefined
        const upstream = await client.get(
          key(path.posix.basename(filename), docPrefix),
          req.headers,
        )
        if (upstream.status === 404) return new Response(null, { status: 404 })
        const out = new Headers(incoming)
        for (const name of PASSTHROUGH_HEADERS) {
          const value = upstream.headers.get(name)
          if (value) out.set(name, value)
        }
        out.set('content-security-policy', "script-src 'none'")
        return new Response(upstream.status === 304 ? null : upstream.body, {
          status: upstream.status,
          headers: out,
        })
      },
    }
  }
}
