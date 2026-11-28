// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  isMediaURLColumn,
  listBlobs,
  loadMediaRows,
  mediaReferences,
  migrateBlobs,
  planCopies,
  parseArgs,
  planURLRewrites,
  quoteIdent,
  rewriteBlobURL,
  rewriteTarget,
  settleIdentical,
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
    for await (const blob of listBlobs({
      token: 't',
      prefix: 'media/',
      fetchImpl: fetchImpl as never,
    }))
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
  const items = [
    {
      key: 'media/same.png',
      blob: { pathname: 'media/same.png', size: 3, url: `${host}/media/same.png` },
    },
    {
      key: 'media/new.png',
      blob: { pathname: 'media/new.png', size: 4, url: `${host}/media/new.png` },
    },
  ]
  const fetchImpl = vi.fn(
    async () => new Response(Buffer.from('abcd'), { headers: { 'content-type': 'image/png' } }),
  )
  it('is a dry run by default and plans only missing objects', async () => {
    expect(parseArgs([])).toMatchObject({ apply: false, prefix: 'media/' })
    expect(() => parseArgs(['--bogus'])).toThrow()
    const bucket = fakeBucket({ 'media/same.png': 3 })
    const summary = await migrateBlobs({
      items,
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
        items,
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
      items: [
        {
          key: 'media/x.png',
          blob: { pathname: 'media/x.png', size: 99, url: `${host}/media/x.png` },
        },
      ],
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

describe('copy plan and re-uploaded duplicates', () => {
  // Re-uploads keep the listing pathname but get a new random suffix in the URL.
  const kept = { pathname: 'media/cover.png', size: 5, url: `${host}/media/cover-AAA.png` }
  const orphan = { pathname: 'media/cover.png', size: 7, url: `${host}/media/cover-BBB.png` }
  const size = {
    pathname: 'media/cover-AAA-640x360.png',
    size: 2,
    url: `${host}/media/cover-AAA-640x360-CCC.png`,
  }
  const blobs = [kept, orphan, size]

  it('copies only the referenced copy, under the filename stored in the database', () => {
    const rows = [
      {
        id: 1,
        url: kept.url,
        filename: 'cover-AAA.png',
        sizes_card_url: size.url,
        sizes_card_filename: 'cover-AAA-640x360.png',
      },
    ]
    const plan = planCopies(blobs, mediaReferences(rows, ['url', 'sizes_card_url']))
    expect(plan.copies).toEqual([
      { key: 'media/cover-AAA.png', blob: kept },
      { key: 'media/cover-AAA-640x360.png', blob: size },
    ])
    expect(plan).toMatchObject({ arbitrate: [], missing: [], unreferenced: 1 })
  })
  it('matches URLs whatever their percent-encoding', () => {
    const spaced = { pathname: 'media/a b.png', size: 1, url: `${host}/media/a%20b-S.png` }
    const refs = mediaReferences(
      [{ id: 1, url: `${host}/media/a b-S.png`, filename: 'a b-S.png' }],
      ['url'],
    )
    expect(planCopies([spaced], refs).copies).toEqual([{ key: 'media/a b-S.png', blob: spaced }])
  })
  it('lists duplicates as to arbitrate, without choosing, when the database is unavailable', () => {
    const plan = planCopies(blobs, null)
    expect(plan.copies).toEqual([{ key: 'media/cover-AAA-640x360.png', blob: size }])
    expect(plan.arbitrate).toEqual([
      { key: 'media/cover.png', candidates: [kept.url, orphan.url], reason: 'no database' },
    ])
  })
  it('never picks between duplicates the database does not resolve', () => {
    const unlisted = mediaReferences(
      [{ id: 1, url: `${host}/media/cover-ZZZ.png`, filename: 'cover.png' }],
      ['url'],
    )
    expect(planCopies(blobs, unlisted)).toMatchObject({
      copies: [],
      arbitrate: [{ key: 'media/cover.png', reason: 'referenced URL not listed' }],
    })
    const clash = mediaReferences(
      [
        { id: 1, url: kept.url, filename: 'same.png' },
        { id: 2, url: orphan.url, filename: 'same.png' },
      ],
      ['url'],
    )
    expect(planCopies(blobs, clash)).toMatchObject({
      copies: [],
      arbitrate: [{ key: 'media/same.png', reason: 'conflicting references' }],
    })
  })
  it('reports references without a filename or an object', () => {
    const refs = mediaReferences(
      [
        { id: 1, url: kept.url, filename: null },
        { id: 2, url: `${host}/media/gone-X.png`, filename: 'gone-X.png' },
        { id: 3, url: '/api/media/file/local.png', filename: 'local.png' },
      ],
      ['url'],
    )
    expect(refs).toHaveLength(3)
    expect(planCopies(blobs, refs).missing.map((item) => [item.id, item.reason])).toEqual([
      [1, 'no filename'],
      [2, 'object not found'],
      [3, 'object not found'],
    ])
  })
  it('loads URL and filename columns with quoted identifiers', async () => {
    const queries: string[] = []
    const client = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql)
        if (sql.includes('information_schema'))
          return {
            rows: ['id', 'url', 'filename', 'sizes_og_url', 'sizes_og_filename', 'alt'].map(
              (column_name) => ({ column_name }),
            ),
          }
        return { rows: [{ id: 1 }] }
      }),
    }
    const result = await loadMediaRows(client)
    expect(result.urlColumns).toEqual(['sizes_og_url', 'url'])
    expect(queries[1]).toBe(
      'select "id", "sizes_og_url", "url", "sizes_og_filename", "filename" from "media"',
    )
  })

  it('copies objects referenced by relative Payload file URLs', () => {
    const listed = {
      url: `${host}/media/hero-S.png`,
      pathname: 'media/hero-S.png',
      size: 3,
      uploadedAt: '',
    }
    const rows = [{ id: 9, url: '/api/media/file/hero-S.png', filename: 'hero-S.png' }]
    const refs = mediaReferences(rows, ['url'])
    expect(refs).toHaveLength(1)
    expect(planCopies([listed], refs).copies).toEqual([{ key: 'media/hero-S.png', blob: listed }])
    expect(
      mediaReferences([{ id: 1, url: '/elsewhere/x.png', filename: 'x.png' }], ['url']),
    ).toEqual([])
  })
  it('settles duplicates only when every candidate holds the same bytes', async () => {
    const blob = (url: string) => ({ url, pathname: 'media/x.png', size: 3, uploadedAt: '' })
    const blobs = ['a', 'b', 'c', 'd'].map((n) => blob(`${host}/media/x-${n}.png`))
    const bytes: Record<string, string> = { a: 'same', b: 'same', c: 'one', d: 'two' }
    const fetchBytes = vi.fn(async (url: string) =>
      new TextEncoder().encode(bytes[url.slice(-5, -4)]),
    )
    const arbitrate = [
      { key: 'media/x.png', candidates: [blobs[0].url, blobs[1].url], reason: 'duplicates' },
      { key: 'media/y.png', candidates: [blobs[2].url, blobs[3].url], reason: 'duplicates' },
      { key: 'media/z.png', candidates: [blobs[0].url], reason: 'no database' },
    ]
    const result = await settleIdentical(arbitrate, blobs, fetchBytes)
    expect(result.copies).toEqual([{ key: 'media/x.png', blob: blobs[0] }])
    expect(result.remaining.map((item) => item.key)).toEqual(['media/y.png', 'media/z.png'])
  })
})

