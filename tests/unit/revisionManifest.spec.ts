// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { PayloadRequest } from 'payload'
import type { Post } from '@/payload-types'
import { inspectNativeRevision, readRevisionManifest } from '@/automation/revisionManifest'
import { pinNativeRevision, readRevisionPin } from '@/automation/revisionPins'
import { operationScopes } from '@/automation/oauth/core'
import { operationSchema } from '../../packages/insight-automation/src/schema'

const doc = (locale: 'fr' | 'en', overrides: Record<string, unknown> = {}) => ({
  id: 42, title: locale === 'fr' ? 'Titre' : 'Title', slug: 'article-test', excerpt: 'Excerpt',
  content: { root: { children: [{ type: 'text', text: locale === 'fr' ? 'Texte' : 'Text' }] } },
  updatedAt: '2026-12-01T10:00:00Z', _status: 'draft', heroImage: 10, sources: [2, 3], authors: [1],
  ...overrides,
}) as unknown as Post
const setup = (read: (locale: 'fr' | 'en') => Post) => {
  const findByID = vi.fn(async (args: { locale: 'fr' | 'en' }) => read(args.locale))
  return { findByID, req: { payload: { findByID } } as unknown as PayloadRequest }
}
const input = { postId: 42, version: 'latest' as const }

describe('bilingual revision observation', () => {
  it('is read-only and stable across key ordering, no locale fallback, and no publication authorization', async () => {
    const { req, findByID } = setup(locale => doc(locale))
    const result = await readRevisionManifest(req, input)
    expect(result).toMatchObject({ algorithm: 'insight-post-document-v1-sha256', referenceIntegrity: 'unverified', publicationAuthorization: false, status: 'draft' })
    expect(result.documentHash).toMatch(/^[a-f0-9]{64}$/)
    expect(result.localeHashes.fr).not.toBe(result.localeHashes.en)
    expect(findByID.mock.calls.map(([args]) => args.locale)).toEqual(['fr', 'en', 'fr', 'en'])
    expect(findByID).toHaveBeenCalledWith(expect.objectContaining({ fallbackLocale: false, depth: 0, draft: true }))
    const reordered = setup(locale => {
      const row = doc(locale)
      return Object.fromEntries(Object.entries(row).reverse()) as unknown as Post
    })
    expect(await readRevisionManifest(reordered.req, input)).toEqual(result)
    expect(operationScopes({ operation: 'get-revision-manifest' })).toEqual(['editorial:read'])
    expect(operationSchema.parse({ operation: 'get-revision-manifest', postId: 42 })).toMatchObject(input)
  })
  it('changes the digest for an English edit or referenced media identity change', async () => {
    const first = await readRevisionManifest(setup(locale => doc(locale)).req, input)
    const changed = await readRevisionManifest(setup(locale => doc(locale, locale === 'en' ? { title: 'Edited' } : {})).req, input)
    const media = await readRevisionManifest(setup(locale => doc(locale, { heroImage: 11 })).req, input)
    expect(changed.localeHashes.fr).toBe(first.localeHashes.fr)
    expect(changed.documentHash).not.toBe(first.documentHash)
    expect(media.documentHash).not.toBe(first.documentHash)
  })
  it('rejects missing translations, inconsistent shared timestamp and changes during the read', async () => {
    await expect(readRevisionManifest(setup(locale => doc(locale, locale === 'en' ? { title: '' } : {})).req, input)).rejects.toMatchObject({ code: 'incomplete_bilingual_revision' })
    await expect(readRevisionManifest(setup(locale => doc(locale, locale === 'en' ? { updatedAt: '2026-12-02T10:00:00Z' } : {})).req, input)).rejects.toMatchObject({ code: 'revision_changed_during_observation' })
    let n = 0
    await expect(readRevisionManifest(setup(locale => doc(locale, ++n > 2 ? { title: 'Edited' } : {})).req, input)).rejects.toMatchObject({ code: 'revision_changed_during_observation' })
  })
  it('compares document fingerprints independently of publication status, refusing nonpublic reads', async () => {
    const latest = await readRevisionManifest(setup(locale => doc(locale)).req, input)
    await expect(readRevisionManifest(setup(locale => doc(locale)).req, { ...input, version: 'published' })).rejects.toMatchObject({ code: 'published_post_not_found' })
    const published = setup(locale => doc(locale, { _status: 'published', updatedAt: '2026-12-02T10:00:00Z', publishedAt: '2026-12-02T10:00:00Z' }))
    const result = await readRevisionManifest(published.req, { ...input, version: 'published' })
    expect(result.documentHash).toBe(latest.documentHash)
    expect(result.status).toBe('published')
    expect(published.findByID).toHaveBeenCalledWith(expect.objectContaining({ draft: false }))
  })
})

