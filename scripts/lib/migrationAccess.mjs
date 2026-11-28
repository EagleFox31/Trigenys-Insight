// Resolves the credentials of the media migration from access already present on the
// machine (CLI logins, env backups), so no secret has to be written by hand.
// Every function takes its I/O (file reads, process runs, clock) as parameters, and no
// resolved value is ever logged: errors name the source, never the secret.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function expandHome(value, home = os.homedir()) {
  return typeof value === 'string' ? value.replace(/^~(?=$|[\\/])/, home) : value
}

// Reads one KEY=value line of a dotenv file, removing surrounding quotes.
export function readEnvFileValue(text, name) {
  const line = text.split(/\r?\n/).find((item) => item.startsWith(`${name}=`))
  if (!line) return null
  const value = line
    .slice(name.length + 1)
    .trim()
    .replace(/^(["'])(.*)\1$/, '$2')
  return value || null
}

// Reads a top-level `key = "value"` of a TOML file (wrangler's config format).
export function readTomlString(text, key) {
  const match = new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, 'm').exec(text)
  return match ? match[1] : null
}

// OAuth token from `wrangler login`. When it is missing or expired (with one minute of
// margin), `refresh()` runs a wrangler command that renews it, then the file is re-read.
export async function wranglerOAuthToken({ readConfig, refresh, now = () => Date.now() }) {
  const parse = (text) => ({
    token: readTomlString(text, 'oauth_token'),
    expires: Date.parse(readTomlString(text, 'expiration_time') ?? ''),
  })
  const usable = ({ token, expires }) =>
    Boolean(token) && Number.isFinite(expires) && expires - 60_000 > now()
  let current = parse(readConfig())
  if (!usable(current)) {
    await refresh()
    current = parse(readConfig())
  }
  if (!usable(current))
    throw new Error('wrangler OAuth token unavailable or expired: run `wrangler login`')
  return current.token
}

// Postgres connection string from an authenticated neonctl: direct by default (migrations),
// pooled on request (application runtime). The role is required when the branch has
// several (neonctl then refuses to pick one).
/** @param {{ run: Function, projectId: string, branchId: string, database: string, role?: string, pooled?: boolean }} options */
export function neonConnectionString({ run, projectId, branchId, database, role, pooled = false }) {
  const result = run([
    'connection-string',
    branchId,
    '--project-id',
    projectId,
    '--database-name',
    database,
    ...(role ? ['--role-name', role] : []),
    ...(pooled ? ['--pooled'] : []),
  ])
  if (result.status !== 0)
    throw new Error(`neonctl connection-string failed (exit ${result.status})`)
  const value = String(result.stdout).trim().split(/\r?\n/).pop()?.trim() ?? ''
  if (!/^postgres(ql)?:\/\//.test(value)) throw new Error('neonctl returned no connection string')
  if (new URL(value).hostname.includes('-pooler') !== pooled)
    throw new Error(`neonctl returned a ${pooled ? 'direct' : 'pooled'} connection string`)
  return value
}

// Runs a globally installed npm CLI through the current Node binary, without a shell,
// so arguments (object keys with spaces or accents) are passed verbatim.
export function globalCLI(pkg, binName = pkg, { spawn = spawnSync } = {}) {
  let entry
  const resolve = () => {
    if (entry) return entry
    // npm is a .cmd shim on Windows, so it needs a shell there; a fixed command line
    // without an argument array avoids passing arguments through it (DEP0190).
    const root =
      process.platform === 'win32'
        ? spawn('npm root -g', { encoding: 'utf8', shell: true })
        : spawn('npm', ['root', '-g'], { encoding: 'utf8' })
    if (root.status !== 0) throw new Error('npm root -g failed')
    const dir = path.join(String(root.stdout).trim(), pkg)
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[binName]
    if (!bin) throw new Error(`${pkg} has no ${binName} binary`)
    entry = path.join(dir, bin)
    return entry
  }
  return (args, options = {}) =>
    spawn(process.execPath, [resolve(), ...args], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      ...options,
    })
}

// Contents of the first readable file among candidates (wrangler's path depends on the OS).
export function readFirst(readFile, candidates) {
  for (const candidate of candidates) {
    try {
      return readFile(expandHome(candidate))
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  throw new Error(`none of these files exists: ${candidates.join(', ')}`)
}

// Environment variables win; otherwise each value comes from its configured source.
export async function resolveMigrationAccess({ env, config, deps }) {
  const access = {}
  access.blobToken =
    env.BLOB_READ_WRITE_TOKEN?.trim() ||
    readEnvFileValue(deps.readFile(expandHome(config.blob.envFile)), 'BLOB_READ_WRITE_TOKEN')
  if (!access.blobToken)
    throw new Error(`BLOB_READ_WRITE_TOKEN not found in ${config.blob.envFile}`)
  access.databaseURL =
    env.DATABASE_URL_UNPOOLED?.trim() ||
    (config.neon ? neonConnectionString({ run: deps.neonctl, ...config.neon }) : null)
  if (env.S3_ACCESS_KEY_ID?.trim() && env.S3_SECRET_ACCESS_KEY?.trim()) {
    access.target = { kind: 's3' }
  } else {
    access.target = {
      kind: 'r2-rest',
      accountId: env.R2_ACCOUNT_ID?.trim() || config.r2.accountId,
      bucket: env.S3_BUCKET?.trim() || config.r2.bucket,
      token:
        env.CLOUDFLARE_API_TOKEN?.trim() ||
        (await wranglerOAuthToken({
          readConfig: () => readFirst(deps.readFile, [config.r2.wranglerConfig].flat()),
          refresh: deps.refreshWrangler,
        })),
    }
  }
  return access
}
