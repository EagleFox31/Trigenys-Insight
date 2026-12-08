import { createHash } from 'node:crypto'
import sharp from 'sharp'
import type { PayloadRequest } from 'payload'
import { z } from 'zod'
import { EditorialError } from '@/automation/errors'
import { draftInput } from './client'
import { selectSocialAsset } from './socialAsset'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const review = z.object({
  postId: z.number().int().positive().max(2147483647),
  locale: z.enum(['fr', 'en']),
  channelId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  service: z.enum(['linkedin', 'facebook', 'threads']),
  text: z.string().min(1).max(3000).refine(v => !!v.trim()),
  mediaId: z.number().int().positive().max(2147483647),
  imageSha256: digest,
  imageURL: z.string().url().max(2048),
  altText: z.string().min(1).max(2000),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
}).strict()
const MAX_BYTES = 3 * 1024 * 1024
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  return '{' + Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k,v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}'
}
const refuse = (code: string): never => { throw new EditorialError(409, code) }

/**
 * Internal observation, not an endpoint, approval verifier or publisher.
 * Resolve only an existing CMS media ID through the existing trusted URL
 * policy. Never fetch the URL supplied by the review document itself.
 * Exact bytes are checked now, not guaranteed when Buffer later fetches.
 */
export async function observeReviewedDraft(req: PayloadRequest, input: unknown) {
  const validated = review.safeParse(input)
  if (!validated.success) throw new EditorialError(400, 'invalid_reviewed_social_payload')
  const r = validated.data
  if (r.service === 'threads' && (Buffer.byteLength(r.text, 'utf8') > 500 ||
      (r.text.match(/https?:\/\/[^\s]+/gi) ?? []).length > 5))
    throw new EditorialError(422, 'social_threads_text_not_supported')
  const asset = await selectSocialAsset(req, r.mediaId, r.postId, r.locale, r.channelId)
  if (asset.url !== r.imageURL || asset.alt !== r.altText || asset.mimeType !== r.mimeType)
    return refuse('reviewed_social_asset_metadata_changed')
  let bytes: Buffer
  try {
    const response = await fetch(asset.url, { method:'GET', redirect:'manual',
      cache:'no-store', signal:AbortSignal.timeout(8000) })
    if (!response.ok || response.status !== 200 || !response.body ||
        response.headers.get('content-type')?.split(';')[0] !== asset.mimeType) {
      await response.body?.cancel()
      return refuse('reviewed_social_asset_unavailable')
    }
    const size = Number(response.headers.get('content-length'))
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_BYTES) {
      await response.body.cancel()
      return refuse('reviewed_social_asset_size_invalid')
    }
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    try {
      for (;;) {
        const part = await reader.read()
        if (part.done) break
        total += part.value.length
        if (total > size || total > MAX_BYTES) return refuse('reviewed_social_asset_size_invalid')
        chunks.push(Buffer.from(part.value))
      }
      if (total !== size) return refuse('reviewed_social_asset_size_invalid')
      bytes = Buffer.concat(chunks,total)
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
  } catch (error) {
    if (error instanceof EditorialError) throw error
    return refuse('reviewed_social_asset_unavailable')
  }
  if (sha(bytes) !== r.imageSha256) return refuse('reviewed_social_asset_bytes_changed')
  try {
    const metadata = await sharp(bytes, { limitInputPixels:1080*1350 }).metadata()
    const format = r.mimeType.slice(6)
    if (metadata.width !== 1080 || metadata.height !== 1350 ||
        metadata.format !== format || (metadata.pages ?? 1) !== 1)
      return refuse('reviewed_social_asset_format_changed')
    // Actually decode the verified bytes, not just the image header.
    await sharp(bytes, { limitInputPixels:1080*1350, failOn:'error' }).raw().toBuffer()
  } catch (error) {
    if (error instanceof EditorialError) throw error
    return refuse('reviewed_social_asset_format_changed')
  }
  const providerInput = draftInput(r.channelId, r.text, asset.url, r.service, asset.alt)
  const manifest = { algorithm:'insight-buffer-draft-v1-sha256', postId:r.postId,
    locale:r.locale, mediaId:r.mediaId, imageSha256:r.imageSha256, providerInput }
  return { algorithm:manifest.algorithm, providerPayloadSha256:sha(canonical(manifest)),
    imageSha256:r.imageSha256, byteSize:bytes.length, mediaId:r.mediaId,
    observedAt:new Date().toISOString(), mediaBytesObserved:true as const,
    publicRevisionVerified:false as const, publicationAuthorized:false as const,
    providerCallAuthorized:false as const }
}
