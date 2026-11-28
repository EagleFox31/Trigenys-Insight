// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { migrateBlobs, parseArgs } from '../../scripts/lib/mediaMigration.mjs'
import {
  expandHome,
  neonConnectionString,
  readEnvFileValue,
  readFirst,
  resolveMigrationAccess,
  wranglerOAuthToken,
} from '../../scripts/lib/migrationAccess.mjs'
import {
  encodeObjectKey,
  fallbackTarget,
  r2RestTarget,
  TargetAuthError,
  wranglerTarget,
} from '../../scripts/lib/migrationTargets.mjs'

const future = '2999-01-01T00:00:00.000Z'
const past = '2000-01-01T00:00:00.000Z'
const toml = (token: string, expiration: string) =>
  `oauth_token = "${token}"\nexpiration_time = "${expiration}"\n`
const response = (
  status: number,
  { headers = {}, body = '' }: { headers?: Record<string, string>; body?: string } = {},
) => new Response(status === 204 ? null : body, { status, headers })

describe('automatic access resolution', () => {
  it('reads dotenv values and expands the home directory', () => {
    expect(readEnvFileValue('A=1\nBLOB_READ_WRITE_TOKEN="tok"\n', 'BLOB_READ_WRITE_TOKEN')).toBe(
      'tok',
    )
    expect(readEnvFileValue('A=1\n', 'BLOB_READ_WRITE_TOKEN')).toBeNull()
    expect(expandHome('~/x/y', '/home/u')).toBe('/home/u/x/y')
    expect(expandHome('/abs/~', '/home/u')).toBe('/abs/~')
  })
  it('uses the first wrangler config that exists', () => {
    const files: Record<string, string> = { '/h/b': 'B' }
    const readFile = (file: string) => {
      if (file in files) return files[file]
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    }
    expect(readFirst(readFile, ['/h/a', '/h/b'])).toBe('B')
    expect(() => readFirst(readFile, ['/h/a'])).toThrow(/none of these files/)
  })
  it('refreshes an expired wrangler token once, then fails with an actionable error', async () => {
    let text = toml('old', past)
    const refresh = vi.fn(async () => {
      text = toml('new', future)
    })
    expect(await wranglerOAuthToken({ readConfig: () => text, refresh })).toBe('new')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(await wranglerOAuthToken({ readConfig: () => text, refresh })).toBe('new')
    expect(refresh).toHaveBeenCalledTimes(1)
    await expect(
      wranglerOAuthToken({ readConfig: () => toml('x', past), refresh: async () => {} }),
    ).rejects.toThrow(/wrangler login/)
  })
  it('accepts only a direct neon connection string and never echoes it', () => {
    const args = { projectId: 'p', branchId: 'b', database: 'd' }
    const run = vi.fn(() => ({
      status: 0,
      stdout: 'postgresql://u:s3cret@ep-x.eu.aws.neon.tech/d\n',
    }))
    expect(neonConnectionString({ run, ...args })).toBe(
      'postgresql://u:s3cret@ep-x.eu.aws.neon.tech/d',
    )
    expect(run).toHaveBeenCalledWith([
      'connection-string',
      'b',
      '--project-id',
      'p',
      '--database-name',
      'd',
    ])
    const pooled = () => ({
      status: 0,
      stdout: 'postgresql://u:s3cret@ep-x-pooler.eu.aws.neon.tech/d',
    })
    expect(() => neonConnectionString({ run: pooled, ...args })).toThrow(/pooled/)
    try {
      neonConnectionString({ run: pooled, ...args })
    } catch (error) {
      expect(String((error as Error).message)).not.toContain('s3cret')
    }
    expect(() => neonConnectionString({ run: () => ({ status: 1, stdout: '' }), ...args })).toThrow(
      /exit 1/,
    )
  })
  const config = {
    blob: { envFile: '~/blob.env' },
    neon: { projectId: 'p', branchId: 'b', database: 'd' },
    r2: { accountId: 'acc', bucket: 'bkt', wranglerConfig: ['~/w.toml'] },
  }
  const deps = {
    readFile: (file: string) =>
      file.endsWith('blob.env') ? 'BLOB_READ_WRITE_TOKEN=blob\n' : toml('oauth', future),
    neonctl: () => ({ status: 0, stdout: 'postgres://u:p@ep-x.neon.tech/d' }),
    refreshWrangler: async () => {},
  }
  it('passes the configured Neon role, overridable by --neon-role', async () => {
    const run = vi.fn(() => ({ status: 0, stdout: 'postgres://u:p@ep-x.neon.tech/d' }))
    neonConnectionString({
      run,
      projectId: 'p',
      branchId: 'b',
      database: 'd',
      role: 'trigenys_app',
    })
    expect(run).toHaveBeenLastCalledWith([
      'connection-string',
      'b',
      '--project-id',
      'p',
      '--database-name',
      'd',
      '--role-name',
      'trigenys_app',
    ])
    expect(parseArgs(['--neon-role=trigenys_insight_owner']).neonRole).toBe(
      'trigenys_insight_owner',
    )
    expect(parseArgs([]).neonRole).toBeUndefined()
    expect(() => parseArgs(['--neon-role=x; drop'])).toThrow(/role name/)
    const repo = JSON.parse(
      fs.readFileSync(new URL('../../scripts/migration.config.json', import.meta.url), 'utf8'),
    )
    expect(repo.neon.role).toBe('trigenys_app')
  })
  it('resolves every value from the machine when the environment is empty', async () => {
    expect(await resolveMigrationAccess({ env: {}, config, deps })).toEqual({
      blobToken: 'blob',
      databaseURL: 'postgres://u:p@ep-x.neon.tech/d',
      target: { kind: 'r2-rest', accountId: 'acc', bucket: 'bkt', token: 'oauth' },
    })
  })
  it('lets environment variables override each source', async () => {
    const env = {
      BLOB_READ_WRITE_TOKEN: 'b2',
      DATABASE_URL_UNPOOLED: 'postgres://env',
      S3_ACCESS_KEY_ID: 'k',
      S3_SECRET_ACCESS_KEY: 's',
    }
    const fail = () => {
      throw new Error('source must not be used')
    }
    const strict = { readFile: fail, neonctl: fail, refreshWrangler: fail }
    expect(await resolveMigrationAccess({ env, config, deps: strict })).toEqual({
      blobToken: 'b2',
      databaseURL: 'postgres://env',
      target: { kind: 's3' },
    })
  })
})

