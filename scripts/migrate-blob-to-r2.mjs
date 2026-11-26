#!/usr/bin/env node
// Copies Vercel Blob media objects to an S3-compatible bucket (Cloudflare R2) under the
// keys the S3 adapter reads (`media/<filename>` from the media table).
// Idempotent: objects already present with the same size are skipped.
// Dry run by default; pass --apply to copy. --apply requires the database, because
// object keys and the choice between re-uploaded copies come from the media rows.
//
//   node --env-file=.env.migration scripts/migrate-blob-to-r2.mjs [--apply] [--prefix=media/] [--concurrency=4]
//
// Env: BLOB_READ_WRITE_TOKEN, S3_BUCKET, S3_ENDPOINT, S3_ACCESS_KEY_ID,
//      S3_SECRET_ACCESS_KEY, S3_REGION (default auto),
//      DATABASE_URL_UNPOOLED (preferred) or DATABASE_URL. Secrets are never printed.
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import pg from 'pg'
import {
  listBlobs,
  loadMediaRows,
  mediaReferences,
  migrateBlobs,
  parseArgs,
  planCopies,
  requireEnv,
} from './lib/mediaMigration.mjs'

async function loadReferences(env) {
  const connectionString = env.DATABASE_URL_UNPOOLED?.trim() || env.DATABASE_URL?.trim()
  if (!connectionString) return { refs: null, reason: 'no DATABASE_URL_UNPOOLED or DATABASE_URL' }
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

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const env = process.env
  requireEnv(env, ['BLOB_READ_WRITE_TOKEN', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'])
  const db = await loadReferences(env)
  if (opts.apply && db.refs === null) throw new Error(`--apply needs the database: ${db.reason}`)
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
  const blobs = []
  for await (const blob of listBlobs({ token: env.BLOB_READ_WRITE_TOKEN.trim(), prefix: opts.prefix }))
    blobs.push(blob)
  const plan = planCopies(blobs, db.refs, opts.prefix)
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
      missing: plan.missing.length,
      unreferenced: plan.unreferenced,
    }),
  )
  for (const item of plan.arbitrate) console.log(`to arbitrate (${item.reason}): ${item.key} [${item.candidates.length}]`)
  for (const item of plan.missing) console.log(`missing (${item.reason}): id=${item.id} ${item.column}`)
  const summary = await migrateBlobs({
    items: plan.copies,
    client,
    commands: { HeadObjectCommand, PutObjectCommand },
    bucket: env.S3_BUCKET.trim(),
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
