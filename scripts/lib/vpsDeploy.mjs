// Pure logic of scripts/deploy-vps.mjs: argument parsing, the RAM guard and the
// reconciliation of the VPS `.env`. No I/O here; values are never logged, only key names.
import { randomBytes } from 'node:crypto'
import { readEnvFileValue } from './migrationAccess.mjs'

export const STORAGE_MODES = ['vercel-blob', 's3-keys', 'gateway']

// The deployed connection is authoritative. A later deployment must never undo
// a reviewed database migration or credential rotation by querying Neon again.
export function resolveDatabaseConnections({ current, initialize }) {
  const databaseURL = current.get('DATABASE_URL')?.trim()
  const directDatabaseURL = current.get('DATABASE_URL_UNPOOLED')?.trim()
  if (databaseURL || directDatabaseURL) {
    if (!databaseURL || !directDatabaseURL)
      throw new Error('VPS database configuration is incomplete: both database URL keys are required')
    validateDatabaseURL(databaseURL)
    validateDatabaseURL(directDatabaseURL)
    return { databaseURL, directDatabaseURL }
  }
  const initial = initialize()
  validateDatabaseURL(initial.databaseURL)
  validateDatabaseURL(initial.directDatabaseURL)
  return initial
}

function validateDatabaseURL(value) {
  // Never include a connection string in an error: it contains a password.
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('Invalid database connection URL')
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.pathname === '/')
    throw new Error('Invalid database connection URL')
}

/** @param {string[]} argv */
export function parseDeployArgs(argv) {
  const opts = {
    apply: false,
    migrate: false,
    caddy: false,
    rebuild: false,
    allowDirty: false,
    syncWorkerSecrets: false,
    /** @type {string | undefined} */
    tag: undefined,
  }
  for (const arg of argv) {
    if (arg === '--apply') opts.apply = true
    else if (arg === '--migrate') opts.migrate = true
    else if (arg === '--caddy') opts.caddy = true
    else if (arg === '--rebuild') opts.rebuild = true
    else if (arg === '--allow-dirty') opts.allowDirty = true
    // --sync-gateway-secret is kept as an alias of --sync-worker-secrets.
    else if (arg === '--sync-worker-secrets' || arg === '--sync-gateway-secret')
      opts.syncWorkerSecrets = true
    else if (arg.startsWith('--tag=')) {
      const tag = arg.slice('--tag='.length)
      if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag))
        throw new Error(`invalid image tag: ${tag}`)
      opts.tag = tag
    } else throw new Error(`unknown argument: ${arg}`)
  }
  return opts
}

// Available memory in MB from `free -m` (the "available" column of the Mem: row).
/** @param {string} text */
export function availableMegabytes(text) {
  const lines = String(text).split(/\r?\n/)
  const header = lines.find((line) => /\bavailable\b/.test(line))
  const mem = lines.find((line) => /^Mem:/.test(line.trim()))
  if (!header || !mem) throw new Error('unexpected `free -m` output')
  const column = header.trim().split(/\s+/).indexOf('available')
  // The Mem: row starts with its label, which the header row does not have.
  const value = Number(mem.trim().split(/\s+/)[column + 1])
  if (!Number.isFinite(value)) throw new Error('unexpected `free -m` output')
  return value
}

/** @param {string} text @param {number} minMB */
export function ramGuard(text, minMB) {
  const available = availableMegabytes(text)
  return {
    ok: available >= minMB,
    available,
    message:
      available >= minMB
        ? `VPS memory available: ${available} MB (minimum ${minMB} MB)`
        : `VPS memory available: ${available} MB, below the ${minMB} MB minimum: refusing to deploy`,
  }
}

// Ordered KEY=value pairs of a dotenv file; comments and blank lines are dropped.
/** @param {string | null | undefined} text */
export function parseEnv(text) {
  const env = new Map()
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim())
    if (match) env.set(match[1], readEnvFileValue(line.trim(), match[1]) ?? '')
  }
  return env
}

