import { createHash } from 'node:crypto'
import type { PayloadRequest } from 'payload'
import type { Post } from '@/payload-types'
import type { RevisionManifestResult } from '../../packages/insight-automation/src/schema'
import { inspectContent } from './contentInspection'
import { EditorialError } from './errors'

const algorithm = 'insight-post-document-v1-sha256' as const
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
