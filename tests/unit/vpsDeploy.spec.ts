// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { neonConnectionString } from '../../scripts/lib/migrationAccess.mjs'
import { gatewayDeployArgs } from '../../scripts/deploy-gateway.mjs'
import {
  assertSafePath,
  availableMegabytes,
  gatewaySecretToPush,
  workerSecrets,
  workerSecretsToPush,
  parseDeployArgs,
  parseEnv,
  planVpsEnv,
  ramGuard,
  resolveDatabaseConnections,
  serializeEnv,
  storageEnv,
} from '../../scripts/lib/vpsDeploy.mjs'

const FREE = `               total        used        free      shared  buff/cache   available
Mem:            3738        2950         120          30         668         790
Swap:           2047        1300         747
`
const backup = [
  '# PAYLOAD_SECRET',
  'INDEXNOW_KEY="idx"',
  'EDITORIAL_OS_API_URL=https://os.example',
  'NEXT_PUBLIC_POSTHOG_HOST=https://eu.posthog.example',
  'BLOB_READ_WRITE_TOKEN="vercel_blob_rw_x"',
  'NEXT_PUBLIC_SERVER_URL=https://old.example',
].join('\n')
const config = {
  publicURL: 'https://insight.example',
  env: {
    copyFromBackup: [
      'INDEXNOW_KEY',
      'EDITORIAL_OS_API_URL',
      'NEXT_PUBLIC_POSTHOG_HOST',
      'MISSING_KEY',
    ],
    generateOnce: ['PAYLOAD_SECRET', 'PREVIEW_SECRET'],
  },
  storage: { mode: 'vercel-blob', s3: { bucket: 'b', endpoint: 'https://r2.example' } },
}
const urls = {
  databaseURL: 'postgresql://u:p@ep-x-pooler.neon.tech/d',
  directDatabaseURL: 'postgresql://u:p@ep-x.neon.tech/d',
}
const noSources = { backup, env: {}, current: new Map<string, string>() }

describe('database provider preservation', () => {
  it('keeps an existing private PostgreSQL target without calling Neon', () => {
    const initialize = vi.fn(() => urls)
    const local = 'postgresql://insight:private@insight-postgres/trigenys_insight'
    expect(resolveDatabaseConnections({
      current: new Map([['DATABASE_URL', local], ['DATABASE_URL_UNPOOLED', local]]),
      initialize,
    })).toEqual({ databaseURL: local, directDatabaseURL: local })
    expect(initialize).not.toHaveBeenCalled()
  })
  it('keeps rotated Neon credentials without looking up old credentials', () => {
    const initialize = vi.fn(() => { throw new Error('not authenticated to Neon') })
    expect(resolveDatabaseConnections({
      current: new Map([['DATABASE_URL', urls.databaseURL], ['DATABASE_URL_UNPOOLED', urls.directDatabaseURL]]),
      initialize,
    })).toEqual(urls)
    expect(initialize).not.toHaveBeenCalled()
  })
  it('only initializes a completely unconfigured deployment', () => {
    const initialize = vi.fn(() => urls)
    expect(resolveDatabaseConnections({ current: new Map(), initialize })).toEqual(urls)
    expect(initialize).toHaveBeenCalledOnce()
  })
  it.each(['DATABASE_URL', 'DATABASE_URL_UNPOOLED'])('refuses the partial configuration %s', key => {
    const initialize = vi.fn(() => urls)
    expect(() => resolveDatabaseConnections({ current: new Map([[key, urls.databaseURL]]), initialize })).toThrow(/incomplete/)
    expect(initialize).not.toHaveBeenCalled()
  })
  it('rejects invalid URLs without exposing their credentials', () => {
    for (const value of ['https://u:secret@example.test/db', 'postgresql://u:secret@example.test/']) {
      expect(() => resolveDatabaseConnections({
        current: new Map([['DATABASE_URL', value], ['DATABASE_URL_UNPOOLED', value]]),
        initialize: () => urls,
      })).toThrow(/^Invalid database connection URL$/)
    }
  })
})

describe('RAM guard', () => {
  it('reads the available column of free -m', () => {
    expect(availableMegabytes(FREE)).toBe(790)
    expect(() => availableMegabytes('nonsense')).toThrow(/free -m/)
  })
  it('refuses below the minimum and accepts at or above it', () => {
    expect(ramGuard(FREE, 800)).toMatchObject({ ok: false, available: 790 })
    expect(ramGuard(FREE, 800).message).toMatch(/refusing/)
    expect(ramGuard(FREE, 790).ok).toBe(true)
  })
})

