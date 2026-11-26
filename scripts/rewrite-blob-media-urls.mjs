#!/usr/bin/env node
// Rewrites absolute Vercel Blob URLs stored on media records (`url` and every
// `sizes_<name>_url` column) to Payload's file route `/api/media/file/<filename>`, using
// the filename stored on the same row (`filename`, `sizes_<name>_filename`).
// Idempotent: only values still pointing at Blob are touched; a second run is a no-op.
// Dry run by default; pass --apply to write inside one transaction.
//
//   node --env-file=.env scripts/rewrite-blob-media-urls.mjs [--apply]
//
// Database: DATABASE_URL_UNPOOLED (preferred) or DATABASE_URL, otherwise the direct
// connection string from neonctl for the branch in scripts/migration.config.json. Never printed.
import fs from 'node:fs'
import pg from 'pg'
import { loadMediaRows, planURLRewrites, quoteIdent } from './lib/mediaMigration.mjs'
import { globalCLI, neonConnectionString } from './lib/migrationAccess.mjs'

function databaseURL(env) {
  const fromEnv = env.DATABASE_URL_UNPOOLED?.trim() || env.DATABASE_URL?.trim()
  if (fromEnv) return fromEnv
  const config = JSON.parse(
    fs.readFileSync(new URL('./migration.config.json', import.meta.url), 'utf8'),
  )
  return neonConnectionString({ run: globalCLI('neonctl'), ...config.neon })
}

const TABLE = 'media'

async function main() {
  const args = process.argv.slice(2)
  const unknown = args.filter((arg) => arg !== '--apply' && arg !== '--dry-run')
  if (unknown.length) throw new Error(`Unknown argument: ${unknown.join(' ')}`)
  const apply = args.includes('--apply')
  const connectionString = databaseURL(process.env)
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    const { rows, urlColumns: columns } = await loadMediaRows(client, TABLE)
    const { updates, unmapped } = planURLRewrites(rows, columns)
    console.log(
      `${apply ? 'APPLY' : 'DRY RUN'}: ${rows.length} media rows, ${columns.length} URL columns, ` +
        `${updates.length} values to rewrite, ${unmapped.length} Blob values left unchanged (outside media/ or no filename)`,
    )
    for (const item of unmapped) console.log(`unmapped: id=${item.id} ${item.column}`)
    if (!apply) {
      for (const item of updates.slice(0, 20))
        console.log(`id=${item.id} ${item.column} -> ${item.to}`)
      if (updates.length) console.log('Re-run with --apply to write.')
      return
    }
    await client.query('begin')
    let changed = 0
    for (const item of updates) {
      const result = await client.query(
        `update ${quoteIdent(TABLE)} set ${quoteIdent(item.column)} = $1 where id = $2 and ${quoteIdent(item.column)} = $3`,
        [item.to, item.id, item.from],
      )
      changed += result.rowCount ?? 0
    }
    await client.query('commit')
    console.log(JSON.stringify({ changed }))
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    await client.end()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Rewrite failed')
  process.exitCode = 1
})
