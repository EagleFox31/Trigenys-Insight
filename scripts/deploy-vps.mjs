#!/usr/bin/env node
// Deploys Insight to the shared VPS from this machine (deploy/vps/deploy.config.json).
// Dry run by default: reads the VPS state (free memory, current .env, loaded image) and
// prints the plan, key names only. --apply converges it:
//
//   node scripts/deploy-vps.mjs [--apply] [--migrate] [--caddy] [--rebuild] [--tag=<tag>] [--allow-dirty]
//                               [--sync-worker-secrets]
//
//   1. refuses when the VPS has less than minAvailableMB of available memory;
//   2. builds the image locally in a capped buildx builder (never on the VPS);
//   3. --migrate: runs `payload migrate` locally from the image's migrate target;
//   4. `docker save | ssh docker load`, skipped when the VPS already has that image;
//   5. writes compose.yml and .env (mode 600) only when their content changes;
//   6. `docker compose up -d`, then waits for the container healthcheck;
//   7. --caddy: installs the site file, validates the Caddy config, reloads (restores on failure).
//
// Existing database URLs are preserved. Neon is consulted only to initialize a
// VPS with neither database key. Public values and the
// storage token from the Vercel env backup; PAYLOAD_SECRET and PREVIEW_SECRET are generated
// once and then kept as they are on the VPS. No value is ever printed.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { expandHome, globalCLI, neonConnectionString } from './lib/migrationAccess.mjs'
import {
  assertSafePath,
  parseDeployArgs,
  parseEnv,
  planVpsEnv,
  ramGuard,
  resolveDatabaseConnections,
  serializeEnv,
  workerSecretsToPush,
} from './lib/vpsDeploy.mjs'

const root = new URL('../', import.meta.url)
const readJSON = (relative) => JSON.parse(fs.readFileSync(new URL(relative, root), 'utf8'))
const config = readJSON('deploy/vps/deploy.config.json')
const neon = readJSON('scripts/migration.config.json').neon
const opts = parseDeployArgs(process.argv.slice(2))
const remoteDir = assertSafePath(config.remoteDir)
const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const log = (message) => console.log(message)

function run(cmd, args, { input, env, inherit = false } = {}) {
  const result = spawnSync(cmd, args, {
    cwd: root,
    input,
    env: env ? { ...process.env, ...env } : process.env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: inherit ? ['ignore', 'inherit', 'inherit'] : ['pipe', 'pipe', 'pipe'],
  })
  if (result.error) throw result.error
  return result
}

function must(result, what) {
  if (result.status !== 0) throw new Error(`${what} failed (exit ${result.status})`)
  return result.stdout ?? ''
}

const sshArgs = [
  '-o',
  'IdentitiesOnly=yes',
  '-o',
  'BatchMode=yes',
  '-i',
  expandHome(config.ssh.identityFile),
  config.ssh.host,
]
// Remote commands are fixed strings; only validated paths and tags are interpolated.
const ssh = (command, options) => run('ssh', [...sshArgs, command], options)

function gitTag() {
  const sha = must(run('git', ['rev-parse', '--short=12', 'HEAD']), 'git rev-parse').trim()
  const dirty = must(run('git', ['status', '--porcelain']), 'git status').trim() !== ''
  if (dirty && !opts.allowDirty && opts.apply)
    throw new Error('working tree has uncommitted changes: commit them or pass --allow-dirty')
  return dirty ? `${sha}-dirty` : sha
}

function remoteState() {
  const free = must(ssh('free -m'), 'ssh free -m')
  const envFile = ssh(`sudo cat ${remoteDir}/.env 2>/dev/null || true`)
  const compose = ssh(`sudo cat ${remoteDir}/compose.yml 2>/dev/null || true`)
  return {
    free,
    envText: must(envFile, 'read remote .env'),
    composeText: must(compose, 'read remote compose.yml'),
  }
}

function imageId(ref, remote) {
  const command = `sudo docker image inspect --format '{{.Id}}' ${ref} 2>/dev/null || true`
  const result = remote
    ? ssh(command)
    : run('docker', ['image', 'inspect', '--format', '{{.Id}}', ref])
  return result.status === 0 ? String(result.stdout).trim() || null : null
}

// The builder name carries its caps: changing build.memory or build.cpus creates a new
// capped builder instead of silently reusing one with the old limits.
const builderName = () => `${config.build.builder}-${config.build.memory}-${config.build.cpus}cpu`

