import type { PayloadRequest } from 'payload'
import { captureNativeRevision, revisionDocumentAlgorithm, verifyPinnedDocuments } from './revisionManifest'
import { EditorialError } from './errors'

type PinInput = { postId: number; versionId: number; expectedDocumentHash: string }
type PinRow = {
  post_id: number
  native_version_id: string
  algorithm: string
  document_hash: string
  documents: unknown
  created_at: Date | string
}

function receipt(row: PinRow, input: PinInput) {
  if (row.post_id !== input.postId || row.native_version_id !== String(input.versionId) ||
      row.algorithm !== revisionDocumentAlgorithm || row.document_hash !== input.expectedDocumentHash)
    throw new EditorialError(409, 'invalid_pinned_revision_identity')
  const evidence = verifyPinnedDocuments(input.postId, row.documents, input.expectedDocumentHash)
  return {
    postId: input.postId, versionId: input.versionId, algorithm: row.algorithm,
    ...evidence, createdAt: new Date(row.created_at).toISOString(),
    documentRetained: true as const, referenceIntegrity: 'unverified' as const,
    publicationAuthorization: false as const,
  }
}

function validate(input: PinInput) {
  if (!Number.isSafeInteger(input.postId) || input.postId < 1 ||
      !Number.isSafeInteger(input.versionId) || input.versionId < 1 ||
      !/^[a-f0-9]{64}$/.test(input.expectedDocumentHash))
    throw new EditorialError(400, 'invalid_revision_reference')
}

async function lookup(req: PayloadRequest, input: PinInput): Promise<PinRow | undefined> {
  const result = await req.payload.db.pool.query(
    'SELECT post_id, native_version_id, algorithm, document_hash, documents, created_at FROM insight_revision_pins WHERE post_id = $1 AND native_version_id = $2 AND algorithm = $3 AND document_hash = $4',
    [input.postId, String(input.versionId), revisionDocumentAlgorithm, input.expectedDocumentHash],
  )
  return result.rows[0] as PinRow | undefined
}

// Internal only: no route, scope grant, automatic pin or publishing behavior.
// Capture from the native version, verify the expected document hash, then
// persist exactly those bytes as JSONB. Duplicate requests read the immutable
// record rather than replacing it, including after native version pruning.
export async function pinNativeRevision(req: PayloadRequest, input: PinInput) {
  validate(input)
  const existing = await lookup(req, input)
  if (existing) return receipt(existing, input)
  const capture = await captureNativeRevision(req, input)
  verifyPinnedDocuments(input.postId, capture.documents, input.expectedDocumentHash)
  await req.payload.db.pool.query(
    'INSERT INTO insight_revision_pins (post_id, native_version_id, algorithm, document_hash, documents) VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT (post_id, native_version_id, algorithm, document_hash) DO NOTHING',
    [input.postId, String(input.versionId), capture.algorithm, capture.documentHash, JSON.stringify(capture.documents)],
  )
  // Separate statement so a concurrent insert can become visible in READ
  // COMMITTED. No UPDATE path, and never trust a returned hash alone.
  const stored = await lookup(req, input)
  if (!stored) throw new EditorialError(503, 'revision_pin_unavailable')
  return receipt(stored, input)
}

export async function readRevisionPin(req: PayloadRequest, input: PinInput) {
  validate(input)
  const row = await lookup(req, input)
  if (!row) throw new EditorialError(404, 'revision_pin_not_found')
  return receipt(row, input)
}
