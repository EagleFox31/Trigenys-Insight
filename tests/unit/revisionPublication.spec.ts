// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { PayloadRequest } from 'payload'
import { publishDocumentInTransaction } from '@/automation/revisionPublication'

describe('revision publication entry guard', () => {
  it('requires an active transaction and a valid candidate before any CMS read or write', async () => {
    const findByID = vi.fn()
    const update = vi.fn()
    const req = { payload: { findByID, update } } as unknown as PayloadRequest
    await expect(publishDocumentInTransaction(req, { postId: 1, expectedDocumentHash: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'publication_transaction_required' })
    req.transactionID = 'test'
    await expect(publishDocumentInTransaction(req, { postId: 1, expectedDocumentHash: 'bad' }))
      .rejects.toMatchObject({ code: 'invalid_publication_candidate' })
    expect(findByID).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })
})
