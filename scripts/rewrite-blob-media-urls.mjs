#!/usr/bin/env node
// Rewrites absolute Vercel Blob URLs stored on media records (`url` and every
// `sizes_<name>_url` column) to Payload's file route `/api/media/file/<filename>`.
// Idempotent: only values still pointing at Blob are touched; a second run is a no-op.
// Dry run by default; pass --apply to write inside one transaction.
//
//   node --env-file=.env scripts/rewrite-blob-media-urls.mjs [--apply]
//
// Env: DATABASE_URL_UNPOOLED (preferred) or DATABASE_URL. Never printed.
import pg from 'pg'
import { isMediaURLColumn, planURLRewrites, quoteIdent } from './lib/mediaMigration.mjs'

const TABLE = 'media'

async function main() {
  const args = process.argv.slice(2)
  const unknown = args.filter((arg) => arg !== '--apply' && arg !== '--dry-run')
  if (unknown.length) throw new Error(`Unknown argument: ${unknown.join(' ')}`)
  const apply = args.includes('--apply')
  const connectionString = process.env.DATABASE_URL_UNPOOLED?.trim() || process.env.DATABASE_URL?.trim()
  if (!connectionString) throw new Error('Missing environment variable: DATABASE_URL_UNPOOLED or DATABASE_URL')
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    const { rows: columnRows } = await client.query(
      `select column_name from information_schema.columns
        where table_schema = current_schema() and table_name = $1`,
      [TABLE],
    )
    const columns = columnRows.map((row) => row.column_name).filter(isMediaURLColumn)
    if (!columns.length) throw new Error(`No URL columns found on table ${TABLE}`)
    const select = `select id, ${columns.map(quoteIdent).join(', ')} from ${quoteIdent(TABLE)}`
    const { rows } = await client.query(select)
    const { updates, unmapped } = planURLRewrites(rows, columns)
    console.log(
      `${apply ? 'APPLY' : 'DRY RUN'}: ${rows.length} media rows, ${columns.length} URL columns, ` +
        `${updates.length} values to rewrite, ${unmapped.length} Blob values outside media/ left unchanged`,
    )
    for (const item of unmapped) console.log(`unmapped: id=${item.id} ${item.column}`)
    if (!apply) {
      for (const item of updates.slice(0, 20)) console.log(`id=${item.id} ${item.column} -> ${item.to}`)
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
