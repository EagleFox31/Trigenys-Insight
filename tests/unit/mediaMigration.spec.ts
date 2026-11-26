// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  isMediaURLColumn,
  listBlobs,
  migrateBlobs,
  parseArgs,
  planURLRewrites,
  quoteIdent,
  rewriteBlobURL,
} from '../../scripts/lib/mediaMigration.mjs'

const host = 'https://abc.public.blob.vercel-storage.com'

class Head {
  constructor(public input: { Key: string }) {}
}
class Put {
  constructor(public input: { Key: string; Body: Buffer }) {}
}

function fakeBucket(existing: Record<string, number>) {
  const puts: string[] = []
  const send = vi.fn(async (command: Head | Put) => {
    if (command instanceof Head) {
      const size = existing[command.input.Key]
      if (size === undefined) throw Object.assign(new Error('nf'), { name: 'NotFound' })
      return { ContentLength: size }
    }
    existing[command.input.Key] = command.input.Body.length
    puts.push(command.input.Key)
    return {}
  })
  return { client: { send }, puts, existing }
}

describe('Blob listing', () => {
  it('follows the encoded cursor and sends the API version header', async () => {
    const calls: string[] = []
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push(url)
      expect((init.headers as Record<string, string>)['x-api-version']).toBe('7')
      const page = url.includes('cursor=')
        ? { blobs: [{ pathname: 'media/b.png' }], hasMore: false }
        : { blobs: [{ pathname: 'media/a.png' }], hasMore: true, cursor: 'c/1+=' }
      return new Response(JSON.stringify(page))
    })
    const seen = []
    for await (const blob of listBlobs({ token: 't', prefix: 'media/', fetchImpl: fetchImpl as never }))
      seen.push(blob.pathname)
    expect(seen).toEqual(['media/a.png', 'media/b.png'])
    expect(calls[0]).toMatch(/^https:\/\/blob\.vercel-storage\.com\/\?limit=1000&prefix=media%2F$/)
    expect(calls[1]).toContain('cursor=c%2F1%2B%3D')
  })
  it('fails on an HTTP error without leaking the token', async () => {
    const fetchImpl = async () => new Response('', { status: 403 })
    const error = await listBlobs({ token: 'secret-token', fetchImpl: fetchImpl as never })
      .next()
      .catch((e: Error) => e)
    expect(String(error)).toContain('HTTP 403')
    expect(String(error)).not.toContain('secret-token')
  })
})

describe('Blob to R2 copy', () => {
  const blobs = [
    { pathname: 'media/same.png', size: 3, url: `${host}/media/same.png` },
    { pathname: 'media/new.png', size: 4, url: `${host}/media/new.png` },
  ]
  const fetchImpl = vi.fn(
    async () => new Response(Buffer.from('abcd'), { headers: { 'content-type': 'image/png' } }),
  )
  it('is a dry run by default and plans only missing objects', async () => {
    expect(parseArgs([])).toMatchObject({ apply: false, prefix: 'media/' })
    expect(() => parseArgs(['--bogus'])).toThrow()
    const bucket = fakeBucket({ 'media/same.png': 3 })
    const summary = await migrateBlobs({
      blobs,
      client: bucket.client,
      commands: { HeadObjectCommand: Head, PutObjectCommand: Put },
      bucket: 'b',
      apply: false,
      fetchImpl: fetchImpl as never,
    })
    expect(summary).toMatchObject({ total: 2, skipped: 1, planned: 1, copied: 0 })
    expect(bucket.puts).toEqual([])
    expect(fetchImpl).not.toHaveBeenCalled()
  })
  it('copies under the same key, then converges to zero writes', async () => {
    const bucket = fakeBucket({ 'media/same.png': 3 })
    const run = () =>
      migrateBlobs({
        blobs,
        client: bucket.client,
        commands: { HeadObjectCommand: Head, PutObjectCommand: Put },
        bucket: 'b',
        apply: true,
        fetchImpl: fetchImpl as never,
      })
    expect(await run()).toMatchObject({ copied: 1, skipped: 1, failed: 0 })
    expect(bucket.puts).toEqual(['media/new.png'])
    expect(await run()).toMatchObject({ copied: 0, skipped: 2 })
    expect(bucket.puts).toHaveLength(1)
  })
  it('counts a size mismatch as a failure without writing', async () => {
    const bucket = fakeBucket({})
    const summary = await migrateBlobs({
      blobs: [{ pathname: 'media/x.png', size: 99, url: `${host}/media/x.png` }],
      client: bucket.client,
      commands: { HeadObjectCommand: Head, PutObjectCommand: Put },
      bucket: 'b',
      apply: true,
      fetchImpl: fetchImpl as never,
    })
    expect(summary).toMatchObject({ failed: 1, copied: 0 })
    expect(bucket.puts).toEqual([])
  })
})

describe('database URL rewrite', () => {
  it('maps Blob media URLs to the Payload file route only', () => {
    expect(rewriteBlobURL(`${host}/media/cover-r4nd.webp`)).toBe('/api/media/file/cover-r4nd.webp')
    expect(rewriteBlobURL(`${host}/other/cover.webp`)).toBeNull()
    expect(rewriteBlobURL('/api/media/file/cover.webp')).toBeNull()
    expect(rewriteBlobURL('https://evil.example/media/x.png')).toBeNull()
  })
  it('selects URL columns and plans an idempotent rewrite', () => {
    expect(['url', 'sizes_og_url', 'sizes_og_filename', 'alt'].filter(isMediaURLColumn)).toEqual([
      'url',
      'sizes_og_url',
    ])
    const rows = [
      { id: 1, url: `${host}/media/a.png`, sizes_og_url: `${host}/media/a-og.png` },
      { id: 2, url: '/api/media/file/b.png', sizes_og_url: null },
      { id: 3, url: `${host}/root.png`, sizes_og_url: null },
    ]
    const plan = planURLRewrites(rows, ['url', 'sizes_og_url'])
    expect(plan.updates).toEqual([
      { id: 1, column: 'url', from: `${host}/media/a.png`, to: '/api/media/file/a.png' },
      { id: 1, column: 'sizes_og_url', from: `${host}/media/a-og.png`, to: '/api/media/file/a-og.png' },
    ])
    expect(plan.unmapped).toEqual([{ id: 3, column: 'url', value: `${host}/root.png` }])
    const after = rows.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([k, v]) => [
          k,
          plan.updates.find((u) => u.id === row.id && u.column === k)?.to ?? v,
        ]),
      ),
    )
    expect(planURLRewrites(after, ['url', 'sizes_og_url']).updates).toEqual([])
  })
  it('refuses unsafe identifiers', () => {
    expect(quoteIdent('sizes_og_url')).toBe('"sizes_og_url"')
    expect(() => quoteIdent('url"; drop table media; --')).toThrow()
  })
})