describe('native version candidate', () => {
  const native = (overrides: Record<string, unknown> = {}) => {
    const findVersionByID = vi.fn(async ({ locale }: { locale: 'fr' | 'en' }) => ({
      id: 77, parent: 42, version: doc(locale), autosave: false,
      updatedAt: '2026-12-01T10:00:00Z', ...overrides,
    }))
    return { findVersionByID, req: { payload: { findVersionByID } } as unknown as PayloadRequest }
  }
  it('matches the native version against the bilingual manifest without publishing', async () => {
    const expected = await readRevisionManifest(setup(locale => doc(locale)).req, input)
    const { req, findVersionByID } = native()
    const result = await inspectNativeRevision(req, { postId: 42, versionId: 77, expectedDocumentHash: expected.documentHash })
    expect(result).toMatchObject({ versionId: 77, documentHash: expected.documentHash, retentionGuaranteed: false, publicationAuthorization: false })
    expect(findVersionByID).toHaveBeenCalledWith(expect.objectContaining({ id: '77', locale: 'en', fallbackLocale: false, depth: 0 }))
  })
  it('rejects cross-post versions, autosaves and digest mismatch', async () => {
    const expected = await readRevisionManifest(setup(locale => doc(locale)).req, input)
    const args = { postId: 42, versionId: 77, expectedDocumentHash: expected.documentHash }
    await expect(inspectNativeRevision(native({ parent: 43 }).req, args)).rejects.toMatchObject({ code: 'invalid_native_revision' })
    await expect(inspectNativeRevision(native({ autosave: true }).req, args)).rejects.toMatchObject({ code: 'invalid_native_revision' })
    await expect(inspectNativeRevision(native().req, { ...args, expectedDocumentHash: '0'.repeat(64) })).rejects.toMatchObject({ code: 'native_revision_digest_mismatch' })
  })
})

describe('durable revision document pin', () => {
  function pinFixture() {
    const findVersionByID = vi.fn(async ({ locale }: { locale: 'fr' | 'en' }) => ({
      id: 77, parent: 42, version: doc(locale), autosave: false,
      updatedAt: '2026-12-01T10:00:00Z',
    }))
    let saved: Record<string, unknown> | undefined
    const query = vi.fn(async (sql: string, values: unknown[]) => {
      if (sql.startsWith('INSERT')) {
        saved ??= {
          post_id: values[0], native_version_id: values[1], algorithm: values[2],
          document_hash: values[3], documents: JSON.parse(String(values[4])),
          created_at: '2026-12-06T15:00:00Z',
        }
        return { rows: [] }
      }
      return { rows: saved ? [saved] : [] }
    })
    return {
      req: { payload: { findVersionByID, db: { pool: { query } } } } as unknown as PayloadRequest,
      findVersionByID, query,
      corrupt: () => { if (saved) saved.documents = { fr: { id: 42 }, en: { id: 42 } } },
    }
  }
  it('retains the document after native history disappears and replays without another write', async () => {
    const expected = await readRevisionManifest(setup(locale => doc(locale)).req, input)
    const fixture = pinFixture()
    const args = { postId: 42, versionId: 77, expectedDocumentHash: expected.documentHash }
    const first = await pinNativeRevision(fixture.req, args)
    expect(first).toMatchObject({ documentRetained: true, documentHash: expected.documentHash, publicationAuthorization: false })
    expect(fixture.findVersionByID).toHaveBeenCalledTimes(4)
    fixture.findVersionByID.mockRejectedValue(new Error('Native version pruned'))
    expect(await pinNativeRevision(fixture.req, args)).toEqual(first)
    expect(await readRevisionPin(fixture.req, args)).toEqual(first)
    expect(fixture.findVersionByID).toHaveBeenCalledTimes(4)
    expect(fixture.query.mock.calls.filter(([sql]) => sql.startsWith('INSERT'))).toHaveLength(1)
  })
  it('does not pin a wrong digest and detects corruption on read', async () => {
    const expected = await readRevisionManifest(setup(locale => doc(locale)).req, input)
    const fixture = pinFixture()
    const args = { postId: 42, versionId: 77, expectedDocumentHash: expected.documentHash }
    await expect(pinNativeRevision(fixture.req, { ...args, expectedDocumentHash: '0'.repeat(64) })).rejects.toMatchObject({ code: 'native_revision_digest_mismatch' })
    expect(fixture.query.mock.calls.filter(([sql]) => sql.startsWith('INSERT'))).toHaveLength(0)
    await pinNativeRevision(fixture.req, args)
    fixture.corrupt()
    await expect(readRevisionPin(fixture.req, args)).rejects.toMatchObject({ code: 'pinned_document_digest_mismatch' })
  })
})