describe('database URL rewrite', () => {
  it('maps Blob media URLs to the file route of the stored filename only', () => {
    expect(rewriteBlobURL(`${host}/media/cover-r4nd.webp`, 'cover-r4nd.webp')).toBe(
      '/api/media/file/cover-r4nd.webp',
    )
    expect(rewriteBlobURL(`${host}/media/c-640-SFX.webp`, 'c-640.webp')).toBe(
      '/api/media/file/c-640.webp',
    )
    expect(rewriteBlobURL(`${host}/media/a%20b.png`, 'a b.png')).toBe('/api/media/file/a%20b.png')
    expect(rewriteBlobURL(`${host}/media/x.png`, null)).toBeNull()
    expect(rewriteBlobURL(`${host}/other/cover.webp`, 'cover.webp')).toBeNull()
    expect(rewriteBlobURL('/api/media/file/cover.webp', 'cover.webp')).toBeNull()
    expect(rewriteBlobURL('https://evil.example/media/x.png', 'x.png')).toBeNull()
  })
  it('selects URL columns and plans an idempotent rewrite', () => {
    expect(['url', 'sizes_og_url', 'sizes_og_filename', 'alt'].filter(isMediaURLColumn)).toEqual([
      'url',
      'sizes_og_url',
    ])
    const rows = [
      {
        id: 1,
        url: `${host}/media/a.png`,
        filename: 'a.png',
        sizes_og_url: `${host}/media/a-og-SFX.png`,
        sizes_og_filename: 'a-og.png',
      },
      {
        id: 2,
        url: '/api/media/file/b.png',
        filename: 'b.png',
        sizes_og_url: null,
        sizes_og_filename: null,
      },
      {
        id: 3,
        url: `${host}/root.png`,
        filename: 'root.png',
        sizes_og_url: null,
        sizes_og_filename: null,
      },
    ]
    const plan = planURLRewrites(rows, ['url', 'sizes_og_url'])
    expect(plan.updates).toEqual([
      { id: 1, column: 'url', from: `${host}/media/a.png`, to: '/api/media/file/a.png' },
      {
        id: 1,
        column: 'sizes_og_url',
        from: `${host}/media/a-og-SFX.png`,
        to: '/api/media/file/a-og.png',
      },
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
  it('targets the gateway Worker URL and stays idempotent', () => {
    const gateway = rewriteTarget('https://media.example.workers.dev/')
    expect(gateway).toBe('https://media.example.workers.dev')
    expect(rewriteBlobURL(`${host}/media/c-640-SFX.webp`, 'c-640.webp', gateway)).toBe(
      'https://media.example.workers.dev/media/c-640.webp',
    )
    const rows = [{ id: 1, url: `${host}/media/a b.png`, filename: 'a b.png' }]
    const plan = planURLRewrites(rows, ['url'], gateway)
    expect(plan.updates).toEqual([
      {
        id: 1,
        column: 'url',
        from: `${host}/media/a b.png`,
        to: 'https://media.example.workers.dev/media/a%20b.png',
      },
    ])
    const after = [{ ...rows[0], url: plan.updates[0].to }]
    expect(planURLRewrites(after, ['url'], gateway).updates).toEqual([])
    expect(rewriteTarget(null)).toBeNull()
    expect(() => rewriteTarget('http://media.example')).toThrow(/https/)
    expect(() => rewriteTarget('not a url')).toThrow(/absolute/)
  })
  it('refuses unsafe identifiers', () => {
    expect(quoteIdent('sizes_og_url')).toBe('"sizes_og_url"')
    expect(() => quoteIdent('url"; drop table media; --')).toThrow()
  })
})
