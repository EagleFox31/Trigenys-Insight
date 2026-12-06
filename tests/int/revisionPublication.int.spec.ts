// @vitest-environment node
import { postgresAdapter } from '@payloadcms/db-postgres'
import { buildConfig, createLocalReq, getPayload, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readRevisionManifest } from '@/automation/revisionManifest'
import { publishDocumentInTransaction } from '@/automation/revisionPublication'

// Intentionally separate from the real application config and credentials.
// Run only on an explicitly named disposable loopback DB in CI. No plugins,
// notifications, cache revalidation, media storage or external credentials.
const dbURL = process.env.INSIGHT_REVISION_LAB_DATABASE_URL
const lab = dbURL ? new URL(dbURL) : null
if (lab && (lab.hostname !== '127.0.0.1' || lab.pathname !== '/insight_revision_lab'))
  throw new Error('Revision lab requires disposable loopback insight_revision_lab database')
let payload: Payload
const content = (text: string) => ({ root: { type: 'root', version: 1, direction: null, format: '', indent: 0,
  children: [{ type: 'paragraph', version: 1, children: [{ type: 'text', version: 1, text }] }] } })

async function seed() {
  const post = await payload.create({ collection: 'posts', draft: true, locale: 'fr',
    data: { title: 'Titre', excerpt: 'Résumé', slug: 'lab-' + crypto.randomUUID(), content: content('Texte approuvé') } as never })
  await payload.update({ collection: 'posts', id: post.id, draft: true, locale: 'en',
    data: { title: 'Title', excerpt: 'Summary', content: content('Approved text') } as never })
  return post.id
}

async function transaction(action: (req: PayloadRequest) => Promise<void>) {
  const req = await createLocalReq({}, payload)
  const id = await payload.db.beginTransaction({ isolationLevel: 'serializable' })
  if (id == null) throw new Error('Transactions required')
  req.transactionID = id
  try {
    await action(req)
    await payload.db.commitTransaction(id)
  } catch (error) {
    await payload.db.rollbackTransaction(id)
    throw error
  }
}

describe.skipIf(!lab)('revision publication qualification — Payload/PostgreSQL', () => {
  beforeAll(async () => {
    if (!dbURL) throw new Error('Missing isolated lab database')
    // Minimal schema matching localized Post fields. Actual production hooks,
    // relationship graphs and migrations remain a separate qualification.
    payload = await getPayload({ config: buildConfig({
      secret: 'isolated-revision-lab-not-a-production-secret',
      db: postgresAdapter({ pool: { connectionString: dbURL, max: 5 }, push: true,
        transactionOptions: { isolationLevel: 'serializable' } }),
      localization: { locales: ['fr', 'en'], defaultLocale: 'fr', fallback: false },
      collections: [{
        slug: 'posts',
        fields: [
          { name: 'title', type: 'text', localized: true, required: true },
          { name: 'excerpt', type: 'text', localized: true },
          { name: 'slug', type: 'text', required: true },
          { name: 'content', type: 'json', localized: true, required: true },
        ],
        versions: { drafts: true, maxPerDoc: 50 },
      }],
    }) })
  }, 60000)
  afterAll(async () => { if (payload) await payload.destroy() })

  it('publishes the matching bilingual document inside a transaction', async () => {
    const postId = await seed()
    const req = await createLocalReq({}, payload)
    const expected = await readRevisionManifest(req, { postId, version: 'latest' })
    await transaction(async tx => {
      expect(await publishDocumentInTransaction(tx, { postId, expectedDocumentHash: expected.documentHash }))
        .toMatchObject({ status: 'candidate_verified' })
    })
    expect((await readRevisionManifest(req, { postId, version: 'published' })).documentHash).toBe(expected.documentHash)
  })

  it('refuses an edit after approval and rolls back a successful candidate if the outer transaction fails', async () => {
    const postId = await seed()
    const req = await createLocalReq({}, payload)
    const first = await readRevisionManifest(req, { postId, version: 'latest' })
    await payload.update({ collection: 'posts', id: postId, locale: 'en', draft: true, data: { title: 'Edited title' } })
    await expect(transaction(tx => publishDocumentInTransaction(tx, { postId, expectedDocumentHash: first.documentHash }).then(() => {})))
      .rejects.toMatchObject({ code: 'approved_document_changed' })
    const current = await readRevisionManifest(req, { postId, version: 'latest' })
    await expect(transaction(async tx => {
      await publishDocumentInTransaction(tx, { postId, expectedDocumentHash: current.documentHash })
      throw new Error('forced rollback')
    })).rejects.toThrow('forced rollback')
    expect((await readRevisionManifest(req, { postId, version: 'latest' })).status).toBe('draft')
    await expect(readRevisionManifest(req, { postId, version: 'published' })).rejects.toThrow()
  })

  it('does not silently publish an edited English draft between the check and write', async () => {
    const postId = await seed()
    const req = await createLocalReq({}, payload)
    const expected = await readRevisionManifest(req, { postId, version: 'latest' })
    const originalUpdate = payload.update.bind(payload)
    let injected = false
    const update = vi.spyOn(payload, 'update')
    update.mockImplementation((async (args: Parameters<typeof payload.update>[0]) => {
      if (!injected) {
        injected = true
        await originalUpdate({ collection: 'posts', id: postId, locale: 'en', draft: true, data: { title: 'Concurrent edit' } })
      }
      return originalUpdate(args)
    }) as typeof payload.update)
    let rejected = false
    try {
      await transaction(tx => publishDocumentInTransaction(tx, { postId, expectedDocumentHash: expected.documentHash }).then(() => {}))
    } catch { rejected = true }
    finally { update.mockRestore() }
    expect(injected).toBe(true)
    // Reject or publish only the approved snapshot. Never accept the changed
    // document as the approved revision. The outcome is characterized by CI.
    if (rejected) {
      expect((await readRevisionManifest(req, { postId, version: 'latest' })).status).toBe('draft')
      await expect(readRevisionManifest(req, { postId, version: 'published' })).rejects.toThrow()
    } else {
      expect((await readRevisionManifest(req, { postId, version: 'published' })).documentHash).toBe(expected.documentHash)
    }
  }, 30000)
})