describe('R2 targets without access keys', () => {
  it('encodes each key segment but keeps slashes', () => {
    expect(encodeObjectKey('media/a b/é#.png')).toBe('media/a%20b/%C3%A9%23.png')
  })
  it('reads sizes and writes objects through the R2 REST API', async () => {
    const calls: { url: string; method: string; headers?: HeadersInit }[] = []
    const fetchImpl = vi.fn(async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', headers: init.headers })
      if (url.endsWith('/missing.png')) return response(404)
      if (init.method === 'PUT') return response(200, { body: '{}' })
      return response(200, { headers: { 'content-length': '5' }, body: '12345' })
    })
    const target = r2RestTarget({
      accountId: 'acc',
      bucket: 'bkt',
      token: 'tok',
      fetchImpl,
      api: 'https://api.test',
    })
    expect(await target.size('media/missing.png')).toBeNull()
    expect(await target.size('media/a b.png')).toBe(5)
    await target.put({
      key: 'media/x.png',
      body: Buffer.from('ab'),
      contentType: 'image/png',
      cacheControl: 'cc',
    })
    expect(calls[1].url).toBe(
      'https://api.test/accounts/acc/r2/buckets/bkt/objects/media/a%20b.png',
    )
    expect(calls[2]).toMatchObject({
      method: 'PUT',
      headers: {
        authorization: 'Bearer tok',
        'content-type': 'image/png',
        'cache-control': 'cc',
        'content-length': '2',
      },
    })
  })
  it('reports a refused token as an auth error without the token', async () => {
    const target = r2RestTarget({
      accountId: 'a',
      bucket: 'b',
      token: 'secret-tok',
      fetchImpl: async () => response(403),
    })
    const error = await target.size('k').catch((e) => e)
    expect(error).toBeInstanceOf(TargetAuthError)
    expect(error.message).not.toContain('secret-tok')
  })
  it('falls back to wrangler for good once the API refuses the token', async () => {
    const primary = {
      kind: 'r2-rest',
      size: vi.fn(async () => Promise.reject(new TargetAuthError('refused'))),
      put: vi.fn(),
    }
    const secondary = { kind: 'wrangler', size: vi.fn(async () => 3), put: vi.fn(async () => {}) }
    const onSwitch = vi.fn()
    const target = fallbackTarget(primary, () => secondary, onSwitch)
    expect(await target.size('a')).toBe(3)
    expect(await target.size('b')).toBe(3)
    expect(target.kind).toBe('wrangler')
    expect(primary.size).toHaveBeenCalledTimes(1)
    expect(onSwitch).toHaveBeenCalledTimes(1)
    const other = fallbackTarget(
      { kind: 'r2-rest', size: async () => Promise.reject(new Error('HTTP 500')) },
      () => secondary,
    )
    await expect(other.size('a')).rejects.toThrow('HTTP 500')
  })
  it('drives wrangler r2 object with verbatim arguments', async () => {
    const run = vi.fn((args) => {
      if (args[2] === 'get' && args[3].endsWith('none.png'))
        return { status: 1, stdout: Buffer.alloc(0), stderr: 'The specified key does not exist.' }
      if (args[2] === 'get' && args[3].endsWith('boom.png'))
        return { status: 1, stdout: Buffer.alloc(0), stderr: 'Authentication error' }
      if (args[2] === 'get') return { status: 0, stdout: Buffer.from('abcd'), stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    })
    const target = wranglerTarget({ bucket: 'bkt', run })
    expect(await target.size('media/a b.png')).toBe(4)
    expect(await target.size('media/none.png')).toBeNull()
    await expect(target.size('media/boom.png')).rejects.toThrow(/exit 1/)
    await target.put({
      key: 'media/é.png',
      body: Buffer.from('x'),
      contentType: 'image/png',
      cacheControl: 'cc',
    })
    const put = run.mock.calls.at(-1)![0]
    expect(put.slice(0, 4)).toEqual(['r2', 'object', 'put', 'bkt/media/é.png'])
    expect(put).toEqual(
      expect.arrayContaining(['--remote', '--content-type', 'image/png', '--cache-control', 'cc']),
    )
  })
})