describe('VPS .env reconciliation', () => {
  it('builds the first .env from neon, the backup and fresh secrets', () => {
    let n = 0
    const plan = planVpsEnv({
      current: new Map(),
      backup,
      config,
      ...urls,
      newSecret: () => `s${++n}`,
    })
    expect(Object.fromEntries(plan.env)).toEqual({
      NODE_ENV: 'production',
      NEXT_PUBLIC_SERVER_URL: 'https://insight.example',
      DATABASE_URL: urls.databaseURL,
      DATABASE_URL_UNPOOLED: urls.directDatabaseURL,
      INDEXNOW_KEY: 'idx',
      EDITORIAL_OS_API_URL: 'https://os.example',
      NEXT_PUBLIC_POSTHOG_HOST: 'https://eu.posthog.example',
      BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_x',
      PAYLOAD_SECRET: 's1',
      PREVIEW_SECRET: 's2',
    })
    expect(plan.write).toBe(true)
    expect(plan.missing).toEqual(['MISSING_KEY'])
  })
  it('never replaces an existing secret and converges to zero writes', () => {
    const first = planVpsEnv({
      current: new Map(),
      backup,
      config,
      ...urls,
      newSecret: () => 'fresh',
    })
    const current = parseEnv(serializeEnv(first.env))
    current.set('BUFFER_API_KEY', 'manual')
    const newSecret = vi.fn(() => 'other')
    const second = planVpsEnv({ current, backup, config, ...urls, newSecret })
    expect(newSecret).not.toHaveBeenCalled()
    expect(second.env.get('PAYLOAD_SECRET')).toBe('fresh')
    expect(second.env.get('BUFFER_API_KEY')).toBe('manual')
    expect(second.changes).toContainEqual({ key: 'BUFFER_API_KEY', action: 'preserve' })
    expect(second.write).toBe(false)
  })
  it('updates a rotated database URL and drops the variables of another storage mode', () => {
    const current = new Map([
      ['DATABASE_URL', 'postgresql://old'],
      ['PAYLOAD_SECRET', 'kept'],
      ['S3_BUCKET', 'stale'],
    ])
    const plan = planVpsEnv({ current, backup, config, ...urls })
    expect(plan.changes).toContainEqual({ key: 'DATABASE_URL', action: 'update' })
    expect(plan.changes).toContainEqual({ key: 'S3_BUCKET', action: 'remove' })
    expect(plan.changes).toContainEqual({ key: 'PAYLOAD_SECRET', action: 'keep' })
    expect(plan.env.has('S3_BUCKET')).toBe(false)
  })
  it('plugs R2 keys in through storage.mode only', () => {
    const s3 = { mode: 's3-keys', s3: { bucket: 'b', endpoint: 'https://r2.example' } }
    expect(() => storageEnv(s3, noSources)).toThrow(/S3_ACCESS_KEY_ID/)
    const vars = storageEnv(s3, {
      backup,
      env: { S3_ACCESS_KEY_ID: 'k' },
      current: new Map([['S3_SECRET_ACCESS_KEY', 's']]),
    })
    expect(Object.fromEntries(vars)).toEqual({
      S3_BUCKET: 'b',
      S3_ENDPOINT: 'https://r2.example',
      S3_REGION: 'auto',
      S3_ACCESS_KEY_ID: 'k',
      S3_SECRET_ACCESS_KEY: 's',
    })
    expect(() => storageEnv({ mode: 'gateway' }, noSources)).toThrow(/storage.gateway.url/)
    expect(() => storageEnv({ mode: 'nope' }, noSources)).toThrow(/storage.mode/)
  })
  it('generates the gateway token once and pushes it only when it changes', () => {
    const gatewayConfig = {
      ...config,
      storage: { mode: 'gateway', gateway: { url: 'https://media.example.workers.dev/' } },
    }
    const first = planVpsEnv({
      current: new Map([['BLOB_READ_WRITE_TOKEN', 'stale']]),
      backup,
      config: gatewayConfig,
      ...urls,
      newSecret: () => 'fresh',
    })
    expect(first.env.get('MEDIA_GATEWAY_URL')).toBe('https://media.example.workers.dev')
    expect(first.env.get('MEDIA_GATEWAY_TOKEN')).toBe('fresh')
    expect(first.env.has('BLOB_READ_WRITE_TOKEN')).toBe(false)
    expect(gatewaySecretToPush(first)).toBe(true)

    const newSecret = vi.fn(() => 'other')
    const current = parseEnv(serializeEnv(first.env))
    const second = planVpsEnv({ current, backup, config: gatewayConfig, ...urls, newSecret })
    expect(second.env.get('MEDIA_GATEWAY_TOKEN')).toBe('fresh')
    expect(second.write).toBe(false)
    expect(gatewaySecretToPush(second)).toBe(false)
    expect(gatewaySecretToPush(second, true)).toBe(true)
    expect(gatewaySecretToPush(planVpsEnv({ current: new Map(), backup, config, ...urls }))).toBe(
      false,
    )
    const bad = { mode: 'gateway', gateway: { url: 'http://media.example' } }
    expect(() => storageEnv(bad, noSources)).toThrow(/https/)
  })
  it('generates declared Worker secrets once and pushes each only when it changes', () => {
    const shared = {
      ...config,
      env: {
        ...config.env,
        workerSecrets: [{ key: 'SCHEDULER_SECRET', wranglerConfig: 'workers/cron/wrangler.jsonc' }],
      },
      storage: { mode: 'gateway', gateway: { url: 'https://media.example.workers.dev' } },
    }
    const first = planVpsEnv({
      current: new Map(),
      backup,
      config: shared,
      ...urls,
      newSecret: () => 'fresh',
    })
    expect(first.env.get('SCHEDULER_SECRET')).toBe('fresh')
    expect(workerSecretsToPush(first, shared).map((s) => s.key)).toEqual([
      'SCHEDULER_SECRET',
      'MEDIA_GATEWAY_TOKEN',
    ])
    const current = parseEnv(serializeEnv(first.env))
    const second = planVpsEnv({
      current,
      backup,
      config: shared,
      ...urls,
      newSecret: () => 'other',
    })
    expect(second.env.get('SCHEDULER_SECRET')).toBe('fresh')
    expect(second.write).toBe(false)
    expect(workerSecretsToPush(second, shared)).toEqual([])
    expect(workerSecretsToPush(second, shared, true)).toHaveLength(2)
    expect(workerSecrets(config)).toEqual([])
    const bad = {
      ...shared,
      env: { ...shared.env, workerSecrets: [{ key: 'X', wranglerConfig: '../x; rm' }] },
    }
    expect(() => workerSecrets(bad)).toThrow(/invalid entry/)
  })
  it('quotes values literally and refuses what it cannot write safely', () => {
    const env = new Map([['A', 'x$y']])
    expect(serializeEnv(env)).toContain("A='x$y'")
    expect(parseEnv(serializeEnv(env)).get('A')).toBe('x$y')
    expect(() => serializeEnv(new Map([['A', "it's $"]]))).toThrow(/single quote/)
    expect(() => serializeEnv(new Map([['A', 'a\nb']]))).toThrow(/multi-line/)
  })
  it('requires a pooled URL for the runtime and a direct one for migrations', () => {
    const args = { projectId: 'p', branchId: 'b', database: 'd', role: 'r' }
    const run = vi.fn((_args: string[]) => ({ status: 0, stdout: urls.databaseURL }))
    expect(neonConnectionString({ run, ...args, pooled: true })).toBe(urls.databaseURL)
    expect(run.mock.lastCall?.[0]).toContain('--pooled')
    expect(() => neonConnectionString({ run, ...args })).toThrow(/pooled/)
    const direct = () => ({ status: 0, stdout: urls.directDatabaseURL })
    expect(() => neonConnectionString({ run: direct, ...args, pooled: true })).toThrow(/direct/)
  })
})

