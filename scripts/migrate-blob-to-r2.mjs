#!/usr/bin/env node
// Copies Vercel Blob media objects to an S3-compatible bucket (Cloudflare R2) under
// the same keys. Idempotent: objects already present with the same size are skipped.
// Dry run by default; pass --apply to copy.
//
//   node --env-file=.env scripts/migrate-blob-to-r2.mjs [--apply] [--prefix=media/] [--concurrency=4]
//
// Env: BLOB_READ_WRITE_TOKEN, S3_BUCKET, S3_ENDPOINT, S3_ACCESS_KEY_ID,
//      S3_SECRET_ACCESS_KEY, S3_REGION (default auto). Secrets are never printed.
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { listBlobs, migrateBlobs, parseArgs, requireEnv } from './lib/mediaMigration.mjs'

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const env = process.env
  requireEnv(env, ['BLOB_READ_WRITE_TOKEN', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'])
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
  console.log(`${opts.apply ? 'APPLY' : 'DRY RUN'}: ${blobs.length} Blob objects under "${opts.prefix}"`)
  const summary = await migrateBlobs({
    blobs,
    client,
    commands: { HeadObjectCommand, PutObjectCommand },
    bucket: env.S3_BUCKET.trim(),
    apply: opts.apply,
    concurrency: opts.concurrency,
    log: (line) => console.log(line),
  })
  console.log(JSON.stringify(summary))
  if (!opts.apply && summary.planned) console.log('Re-run with --apply to copy.')
  if (summary.failed) process.exitCode = 1
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Migration failed')
  process.exitCode = 1
})
