import { createHash } from 'node:crypto'
import type { PayloadRequest } from 'payload'
import type { Post } from '@/payload-types'
import type { RevisionManifestResult } from '../../packages/insight-automation/src/schema'
import { inspectContent } from './contentInspection'
import { EditorialError } from './errors'

export const revisionDocumentAlgorithm = 'insight-post-document-v1-sha256' as const
const algorithm = revisionDocumentAlgorithm
const locales = ['fr', 'en'] as const
type Locale = (typeof locales)[number]

// Canonical JSON over JSON-compatible Payload data. Arrays retain order.
// Missing optional fields are normalized to null at the projection boundary.
// This covers the stored article document, not the contents of referenced
// media, research sources, author/category records or rendered HTML.
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  return '{' + Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}'
}
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')

function project(post: Post) {
  return {
    id: post.id,
    title: post.title,
    excerpt: post.excerpt ?? null,
    slug: post.slug,
    content: post.content,
    heroImage: post.heroImage ?? null,
    keyTakeaways: post.keyTakeaways ?? null,
    faq: post.faq ?? null,
    relatedPosts: post.relatedPosts ?? null,
    categories: post.categories ?? null,
    meta: post.meta ?? null,
    kind: post.kind ?? null,
    readingTime: post.readingTime ?? null,
    featured: post.featured ?? null,
    editorsPick: post.editorsPick ?? null,
    sources: post.sources ?? null,
    authors: post.authors ?? null,
  }
}

function evidence(post: Post, postId: number, version: 'latest' | 'published', locale: Locale) {
  if (post.id !== postId || !post.title?.trim() || !post.slug?.trim() ||
      !inspectContent(post.content).hasContent ||
      !Number.isFinite(Date.parse(post.updatedAt)) ||
      (post._status !== 'draft' && post._status !== 'published')) {
    throw new EditorialError(409, 'incomplete_bilingual_revision')
  }
  if (version === 'published' && post._status !== 'published')
    throw new EditorialError(404, 'published_post_not_found')
  return {
    hash: hash({ algorithm, locale, document: project(post) }),
    updatedAt: new Date(post.updatedAt).toISOString(),
    status: post._status,
  }
}

// Read twice in both locales, without fallback. A stable repeated observation
// is not an immutable version or atomic database snapshot. Never use this
// alone to authorize scheduling or publication.
export async function readRevisionManifest(
  req: PayloadRequest,
  input: { postId: number; version: 'latest' | 'published' },
): Promise<RevisionManifestResult> {
  const read = async (locale: Locale) => {
    const post = await req.payload.findByID({
      collection: 'posts', id: input.postId, draft: input.version === 'latest',
      locale, fallbackLocale: false, depth: 0, overrideAccess: true, req,
    })
    return evidence(post, input.postId, input.version, locale)
  }
  const fr = await read(locales[0])
  const en = await read(locales[1])
  const againFr = await read(locales[0])
  const againEn = await read(locales[1])
  if (canonical(fr) !== canonical(againFr) || canonical(en) !== canonical(againEn) ||
      fr.updatedAt !== en.updatedAt || fr.status !== en.status)
    throw new EditorialError(409, 'revision_changed_during_observation')
  const localeHashes = { fr: fr.hash, en: en.hash }
  return {
    ok: true, postId: input.postId, version: input.version, algorithm,
    documentHash: hash({ algorithm, postId: input.postId, localeHashes }),
    localeHashes, updatedAt: fr.updatedAt, status: fr.status,
    referenceIntegrity: 'unverified', publicationAuthorization: false,
  }
}

// A native version row is a candidate revision reference, not a durable pin:
// Payload can prune versions or replace autosaves. Verify both locales and
// the parent, and compare the exact document hash with approved evidence.
// This helper is intentionally not exposed as a scheduling or write command.
export async function captureNativeRevision(
  req: PayloadRequest,
  input: { postId: number; versionId: number; expectedDocumentHash: string },
) {
  if (!Number.isSafeInteger(input.postId) || input.postId < 1 ||
      !Number.isSafeInteger(input.versionId) || input.versionId < 1 ||
      !/^[a-f0-9]{64}$/.test(input.expectedDocumentHash))
    throw new EditorialError(400, 'invalid_revision_reference')
  const read = async (locale: Locale) => {
    const row = await req.payload.findVersionByID({
      collection: 'posts', id: String(input.versionId), locale, fallbackLocale: false,
      depth: 0, overrideAccess: true, req,
    })
    // The local API returns a version envelope, not a live Post.
    const envelope = row as unknown as {
      id: string | number; parent: number | { id: number }; version: Omit<Post, 'id'>;
      autosave?: boolean | null; updatedAt?: string;
    }
    const parent = typeof envelope.parent === 'object' && envelope.parent !== null
      ? envelope.parent.id : envelope.parent
    if (String(envelope.id) !== String(input.versionId) || parent !== input.postId || !envelope.version ||
        envelope.autosave === true)
      throw new EditorialError(409, 'invalid_native_revision')
    const post = { ...envelope.version, id: parent }
    const result = evidence(post, parent, 'latest', locale)
    return { ...result, document: project(post), rowUpdatedAt: envelope.updatedAt ?? null }
  }
  const fr = await read('fr')
  const en = await read('en')
  const againFr = await read('fr')
  const againEn = await read('en')
  if (canonical(fr) !== canonical(againFr) || canonical(en) !== canonical(againEn) ||
      fr.updatedAt !== en.updatedAt || fr.status !== en.status || fr.rowUpdatedAt !== en.rowUpdatedAt)
    throw new EditorialError(409, 'native_revision_changed_during_observation')
  const localeHashes = { fr: fr.hash, en: en.hash }
  const documentHash = hash({ algorithm, postId: input.postId, localeHashes })
  if (documentHash !== input.expectedDocumentHash)
    throw new EditorialError(409, 'native_revision_digest_mismatch')
  return {
    postId: input.postId, versionId: input.versionId, algorithm, documentHash,
    localeHashes, documents: { fr: fr.document, en: en.document }, status: fr.status, retentionGuaranteed: false as const,
    referenceIntegrity: 'unverified' as const, publicationAuthorization: false as const,
  }
}

export async function inspectNativeRevision(
  req: PayloadRequest,
  input: { postId: number; versionId: number; expectedDocumentHash: string },
) {
  const snapshot = await captureNativeRevision(req, input)
  // Keep the inspection response metadata-only; documents are internal.
  return {
    postId: snapshot.postId, versionId: snapshot.versionId, algorithm: snapshot.algorithm,
    documentHash: snapshot.documentHash, localeHashes: snapshot.localeHashes, status: snapshot.status,
    retentionGuaranteed: false as const, referenceIntegrity: 'unverified' as const,
    publicationAuthorization: false as const,
  }
}

export function verifyPinnedDocuments(postId: number, documents: unknown, expected: string) {
  if (!documents || typeof documents !== 'object' || Array.isArray(documents))
    throw new EditorialError(409, 'invalid_pinned_document')
  const rows = documents as Record<string, unknown>
  const localeHashes = Object.fromEntries(locales.map(locale => {
    const doc = rows[locale]
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) ||
        (doc as Record<string, unknown>).id !== postId)
      throw new EditorialError(409, 'invalid_pinned_document')
    return [locale, hash({ algorithm, locale, document: doc })]
  })) as { fr: string; en: string }
  const documentHash = hash({ algorithm, postId, localeHashes })
  if (documentHash !== expected)
    throw new EditorialError(409, 'pinned_document_digest_mismatch')
  return { documentHash, localeHashes }
}