describe('copy through a target', () => {
  it('copies once, then a second run writes nothing', async () => {
    const store = new Map<string, Buffer>()
    const target = {
      size: async (key: string) => store.get(key)?.length ?? null,
      put: vi.fn(async ({ key, body }: { key: string; body: Buffer }) => {
        store.set(key, body)
      }),
    }
    const items = [
      {
        key: 'media/a.png',
        blob: { size: 3, url: 'https://x.public.blob.vercel-storage.com/media/a-S.png' },
      },
    ]
    const fetchImpl = async () => new Response('abc', { headers: { 'content-type': 'image/png' } })
    const dry = await migrateBlobs({ items, target, apply: false, fetchImpl })
    expect(dry).toMatchObject({ planned: 1, copied: 0 })
    expect(target.put).not.toHaveBeenCalled()
    expect(await migrateBlobs({ items, target, apply: true, fetchImpl })).toMatchObject({
      copied: 1,
    })
    expect(target.put.mock.calls[0][0]).toMatchObject({
      contentType: 'image/png',
      cacheControl: 'public, max-age=31536000, immutable',
    })
    expect(await migrateBlobs({ items, target, apply: true, fetchImpl })).toMatchObject({
      copied: 0,
      skipped: 1,
    })
    expect(target.put).toHaveBeenCalledTimes(1)
  })
})