describe('deploy arguments and files', () => {
  it('is a dry run unless --apply is passed', () => {
    expect(parseDeployArgs([])).toMatchObject({ apply: false, migrate: false, caddy: false })
    expect(parseDeployArgs(['--apply', '--migrate', '--tag=abc123']).tag).toBe('abc123')
    expect(() => parseDeployArgs(['--tag=a;rm'])).toThrow(/tag/)
    expect(() => parseDeployArgs(['--force'])).toThrow(/unknown/)
    expect(parseDeployArgs(['--sync-gateway-secret']).syncWorkerSecrets).toBe(true)
    expect(gatewayDeployArgs([]).args).toContain('--dry-run')
    expect(gatewayDeployArgs(['--apply']).args).not.toContain('--dry-run')
    expect(() => gatewayDeployArgs(['--force'])).toThrow(/unknown/)
  })
  it('accepts only plain absolute remote paths', () => {
    expect(assertSafePath('/opt/trigenys-insight')).toBe('/opt/trigenys-insight')
    expect(() => assertSafePath('/opt/x; rm -rf /')).toThrow(/unsafe/)
    expect(() => assertSafePath('/opt/../etc')).toThrow(/unsafe/)
  })
  it('keeps the VPS limits of the compose file', () => {
    const read = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8')
    const compose = read('../../deploy/vps/compose.yml')
    expect(compose).toMatch(/mem_limit: 640m/)
    expect(compose).toMatch(/cpus: 1/)
    expect(compose).toMatch(/--max-old-space-size=448/)
    expect(compose).toMatch(/127\.0\.0\.1:8795:3000/)
    expect(compose).toMatch(/env_file: \.env/)
    expect(compose).not.toMatch(/build:/)
    const deploy = JSON.parse(read('../../deploy/vps/deploy.config.json'))
    expect(deploy.minAvailableMB).toBe(800)
    expect(deploy.build).toMatchObject({ memory: '5g', cpus: 3 })
    const dockerfile = read('../../Dockerfile')
    expect(dockerfile).toMatch(/^USER node$/m)
    expect(dockerfile).toMatch(/^HEALTHCHECK /m)
    // Migrations are their own target: the server command never runs them.
    expect(dockerfile).toMatch(/CMD \["node", "server\.js"\]\s*$/)
  })
})
