#!/usr/bin/env node
// Copies Vercel Blob media objects to Cloudflare R2 under the keys the S3 adapter reads
// (`media/<filename>` from the media table).
// Idempotent: objects already present with the same size are skipped.
// Dry run by default; pass --apply to copy. --apply requires the database, because
// object keys and the choice between re-uploaded copies come from the media rows.
//
//   node scripts/migrate-blob-to-r2.mjs [--apply] [--prefix=media/] [--concurrency=4] [--neon-role=trigenys_app]
//
// Access is resolved automatically from what the machine already has (see
// scripts/migration.config.json): the Blob token from the Vercel env backup, the direct
// database URL from neonctl, and R2 through its REST API with the `wrangler login` OAuth
// token (falling back to `wrangler r2 object`). Environment variables override each source:
// BLOB_READ_WRITE_TOKEN, DATABASE_URL_UNPOOLED, CLOUDFLARE_API_TOKEN, or S3_BUCKET,
// S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY for the S3 API. Secrets are never printed.
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import fs from 'node:fs'
import pg from 'pg'
import {
  listBlobs,
  settleIdentical,
  loadMediaRows,
  mediaReferences,
  migrateBlobs,
  parseArgs,
  planCopies,
  s3Target,
} from './lib/mediaMigration.mjs'
import { globalCLI, resolveMigrationAccess } from './lib/migrationAccess.mjs'
import { fallbackTarget, r2RestTarget, wranglerTarget } from './lib/migrationTargets.mjs'

const CONFIG = new URL('./migration.config.json', import.meta.url)

async function loadReferences(connectionString) {
  if (!connectionString) return { refs: null, reason: 'no database URL' }
  const client = new pg.Client({ connectionString })
  try {
    await client.connect()
    const { rows, urlColumns } = await loadMediaRows(client)
    return { refs: mediaReferences(rows, urlColumns), rows: rows.length }
  } catch (error) {
    return { refs: null, reason: `database unreachable (${error?.code ?? 'error'})` }
  } finally {
    await client.end().catch(() => {})
  }
}

function makeTarget(env, spec, wrangler) {
  if (spec.kind === 's3') {
    if (!env.S3_BUCKET?.trim()) throw new Error('S3_BUCKET is required with S3 access keys')
    const client = new S3Client({
      region: env.S3_REGION?.trim() || 'auto',
      ...(env.S3_ENDPOINT?.trim() ? { endpoint: env.S3_ENDPOINT.trim() } : {}),
      credentials: {
        accessKeyId: env.S3_ACCESS_KEY_ID.trim(),
        secretAccessKey: env.S3_SECRET_ACCESS_KEY.trim(),
      },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    })
    const target = s3Target({
      client,
      commands: { HeadObjectCommand, PutObjectCommand },
      bucket: env.S3_BUCKET.trim(),
    })
    return { kind: 's3', ...target }
  }
  return fallbackTarget(
    r2RestTarget(spec),
    () => wranglerTarget({ bucket: spec.bucket, run: wrangler }),
    (error) => console.log(`${error.message}; falling back to wrangler r2 object`),
  )
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const env = process.env
  const config = JSON.parse(fs.readFileSync(CONFIG, 'utf8'))
  if (opts.neonRole) config.neon = { ...config.neon, role: opts.neonRole }
  const wrangler = globalCLI('wrangler')
  const access = await resolveMigrationAccess({
    env,
    config,
    deps: {
      readFile: (file) => fs.readFileSync(file, 'utf8'),
      neonctl: globalCLI('neonctl'),
      refreshWrangler: () => wrangler(['whoami'], { stdio: 'ignore' }),
    },
  }).catch((error) => {
    throw new Error(`access: ${error.message}`)
  })
  const db = await loadReferences(access.databaseURL || env.DATABASE_URL?.trim())
  if (opts.apply && db.refs === null) throw new Error(`--apply needs the database: ${db.reason}`)
  const target = makeTarget(env, access.target, wrangler)
  const blobs = []
  for await (const blob of listBlobs({ token: access.blobToken, prefix: opts.prefix }))
    blobs.push(blob)
  const plan = planCopies(blobs, db.refs, opts.prefix)
  // Duplicates holding the same bytes are not a real choice: copy one of them.
  const settled = await settleIdentical(plan.arbitrate, blobs, async (url) => {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`Blob read failed (${response.status})`)
    return new Uint8Array(await response.arrayBuffer())
  })
  plan.copies.push(...settled.copies)
  plan.arbitrate = settled.remaining
  console.log(
    `${opts.apply ? 'APPLY' : 'DRY RUN'}: ${blobs.length} Blob objects under "${opts.prefix}", ` +
      (db.refs === null
        ? `no database (${db.reason}): keys from Blob pathnames, provisional`
        : `${db.rows} media rows, ${db.refs.length} Blob references`),
  )
  console.log(
    JSON.stringify({
      toCopy: plan.copies.length,
      arbitrate: plan.arbitrate.length,
      settledIdentical: settled.copies.length,
      missing: plan.missing.length,
      unreferenced: plan.unreferenced,
    }),
  )
  for (const item of plan.arbitrate)
    console.log(`to arbitrate (${item.reason}): ${item.key} [${item.candidates.length}]`)
  for (const item of plan.missing)
    console.log(`missing (${item.reason}): id=${item.id} ${item.column}`)
  // One request before the pool, so a refused credential stops here instead of per object.
  await target.size(`${opts.prefix}.migration-probe`)
  console.log(`target: ${target.kind}`)
  const summary = await migrateBlobs({
    items: plan.copies,
    target,
    apply: opts.apply,
    concurrency: opts.concurrency,
    log: (line) => console.log(line),
  })
  console.log(JSON.stringify(summary))
  if (!opts.apply && summary.planned) console.log('Re-run with --apply to copy.')
  if (summary.failed || plan.arbitrate.length || plan.missing.length) process.exitCode = 1
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Migration failed')
  process.exitCode = 1
})