function ensureBuilder() {
  const { memory, cpus } = config.build
  const builder = builderName()
  if (run('docker', ['buildx', 'inspect', builder]).status === 0) return
  must(
    run('docker', [
      'buildx',
      'create',
      '--name',
      builder,
      '--driver',
      'docker-container',
      '--driver-opt',
      `memory=${memory}`,
      '--driver-opt',
      `memory-swap=${memory}`,
      '--driver-opt',
      `cpu-quota=${Math.round(cpus * 100000)}`,
      '--driver-opt',
      'cpu-period=100000',
    ]),
    'docker buildx create',
  )
}

function build(target, ref) {
  ensureBuilder()
  must(
    run(
      'docker',
      [
        'buildx',
        'build',
        '--builder',
        builderName(),
        '--platform',
        config.platform,
        '--target',
        target,
        '--build-arg',
        `NEXT_PUBLIC_SERVER_URL=${config.publicURL}`,
        '--load',
        '-t',
        ref,
        '.',
      ],
      { inherit: true },
    ),
    `docker build (${target})`,
  )
}

function transfer(ref) {
  return new Promise((resolve, reject) => {
    const save = spawn('docker', ['save', ref], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] })
    const load = spawn('ssh', ['-C', ...sshArgs, 'sudo docker load'], {
      stdio: ['pipe', 'inherit', 'inherit'],
    })
    save.stdout.pipe(load.stdin)
    let pending = 2
    const done = (what) => (code) => {
      if (code !== 0) reject(new Error(`${what} failed (exit ${code})`))
      else if (--pending === 0) resolve()
    }
    save.on('close', done('docker save'))
    load.on('close', done('ssh docker load'))
  })
}

function writeRemote(file, content, mode) {
  must(
    ssh(`sudo install -d -m 750 ${remoteDir} && sudo install -m ${mode} /dev/stdin ${file}`, {
      input: content,
    }),
    `write ${file}`,
  )
}

async function waitHealthy(name, seconds = 180) {
  for (let elapsed = 0; elapsed < seconds; elapsed += 5) {
    const status = ssh(`sudo docker inspect --format '{{.State.Health.Status}}' ${name}`)
    const value = String(status.stdout).trim()
    if (value === 'healthy') return
    if (value === 'unhealthy') break
    await new Promise((resolve) => setTimeout(resolve, 5000))
  }
  throw new Error(`container ${name} did not become healthy: see \`sudo docker logs ${name}\``)
}

function installCaddy() {
  const target = assertSafePath(config.caddy.target)
  const main = assertSafePath(config.caddy.mainConfig)
  const content = fs.readFileSync(new URL(config.caddy.source, root), 'utf8')
  const current = must(ssh(`sudo cat ${target} 2>/dev/null || true`), 'read caddy site')
  if (current === content) return log('caddy: site file unchanged')
  const backup = `${target}.previous`
  must(ssh(`if [ -f ${target} ]; then sudo cp ${target} ${backup}; fi`), 'backup caddy site')
  must(ssh(`sudo install -m 644 /dev/stdin ${target}`, { input: content }), 'write caddy site')
  const valid = ssh(`sudo caddy validate --adapter caddyfile --config ${main}`)
  if (valid.status !== 0) {
    ssh(`if [ -f ${backup} ]; then sudo mv ${backup} ${target}; else sudo rm -f ${target}; fi`)
    throw new Error('caddy validate failed: previous site file restored, Caddy not reloaded')
  }
  must(ssh('sudo systemctl reload caddy'), 'reload caddy')
  log('caddy: site file installed and Caddy reloaded')
}

