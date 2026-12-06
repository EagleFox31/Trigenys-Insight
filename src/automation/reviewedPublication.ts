import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { PayloadRequest } from 'payload'
import { EditorialError } from './errors'
import { publishDocumentInTransaction } from './revisionPublication'
import { readRevisionManifest } from './revisionManifest'
import { publicationJobsWhere, withPublicationLock } from './scheduling'
import { refreshCommittedPublication } from '@/collections/Posts/hooks/revalidatePost'

const prefix = 'studio-series-v1.'
const claim = z.object({
  v: z.literal(1), postId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  documentHash: z.string().regex(/^[a-f0-9]{64}$/),
  approvalId: z.string().uuid(), taskId: z.string().uuid(),
  productionKey: z.string().min(1).max(200).startsWith('series:insight:'),
  publishAt: z.number().int().positive(), issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
}).strict()

export function verifyStudioPermit(permit: string, key: string | undefined, now = Date.now()) {
  if (!key || key.length < 32) throw new EditorialError(503, 'series_publication_not_configured')
  const parts = permit.split('.')
  if (permit.length > 4096 || parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) ||
      !/^[a-f0-9]{64}$/.test(parts[1]))
    throw new EditorialError(403, 'invalid_studio_publication_permit')
  const expected = createHmac('sha256', key).update(prefix + parts[0]).digest()
  if (!timingSafeEqual(expected, Buffer.from(parts[1], 'hex')))
    throw new EditorialError(403, 'invalid_studio_publication_permit')
  let parsed: z.infer<typeof claim>
  try { parsed = claim.parse(JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))) }
  catch { throw new EditorialError(403, 'invalid_studio_publication_permit') }
  if (parsed.issuedAt > now + 5000 || parsed.expiresAt <= now ||
      parsed.expiresAt <= parsed.issuedAt || parsed.expiresAt - parsed.issuedAt > 120000 ||
      parsed.publishAt > now || parsed.publishAt > parsed.issuedAt)
    throw new EditorialError(409, 'studio_publication_permit_not_current')
  return parsed
}

export async function publishReviewedRevision(req: PayloadRequest, permit: string) {
  const key = process.env.INSIGHT_SERIES_PERMIT_SECRET
  const approved = verifyStudioPermit(permit, key)
  if (req.transactionID != null) throw new EditorialError(409, 'unexpected_publication_transaction')
  const result = await withPublicationLock(req, async () => {
    verifyStudioPermit(permit, key)
    const jobs = await req.payload.find({ collection: 'payload-jobs', where: publicationJobsWhere(approved.postId),
      limit: 1, depth: 0, overrideAccess: true, req })
    if (jobs.totalDocs) throw new EditorialError(409, 'native_publication_schedule_conflict')
    const tx = await req.payload.db.beginTransaction({ isolationLevel: 'serializable' })
    if (tx == null) throw new EditorialError(503, 'publication_transaction_required')
    const context = req.context
    req.transactionID = tx
    req.context = { ...context, disableRevalidate: true, disableIndexNow: true }
    let changed = false
    try {
      verifyStudioPermit(permit, key)
      const current = await readRevisionManifest(req, { postId: approved.postId, version: 'latest' })
      if (current.documentHash !== approved.documentHash) throw new EditorialError(409, 'approved_document_changed')
      if (current.status === 'draft') {
        await publishDocumentInTransaction(req, { postId: approved.postId, expectedDocumentHash: approved.documentHash })
        changed = true
      } else {
        const observed = await readRevisionManifest(req, { postId: approved.postId, version: 'published' })
        if (observed.documentHash !== approved.documentHash) throw new EditorialError(409, 'published_document_digest_mismatch')
      }
      verifyStudioPermit(permit, key)
      await req.payload.db.commitTransaction(tx)
    } catch (error) {
      await req.payload.db.rollbackTransaction(tx)
      throw error
    } finally {
      delete req.transactionID
      req.context = context
    }
    // The adapter can swallow a commit error; never report success solely
    // because commitTransaction returned. Read committed public state anew.
    const committed = await readRevisionManifest(req, { postId: approved.postId, version: 'published' })
    if (committed.documentHash !== approved.documentHash)
      throw new EditorialError(409, 'committed_publication_not_verified')
    return { ok: true, postId: approved.postId, approvalId: approved.approvalId,
      documentHash: committed.documentHash, status: 'PUBLISHED', changed, referenceIntegrity: 'unverified' }
  })
  let refreshPending = false
  try { await refreshCommittedPublication(req.payload, approved.postId) }
  catch { refreshPending = true; req.payload.logger.warn('Committed reviewed publication requires cache/index refresh') }
  return { ...result, refreshPending }
}
