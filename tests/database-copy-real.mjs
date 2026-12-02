// Disposable PostgreSQL fixtures only; never run against an application database.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { Client } from 'pg'

const container = process.env.POSTGRES_TEST_CONTAINER
assert.equal(process.env.CI, 'true')
assert.match(container || '', /^[a-f0-9]{12,64}$/)
const source = 'insight_copy_fixture_source'
const target = 'insight_copy_fixture_target'
const base = 'postgresql://postgres:local-ci-only@127.0.0.1:5432/'
const admin = new Client({ connectionString: base + 'postgres' })
await admin.connect()
await admin.query(`CREATE DATABASE ${source}`)
await admin.query(`CREATE DATABASE ${target}`)
await admin.end()
const original = new Client({ connectionString: base + source })
const restored = new Client({ connectionString: base + target })
await original.connect()
await restored.connect()
try {
  await original.query(`
    CREATE TABLE posts(id serial PRIMARY KEY, title_fr text, title_en text, draft jsonb);
    CREATE TABLE exports(id text PRIMARY KEY, post_id integer REFERENCES posts(id), remote_id text);
    INSERT INTO posts(title_fr,title_en,draft) VALUES ('Données d’essai','Fixture data','{"private":"fixture only"}');
    INSERT INTO exports VALUES ('stable-key',1,'fixture-remote-id');
    SELECT setval('posts_id_seq',133,true);`)
  const dump = execFileSync('docker', ['exec', container, 'pg_dump', '-U', 'postgres', '-d', source, '-Fc', '--no-owner', '--no-acl'])
  execFileSync('docker', ['exec', '-i', container, 'pg_restore', '-U', 'postgres', '-d', target, '--no-owner', '--no-acl', '--single-transaction', '--exit-on-error'], { input: dump })
  const verify = () => spawnSync(process.execPath, ['scripts/verify-database-copy.mjs'], {
    encoding: 'utf8', env: { ...process.env, SOURCE_DATABASE_URL: base + source, TARGET_DATABASE_URL: base + target },
  })
  let result = verify()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).ok, true)
  await restored.query("UPDATE posts SET title_en='Changed content' WHERE id=1")
  result = verify()
  assert.equal(result.status, 1)
  assert.deepEqual(JSON.parse(result.stdout).differences, [{ kind: 'tables', name: 'posts' }])
  await restored.query("UPDATE posts SET title_en='Fixture data' WHERE id=1")
  await restored.query("SELECT setval('posts_id_seq',132,true)")
  assert.deepEqual(JSON.parse(verify().stdout).differences, [{ kind: 'sequences', name: 'posts_id_seq' }])
  await restored.query("SELECT setval('posts_id_seq',133,true)")
  await restored.query('ALTER TABLE exports DROP CONSTRAINT exports_post_id_fkey')
  assert.deepEqual(JSON.parse(verify().stdout).differences, [{ kind: 'schema' }])
  console.log('Real PostgreSQL dump/restore passed; changed content, sequence drift and missing FK were rejected.')
} finally {
  await original.end()
  await restored.end()
}
