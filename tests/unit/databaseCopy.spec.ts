// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { assertDifferentDatabases, compareCopies } from '../../scripts/verify-database-copy.mjs'

const copy = () => ({
  tables: { posts: { rows: '132', digest: 'same' } },
  sequences: { posts_id_seq: { last_value: '133', is_called: true } },
  schema: { columns: [], constraints: [], indexes: [] },
})

describe('database copy gate', () => {
  it('refuses a comparison with itself regardless of role or password', () => {
    expect(() => assertDifferentDatabases('postgresql://one:secret@db/insight', 'postgres://two:other@db:5432/insight')).toThrow(/different/)
    expect(() => assertDifferentDatabases('postgresql://one@db/source', 'postgresql://one@db/target')).not.toThrow()
  })
  it('accepts identical data and sequences', () => {
    expect(compareCopies(copy(), copy())).toEqual([])
  })
  it('detects changed content even if table row counts are unchanged', () => {
    const changed = copy()
    changed.tables.posts.digest = 'different'
    expect(compareCopies(copy(), changed)).toEqual([{ kind: 'tables', name: 'posts' }])
  })
  it('detects a missing table or a lagging ID sequence', () => {
    const changed = copy()
    changed.sequences.posts_id_seq.last_value = '132'
    expect(compareCopies(copy(), changed)).toContainEqual({ kind: 'sequences', name: 'posts_id_seq' })
    expect(compareCopies(copy(), { ...copy(), tables: {} })).toContainEqual({ kind: 'tables', name: 'posts' })
  })
  it('detects missing constraints or indexes through the schema fingerprint', () => {
    const changed = copy()
    changed.schema = { columns: ['different'] as never[], constraints: [], indexes: [] }
    expect(compareCopies(copy(), changed)).toContainEqual({ kind: 'schema' })
  })
})