// The value goes through stdin; wrangler's output is captured and never printed.
/** @param {{ key: string, wranglerConfig: string }} secret @param {string} value */
function pushWorkerSecret({ key, wranglerConfig }, value) {
  const wrangler = globalCLI('wrangler')
  const result = wrangler(['secret', 'put', key, '--config', wranglerConfig], {
    cwd: root,
    input: value,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  if (result.error) throw result.error
  if (result.status !== 0)
    throw new Error(`wrangler secret put ${key} failed (exit ${result.status})`)
  log(`worker secret: ${key} pushed (${wranglerConfig})`)
}

async function main() {
  log(opts.apply ? 'mode: apply' : 'mode: dry run (pass --apply to deploy)')
  const tag = opts.tag ?? gitTag()
  const ref = `${config.image}:${tag}`

  const state = remoteState()
  const guard = ramGuard(state.free, config.minAvailableMB)
  log(guard.message)
  if (!guard.ok && opts.apply) process.exit(1)

  const current = parseEnv(state.envText)
  const connections = resolveDatabaseConnections({
    current,
    initialize: () => {
      const neonArgs = { run: globalCLI('neonctl'), ...neon }
      return {
        databaseURL: neonConnectionString({ ...neonArgs, pooled: true }),
        directDatabaseURL: neonConnectionString(neonArgs),
      }
    },
  })
  const plan = planVpsEnv({
    current,
    backup: fs.readFileSync(expandHome(config.env.backupFile), 'utf8'),
    config,
    ...connections,
    env: process.env,
  })
  for (const { key, action } of plan.changes) log(`  .env ${action.padEnd(8)} ${key}`)
  for (const key of plan.missing) log(`  .env missing  ${key} (absent from the env backup)`)
  const envText = serializeEnv(plan.env)
  const composeText = fs.readFileSync(new URL('deploy/vps/compose.yml', root), 'utf8')
  const composeChanged = sha256(composeText) !== sha256(state.composeText)
  const remoteImage = imageId(ref, true)
  log(`image ${ref}: ${remoteImage ? 'already on the VPS' : 'to build and transfer'}`)
  log(`compose.yml: ${composeChanged ? 'to write' : 'unchanged'}`)
  log(`.env: ${plan.write ? 'to write' : 'unchanged'}`)
  if (opts.migrate) log('migrations: to run locally before the restart')
  if (opts.caddy) log(`caddy: ${config.caddy.target} to reconcile`)
  const toPush = workerSecretsToPush(plan, config, opts.syncWorkerSecrets)
  for (const { key, wranglerConfig } of toPush)
    log(`worker secret: ${key} to push (${wranglerConfig}, wrangler secret put)`)
  if (!opts.apply) return

  const localImage = opts.rebuild ? null : imageId(ref, false)
  if (!localImage && (!remoteImage || opts.rebuild)) build('runner', ref)
  if (opts.migrate) {
    const migrateRef = `${config.image}-migrate:${tag}`
    build('migrate', migrateRef)
    // Values reach the container through this process's environment, never argv.
    must(
      run(
        'docker',
        [
          'run',
          '--rm',
          '--memory',
          config.migrate.memory,
          '--cpus',
          String(config.migrate.cpus),
          '-e',
          'DATABASE_URL_UNPOOLED',
          '-e',
          'DATABASE_URL',
          '-e',
          'PAYLOAD_SECRET',
          migrateRef,
        ],
        {
          inherit: true,
          env: {
            DATABASE_URL_UNPOOLED: plan.env.get('DATABASE_URL_UNPOOLED'),
            DATABASE_URL: plan.env.get('DATABASE_URL'),
            PAYLOAD_SECRET: plan.env.get('PAYLOAD_SECRET'),
          },
        },
      ),
      'payload migrate',
    )
  }
  if (!remoteImage || opts.rebuild) await transfer(ref)
  if (composeChanged) writeRemote(`${remoteDir}/compose.yml`, composeText, 644)
  // Workers get their secrets before the .env: if a push fails, the next run retries.
  for (const secret of toPush) pushWorkerSecret(secret, plan.env.get(secret.key))
  if (plan.write) writeRemote(`${remoteDir}/.env`, envText, 600)
  must(
    ssh(
      // DEPLOYED_IMAGE / PREVIOUS_IMAGE record the running and the previous tag (rollback).
      // The whole step runs as root: the directory is root-owned (750) and holds the .env.
      `sudo sh -c 'cd ${remoteDir} && INSIGHT_IMAGE=${ref} docker compose -f compose.yml up -d --remove-orphans` +
        ` && if [ -f DEPLOYED_IMAGE ] && [ "$(cat DEPLOYED_IMAGE)" != ${ref} ]; then cp DEPLOYED_IMAGE PREVIOUS_IMAGE; fi` +
        ` && echo ${ref} > DEPLOYED_IMAGE'`,
      { inherit: true },
    ),
    'docker compose up',
  )
  await waitHealthy(config.containerName)
  log(`deployed ${ref}`)
  if (opts.caddy) installCaddy()
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