const needsQuotes = (value) => /[\s#"'$`\\]/.test(value)

/** @param {Map<string, string>} env */
export function serializeEnv(env) {
  const lines = ['# Managed by scripts/deploy-vps.mjs. Keys it does not manage are kept.']
  for (const [key, value] of env) {
    if (/[\r\n]/.test(value)) throw new Error(`${key}: multi-line values are not supported`)
    if (!needsQuotes(value)) lines.push(`${key}=${value}`)
    // Single quotes keep the value literal for Compose (no `$` interpolation).
    else if (value.includes("'"))
      throw new Error(`${key}: values with a single quote are not supported`)
    else lines.push(`${key}='${value}'`)
  }
  return `${lines.join('\n')}\n`
}

export const generateSecret = () => randomBytes(32).toString('base64url')

export const GATEWAY_TOKEN = 'MEDIA_GATEWAY_TOKEN'

/** @param {unknown} value */
function gatewayURL(value) {
  let url
  try {
    url = new URL(String(value ?? ''))
  } catch {
    throw new Error('storage gateway: storage.gateway.url must be an absolute https URL')
  }
  if (url.protocol !== 'https:' || url.search || url.hash || url.username || url.password)
    throw new Error('storage gateway: storage.gateway.url must be a plain https origin')
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

// True when the Worker must receive MEDIA_GATEWAY_TOKEN before the .env is written:
// the token is new, or the operator asked for a resync.
/** @param {{ changes: { key: string, action: string }[] }} plan @param {boolean} [force] */
export function gatewaySecretToPush(plan, force = false) {
  return secretChanged(plan, GATEWAY_TOKEN, force)
}

/** @param {{ changes: { key: string, action: string }[] }} plan @param {string} key @param {boolean} force */
function secretChanged(plan, key, force) {
  const change = plan.changes.find((item) => item.key === key)
  if (!change) return false
  return force || change.action === 'add' || change.action === 'update'
}

export const GATEWAY_WRANGLER_CONFIG = 'workers/media-gateway/wrangler.jsonc'

// Secrets shared between the VPS .env and a Worker, declared in deploy.config.json
// (env.workerSecrets) plus the gateway token in gateway mode. Each is generated once and
// pushed to its Worker (wrangler secret put) only when new, changed, or on --sync-worker-secrets.
/** @param {{ env: { generateOnce?: string[], workerSecrets?: { key: string, wranglerConfig: string }[] }, storage: any }} config */
export function workerSecrets(config) {
  const list = [...(config.env.workerSecrets ?? [])]
  for (const item of list)
    if (
      !/^[A-Z][A-Z0-9_]*$/.test(item.key) ||
      !/^[A-Za-z0-9._/-]+.jsonc?$/.test(item.wranglerConfig)
    )
      throw new Error(`env.workerSecrets: invalid entry ${JSON.stringify(item)}`)
  if (config.storage.mode === 'gateway')
    list.push({
      key: GATEWAY_TOKEN,
      wranglerConfig: config.storage.gateway?.wranglerConfig ?? GATEWAY_WRANGLER_CONFIG,
    })
  return list
}

/**
 * @param {{ changes: { key: string, action: string }[] }} plan
 * @param {Parameters<typeof workerSecrets>[0]} config
 * @param {boolean} [force]
 */
export function workerSecretsToPush(plan, config, force = false) {
  return workerSecrets(config).filter((item) => secretChanged(plan, item.key, force))
}

// Storage variables for the chosen mode. Switching mode only changes this function's
// input (deploy.config.json `storage.mode`), not the rest of the deployment.
/**
 * @param {{ mode: string, s3?: { bucket: string, endpoint: string, region?: string }, gateway?: { url: string } }} storage
 * @param {{ backup: string, env: Record<string, string | undefined>, current: Map<string, string>, newSecret?: () => string }} sources
 * @returns {Map<string, string>}
 */
export function storageEnv(storage, { backup, env, current, newSecret = generateSecret }) {
  if (!STORAGE_MODES.includes(storage.mode))
    throw new Error(`storage.mode must be one of ${STORAGE_MODES.join(', ')}`)
  if (storage.mode === 'vercel-blob') {
    const token =
      env.BLOB_READ_WRITE_TOKEN?.trim() || readEnvFileValue(backup, 'BLOB_READ_WRITE_TOKEN')
    if (!token)
      throw new Error('storage vercel-blob: BLOB_READ_WRITE_TOKEN not found in the env backup')
    return new Map([['BLOB_READ_WRITE_TOKEN', token]])
  }
  if (storage.mode === 'gateway') {
    const url = gatewayURL(storage.gateway?.url)
    // Generated once (32 random bytes), then kept: the Worker holds the same value.
    const token = current.get(GATEWAY_TOKEN) || newSecret()
    return new Map([
      ['MEDIA_GATEWAY_URL', url],
      [GATEWAY_TOKEN, token],
    ])
  }
  if (!storage.s3?.bucket || !storage.s3.endpoint)
    throw new Error('storage s3-keys: storage.s3.bucket and storage.s3.endpoint are required')
  const key = (name) => env[name]?.trim() || current.get(name)
  const accessKeyId = key('S3_ACCESS_KEY_ID')
  const secretAccessKey = key('S3_SECRET_ACCESS_KEY')
  if (!accessKeyId || !secretAccessKey)
    throw new Error(
      'storage s3-keys: S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be in the local environment or already on the VPS',
    )
  return new Map([
    ['S3_BUCKET', storage.s3.bucket],
    ['S3_ENDPOINT', storage.s3.endpoint],
    ['S3_REGION', storage.s3.region ?? 'auto'],
    ['S3_ACCESS_KEY_ID', accessKeyId],
    ['S3_SECRET_ACCESS_KEY', secretAccessKey],
  ])
}

// Variables of the other storage modes, removed when the mode changes.
const STORAGE_KEYS = [
  'BLOB_READ_WRITE_TOKEN',
  'S3_BUCKET',
  'S3_ENDPOINT',
  'S3_REGION',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'MEDIA_GATEWAY_URL',
  GATEWAY_TOKEN,
]

/**
 * Desired VPS `.env` from the current one. Managed keys are recomputed; secrets listed in
 * `generateOnce` keep their current value forever (a new PAYLOAD_SECRET logs every admin
 * out); keys the script does not manage are preserved.
 * @param {{
 *   current: Map<string, string>,
 *   backup: string,
 *   config: { publicURL: string, env: { copyFromBackup: string[], generateOnce: string[], workerSecrets?: { key: string, wranglerConfig: string }[] }, storage: any },
 *   databaseURL: string,
 *   directDatabaseURL: string,
 *   env?: Record<string, string | undefined>,
 *   newSecret?: () => string,
 * }} input
 */
export function planVpsEnv({
  current,
  backup,
  config,
  databaseURL,
  directDatabaseURL,
  env = {},
  newSecret = generateSecret,
}) {
  const managed = new Map([
    ['NODE_ENV', 'production'],
    ['NEXT_PUBLIC_SERVER_URL', config.publicURL],
    ['DATABASE_URL', databaseURL],
    ['DATABASE_URL_UNPOOLED', directDatabaseURL],
  ])
  const missing = []
  for (const key of config.env.copyFromBackup) {
    const value = readEnvFileValue(backup, key)
    if (value) managed.set(key, value)
    else missing.push(key)
  }
  for (const [key, value] of storageEnv(config.storage, { backup, env, current, newSecret }))
    managed.set(key, value)
  const once = [...config.env.generateOnce, ...(config.env.workerSecrets ?? []).map((s) => s.key)]
  for (const key of once) managed.set(key, current.get(key) || newSecret())

  const desired = new Map()
  const changes = []
  for (const [key, value] of current) {
    if (managed.has(key)) continue
    if (STORAGE_KEYS.includes(key)) {
      changes.push({ key, action: 'remove' })
      continue
    }
    desired.set(key, value)
    changes.push({ key, action: 'preserve' })
  }
  for (const [key, value] of managed) {
    desired.set(key, value)
    const action = !current.has(key) ? 'add' : current.get(key) === value ? 'keep' : 'update'
    changes.push({ key, action })
  }
  const write = changes.some((change) => ['add', 'update', 'remove'].includes(change.action))
  return { env: desired, changes, write, missing }
}

// Fixed remote paths only: they are interpolated into ssh command lines.
/** @param {string} value */
export function assertSafePath(value) {
  if (!/^\/[A-Za-z0-9._/-]+$/.test(value) || value.includes('..'))
    throw new Error(`unsafe remote path: ${value}`)
  return value
}
