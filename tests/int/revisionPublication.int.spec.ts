// @vitest-environment node
import { createHmac, randomUUID } from 'node:crypto'
import { reserveSocialIntent } from '@/integrations/buffer/intentLedger'
import { intentLedgerDDL, intentLedgerRollbackDDL } from '@/migrations/20261208_090000_social_intents'
import { postgresAdapter } from '@payloadcms/db-postgres'
import { buildConfig, createLocalReq, getPayload, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readRevisionManifest } from '@/automation/revisionManifest'
import { publishDocumentInTransaction } from '@/automation/revisionPublication'
import { publishReviewedRevision } from '@/automation/reviewedPublication'
import { refreshCommittedPublication } from '@/collections/Posts/hooks/revalidatePost'

vi.mock('@/collections/Posts/hooks/revalidatePost', () => ({ refreshCommittedPublication: vi.fn(async () => {}) }))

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
        versions: { drafts: { schedulePublish: true }, maxPerDoc: 50 },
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
  it('executes a signed Studio handoff and reconciles replay on committed public state', async () => {
    const postId = await seed()
    const req = await createLocalReq({}, payload)
    const expected = await readRevisionManifest(req, { postId, version: 'latest' })
    const key = 'fixture-series-permit-lab-fixture-key-123456'
    const now = Date.now()
    const grant = { v: 1, postId, documentHash: expected.documentHash,
      approvalId: '11111111-1111-4111-8111-111111111111',
      taskId: '22222222-2222-4222-8222-222222222222',
      productionKey: 'series:insight:lab:1:intro', publishAt: now - 1000, issuedAt: now, expiresAt: now + 120000 }
    const sign = (claim: object) => {
      const encoded = Buffer.from(JSON.stringify(claim)).toString('base64url')
      return encoded + '.' + createHmac('sha256', key).update('studio-series-v1.' + encoded).digest('hex')
    }
    vi.stubEnv('INSIGHT_SERIES_PERMIT_SECRET', key)
    try {
      await expect(publishReviewedRevision(req, sign({ ...grant, documentHash: '0'.repeat(64) })))
        .rejects.toMatchObject({ code: 'approved_document_changed' })
      expect(refreshCommittedPublication).not.toHaveBeenCalled()
      expect((await readRevisionManifest(req, { postId, version: 'latest' })).status).toBe('draft')
      const first = await publishReviewedRevision(req, sign(grant))
      expect(first).toMatchObject({ status: 'PUBLISHED', changed: true, documentHash: expected.documentHash, refreshPending: false })
      expect((await readRevisionManifest(req, { postId, version: 'published' })).documentHash).toBe(expected.documentHash)
      expect(await publishReviewedRevision(req, sign(grant))).toMatchObject({ status: 'PUBLISHED', changed: false })
      expect(refreshCommittedPublication).toHaveBeenCalledTimes(2)
    } finally { vi.unstubAllEnvs() }
  })

  describe('durable social intent reservations (no provider calls)', () => {
    beforeAll(async () => { await payload.db.pool.query(intentLedgerDDL) })
    const approved = (postId: number) => ({
      postId, locale: 'fr' as const, channelId: 'fixture-channel',
      occurrenceKey: 'campaign:lab:initial',
      taskId: randomUUID(), approvalId: randomUUID(), payloadSha256: 'a'.repeat(64),
    })
    it('concurrent identical reservations produce exactly one durable receipt', async () => {
      const postId = await seed()
      const input = approved(postId)
      const receipts = await Promise.all(Array.from({ length: 12 }, async () =>
        reserveSocialIntent(await createLocalReq({}, payload), input)))
      expect(new Set(receipts.map(r => r.claimId)).size).toBe(1)
      expect(receipts.every(r => r.state === 'reserved' && !r.publicationAuthorized && !r.providerCallAuthorized)).toBe(true)
      const count = await payload.db.pool.query('SELECT count(*)::int AS n FROM insight_social_intents WHERE post_id=$1', [postId])
      expect(count.rows[0].n).toBe(1)
      expect(await reserveSocialIntent(await createLocalReq({}, payload), input)).toEqual(receipts[0])
    })
    it('conflicting concurrent payloads cannot replace the winning claim', async () => {
      const postId = await seed()
      const input = approved(postId)
      const req = await createLocalReq({}, payload)
      const outcomes = await Promise.allSettled([
        reserveSocialIntent(req, input),
        reserveSocialIntent(req, { ...input, payloadSha256: 'b'.repeat(64) }),
      ])
      expect(outcomes.filter(x => x.status === 'fulfilled')).toHaveLength(1)
      expect(outcomes.filter(x => x.status === 'rejected')).toHaveLength(1)
      const winner = outcomes.find(x => x.status === 'fulfilled')
      const loser = outcomes.find(x => x.status === 'rejected')
      expect(loser).toMatchObject({ reason: { code: 'social_intent_conflict' } })
      if (winner?.status !== 'fulfilled') throw Error('missing winner')
      await expect(reserveSocialIntent(req, { ...input, payloadSha256: winner.value.payloadSha256, approvalId: randomUUID() }))
        .rejects.toMatchObject({ code: 'social_intent_conflict' })
      await expect(reserveSocialIntent(req, { ...input, payloadSha256: winner.value.payloadSha256, taskId: randomUUID() }))
        .rejects.toMatchObject({ code: 'social_intent_conflict' })
      expect(await reserveSocialIntent(req, { ...input, payloadSha256: winner.value.payloadSha256 })).toEqual(winner.value)
    })
    it('separates reviewed occurrences, locales and exact channel identities', async () => {
      const input = approved(await seed())
      const req = await createLocalReq({}, payload)
      const receipts = await Promise.all([input, { ...input, locale: 'en' },
        { ...input, channelId: 'other-channel' }, { ...input, occurrenceKey: 'campaign:lab:followup' }]
        .map(row => reserveSocialIntent(req, row)))
      expect(new Set(receipts.map(r => r.claimId)).size).toBe(4)
      await expect(reserveSocialIntent(req, { ...input, occurrenceKey: '' })).rejects.toMatchObject({ code: 'invalid_social_intent' })
      await expect(reserveSocialIntent(req, { ...input, extra: true })).rejects.toMatchObject({ code: 'invalid_social_intent' })
      await expect(reserveSocialIntent({ ...req, transactionID: 'fixture-transaction' } as PayloadRequest, input))
        .rejects.toMatchObject({ code: 'unexpected_social_intent_transaction' })
    })
    it('retains the claim and refuses destructive rollback after source removal', async () => {
      const postId = await seed()
      const req = await createLocalReq({}, payload)
      const input = approved(postId)
      const first = await reserveSocialIntent(req, input)
      await payload.delete({ collection: 'posts', id: postId })
      expect(await reserveSocialIntent(req, input)).toEqual(first)
      const client = await payload.db.pool.connect()
      try {
        await client.query('BEGIN')
        await expect(client.query(intentLedgerRollbackDDL)).rejects.toThrow('Refusing to erase retained social publication intent claims')
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
      expect(await reserveSocialIntent(req, input)).toEqual(first)
    })
  })

})
