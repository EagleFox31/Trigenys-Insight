#!/usr/bin/env node
// Read-only verification. Connection strings come from the environment, never
// command arguments or reports. Run against a quiesced source and restored copy.
import { Client } from 'pg'
import { pathToFileURL } from 'node:url'

const ident = value => `"${String(value).replaceAll('"', '""')}"`

export function assertDifferentDatabases(source, target) {
  const identity = value => {
    let url
    try { url = new URL(value) } catch { throw new Error('Invalid database URL') }
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.pathname === '/')
      throw new Error('Invalid database URL')
    return `${url.hostname}:${url.port || '5432'}${url.pathname}`
  }
  if (identity(source) === identity(target)) throw new Error('Source and target must be different databases')
}

export async function inspectCopy(client) {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  try {
    await client.query("SET LOCAL statement_timeout = '60s'")
    await client.query("SET LOCAL TIME ZONE 'UTC'")
    await client.query("SET LOCAL DateStyle = 'ISO, YMD'")
    await client.query('SET LOCAL search_path = pg_catalog, public')
    const { rows: tables } = await client.query(`
      SELECT c.relname AS name FROM pg_class c
      JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p') ORDER BY c.relname`)
    const result = { tables: {}, sequences: {}, schema: [] }
    for (const { name } of tables) {
      const table = `${ident('public')}.${ident(name)}`
      // Only fingerprints leave PostgreSQL, never article bodies, tokens or users.
      // Sort row hashes so heap/insertion order does not affect the comparison.
      const { rows: [digest] } = await client.query(`
        SELECT count(*)::text AS rows,
          encode(sha256(convert_to(coalesce(string_agg(row_hash, '' ORDER BY row_hash), ''), 'UTF8')), 'hex') AS digest
        FROM (SELECT encode(sha256(convert_to(row_to_json(t)::text, 'UTF8')), 'hex') AS row_hash FROM ${table} t) hashed`)
      result.tables[name] = digest
    }
    const { rows: sequences } = await client.query(`
      SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind='S' ORDER BY c.relname`)
    for (const { name } of sequences) {
      const { rows: [sequence] } = await client.query(`SELECT last_value::text, is_called FROM ${ident('public')}.${ident(name)}`)
      result.sequences[name] = sequence
    }
    const { rows: columns } = await client.query(`
      SELECT table_name, column_name, ordinal_position, data_type, udt_name,
             is_nullable, column_default, is_identity, identity_generation
      FROM information_schema.columns WHERE table_schema='public'
      ORDER BY table_name, ordinal_position`)
    const { rows: constraints } = await client.query(`
      SELECT t.relname AS table_name, c.conname AS name, c.contype AS type,
             pg_get_constraintdef(c.oid) AS definition
      FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid
      JOIN pg_namespace n ON n.oid=t.relnamespace
      WHERE n.nspname='public' ORDER BY t.relname,c.conname`)
    const { rows: indexes } = await client.query(`
      SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public'
      ORDER BY tablename,indexname`)
    result.schema = { columns, constraints, indexes }
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  }
}

export function compareCopies(source, target) {
  const differences = []
  for (const kind of ['tables', 'sequences']) {
    for (const name of new Set([...Object.keys(source[kind]), ...Object.keys(target[kind])])) {
      if (JSON.stringify(source[kind][name]) !== JSON.stringify(target[kind][name]))
        differences.push({ kind, name })
    }
  }
  if (JSON.stringify(source.schema) !== JSON.stringify(target.schema)) differences.push({ kind: 'schema' })
  return differences
}

async function main() {
  const source = process.env.SOURCE_DATABASE_URL
  const target = process.env.TARGET_DATABASE_URL
  if (!source || !target) throw new Error('Both database environment variables are required')
  assertDifferentDatabases(source, target)
  const clients = [source, target].map(connectionString => new Client({
    connectionString, application_name: 'insight-copy-verification', connectionTimeoutMillis: 15000,
  }))
  for (const client of clients) client.on('error', () => {})
  try {
    await Promise.all(clients.map(c => c.connect()))
    const [original, restored] = await Promise.all(clients.map(inspectCopy))
    const differences = compareCopies(original, restored)
    console.log(JSON.stringify({
      ok: differences.length === 0,
      tables: Object.keys(original.tables).length,
      sequences: Object.keys(original.sequences).length,
      differences,
    }))
    if (differences.length) process.exitCode = 1
  } finally {
    await Promise.all(clients.map(c => c.end().catch(() => {})))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    // Database errors may contain SQL or connection details. Report only a
    // bounded machine code, never error.message, stack, query or credentials.
    const code = /^[A-Z0-9_]{1,32}$/.test(error.code || '') ? error.code : 'VERIFICATION_FAILED'
    console.error(`Database copy verification failed (${code}); no connection details logged`)
    process.exitCode = 1
  })
}
