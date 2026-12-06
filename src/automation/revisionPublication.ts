import type { PayloadRequest } from 'payload'
import { readRevisionManifest } from './revisionManifest'
import { EditorialError } from './errors'

export type PublicationCandidate = { postId: number; expectedDocumentHash: string }

// Internal document-level primitive. It has NO authority to publish on its
// own. The caller must supply a qualified transaction and authorization
// before invoking it. Currently only the isolated qualification lab uses it.
// All reads and the write share a single Payload request/transaction.
// A successful postcondition is not evidence that mutable dependencies
// (media bytes, sources, etc.) match. No external effects are performed here.
export async function publishDocumentInTransaction(req: PayloadRequest, input: PublicationCandidate) {
  if (req.transactionID == null)
    throw new EditorialError(409, 'publication_transaction_required')
  if (!Number.isSafeInteger(input.postId) || input.postId < 1 ||
      !/^[a-f0-9]{64}$/.test(input.expectedDocumentHash))
    throw new EditorialError(400, 'invalid_publication_candidate')

  const latest = await readRevisionManifest(req, { postId: input.postId, version: 'latest' })
  if (latest.documentHash !== input.expectedDocumentHash || latest.status !== 'draft')
    throw new EditorialError(409, 'approved_document_changed')

  // Reuse Payload's normal publishing operation, not a direct SQL overwrite.
  // This is a candidate: the real adapter's bilingual behavior must pass
  // the integration gate. A different public document requires full rollback.
  await req.payload.update({
    collection: 'posts', id: input.postId, locale: 'fr', fallbackLocale: false,
    draft: false, depth: 0, overrideAccess: true, req,
    data: { _status: 'published' },
  })
  const published = await readRevisionManifest(req, { postId: input.postId, version: 'published' })
  if (published.documentHash !== input.expectedDocumentHash)
    throw new EditorialError(409, 'published_document_digest_mismatch')

  return { postId: input.postId, documentHash: published.documentHash, status: 'candidate_verified' as const }
}
