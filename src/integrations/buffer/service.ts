import { selectNamedSocialChannel, adaptTrackedSource } from './channelSelection'
import { createHash } from 'node:crypto'
import type { PayloadRequest } from 'payload'
import type { Post } from '@/payload-types'
import { EditorialError } from '@/automation/errors'
import { relationId } from '@/automation/contentInspection'
import { BufferClient, BufferAPIError, type BufferChannel, type BufferPost } from './client'
import { socialQuery, summarizeExport, type SocialExport, type SocialRequest } from './store'
import type { EditorialOperation } from '../../../packages/insight-automation/src/schema'
import { wakePublicationScheduler } from '@/automation/publicationScheduler'
import { imageMatches, publicMediaURL, selectSocialAsset } from './socialAsset'
import { enqueueLegacySocialDraft, assertNoManagedSocialIntent } from './producerFence'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export async function syncBufferConnection(req: PayloadRequest, client = new BufferClient()) {
  try {
    const channels = await client.channels()
    await socialQuery(
      req,
      `INSERT INTO insight_buffer_connection (id, channels, checked_at, last_error) VALUES (true,$1::jsonb,now(),NULL)
      ON CONFLICT (id) DO UPDATE SET channels=EXCLUDED.channels,checked_at=now(),last_error=NULL`,
      [JSON.stringify(channels)],
    )
    return { ok: true, configured: true, channels }
  } catch (error) {
    const code = error instanceof BufferAPIError ? error.code : 'buffer_connection_failed'
    await socialQuery(
      req,
      `INSERT INTO insight_buffer_connection (id,last_error) VALUES (true,$1)
      ON CONFLICT (id) DO UPDATE SET checked_at=now(),last_error=EXCLUDED.last_error`,
      [code],
    )
    throw new EditorialError(502, code)
  }
}
async function publicPost(req: PayloadRequest, postId: number, locale: 'fr' | 'en'): Promise<Post> {
  const result = await req.payload.find({
    collection: 'posts',
    where: {
      and: [{ id: { equals: postId } }, { _status: { equals: 'published' } }],
    },
    locale,
    fallbackLocale: false,
    draft: false,
    depth: 0,
    limit: 1,
    overrideAccess: true,
    req,
  })
  const post = result.docs[0]
  if (!post?.title?.trim() || !post.excerpt?.trim())
    throw new EditorialError(422, 'social_source_not_public_or_untranslated')
  return post
}
export async function socialRequest(
  req: PayloadRequest,
  post: Post,
  locale: 'fr' | 'en',
  channel: BufferChannel,
  suppliedText?: string,
  bootstrap = false,
  socialMediaId?: number,
): Promise<SocialRequest> {
  const service = channel.service.toLowerCase()
  if (!['linkedin', 'facebook', 'threads'].includes(service))
    throw new EditorialError(422, 'social_channel_not_supported_yet')
  const sourceURL = new URL(`/${locale}/posts/${post.slug}`, 'https://insight.trigenys.com')
  sourceURL.searchParams.set('utm_source', channel.service.toLowerCase())
  sourceURL.searchParams.set('utm_medium', 'social')
  sourceURL.searchParams.set('utm_campaign', `insight-post-${post.id}`)
  const defaultText =
    channel.service.toLowerCase() === 'linkedin'
      ? `${post.title}\n\n${post.excerpt}\n\n${locale === 'fr' ? 'Notre retour d’expérience et les points à retenir :' : 'Our findings and lessons learned:'}\n${sourceURL}`
      : `${post.title}\n\n${post.excerpt}\n\n${locale === 'fr' ? 'À lire sur Trigenys Insight 👇' : 'Read it on Trigenys Insight 👇'}\n${sourceURL}`
  const text =
    suppliedText ??
    `${bootstrap ? '[Test d’intégration — brouillon à relire]\n\n' : ''}${defaultText}`
  if (service === 'threads') {
    // Buffer measures Threads text in UTF-8 bytes, including accented letters.
    // Never truncate reviewed editorial copy or silently split into a thread.
    if (Buffer.byteLength(text, 'utf8') > 500)
      throw new EditorialError(422, 'social_threads_text_too_long')
    if ((text.match(/https?:\/\/[^\s]+/gi) ?? []).length > 5)
      throw new EditorialError(422, 'social_threads_too_many_links')
  }
  if (text.length > 3000) throw new EditorialError(422, 'social_text_too_long')
  const socialAsset = socialMediaId
    ? await selectSocialAsset(req, socialMediaId, post.id, locale, channel.id)
    : undefined
  let imageURL: string | undefined = socialAsset?.url
  const mediaId = relationId(post.heroImage)
  if (!socialAsset && mediaId) {
    const media = await req.payload.findByID({
      collection: 'media',
      id: mediaId,
      depth: 0,
      overrideAccess: true,
      req,
    })
    if (media.url) {
      imageURL = publicMediaURL(media.url)
    }
  }
  return {
    postId: post.id,
    locale,
    channelId: channel.id,
    channel,
    text,
    sourceURL: sourceURL.toString(),
    ...(imageURL ? { imageURL } : {}),
    ...(socialAsset ? { socialAsset } : {}),
    ...(bootstrap ? { bootstrap: true } : {}),
  }
}
async function executeBufferOperationUnlocked(
  req: PayloadRequest,
  input: Extract<
    EditorialOperation,
    {
      operation:
        | 'buffer-update-draft'
        | 'buffer-status'
        | 'buffer-create-draft'
        | 'buffer-list-posts'
        | 'buffer-schedule-post'
        | 'buffer-cancel-schedule'
    }
  >,
) {
  if (input.operation === 'buffer-status') return syncBufferConnection(req)
  if (input.operation === 'buffer-list-posts') {
    if (input.refresh && input.limit > 6)
      throw new EditorialError(422, 'social_refresh_limit_is_six')
    const where = input.postId ? 'WHERE post_id=$1' : ''
    const values = input.postId ? [input.postId] : []
    const [docs, count] = await Promise.all([
      socialQuery<SocialExport>(
        req,
        `SELECT * FROM insight_social_exports ${where} ORDER BY created_at DESC, id DESC LIMIT $${values.length + 1}::bigint OFFSET $${values.length + 2}::bigint`,
        [...values, input.limit, (input.page - 1) * input.limit],
      ),
      socialQuery<{ count: string }>(
        req,
        `SELECT COUNT(*) FROM insight_social_exports ${where}`,
        values,
      ),
    ])
    const totalDocs = Number(count[0].count)
    const summaries = await Promise.all(
      docs.map(async (row) => {
        const summary = summarizeExport(row)
        if (!input.refresh) return summary
        try {
          const client = new BufferClient()
          const remote = row.remote_post_id
            ? await client.post(row.remote_post_id)
            : row.request.channel && row.request.text
              ? await client.findMatching(
                  row.request.channel,
                  row.request.previousText ?? row.request.text,
                  row.request.sourceURL,
                )
              : null
          return { ...summary, remote }
        } catch (error) {
          return {
            ...summary,
            remote: null,
            remoteReadError: error instanceof BufferAPIError ? error.code : 'buffer_read_failed',
            remoteFailure: error instanceof BufferAPIError ? error.diagnostic : undefined,
          }
        }
      }),
    )
    return {
      ok: true,
      docs: summaries,
      totalDocs,
      page: input.page,
      limit: input.limit,
      hasNextPage: input.page * input.limit < totalDocs,
    }
  }
  if (input.operation === 'buffer-create-draft') {
    const post = await publicPost(req, input.postId, input.locale)
    const connection = await syncBufferConnection(req)
    const channel = connection.channels.find((item) => item.id === input.channelId)
    if (!channel) throw new EditorialError(422, 'buffer_channel_not_found')
    const request = await socialRequest(
      req,
      post,
      input.locale,
      channel,
      input.text,
      false,
      input.socialMediaId,
    )
    const fingerprint = hash(request)
    const row = await enqueueLegacySocialDraft(req,request,input.idempotencyKey,fingerprint)
    // Delivery happens on the next scheduled worker tick. No publication here.
    return { ok: true, export: summarizeExport(row) }
  }
  if (input.operation === 'buffer-update-draft') {
    const rows = await socialQuery<SocialExport>(
      req,
      'SELECT * FROM insight_social_exports WHERE id=$1',
      [input.exportId],
    )
    const row = rows[0]
    if (!row) throw new EditorialError(404, 'social_export_not_found')
    if (new Date(row.updated_at).getTime() !== Date.parse(input.expectedUpdatedAt))
      throw new EditorialError(409, 'stale_social_export')
    // These two legacy failures definitively happened before creation or were
    // explicit mutation rejections. Unknown outcomes remain blocked for review.
    const retrying =
      row.state === 'failed' &&
      !row.remote_post_id &&
      ['buffer_graphql_error', 'buffer_mutation_rejected'].includes(row.last_error ?? '')
    // A definitive input rejection did not schedule the post. Re-read and review
    // that same remote draft before removing the rejected approval/date.
    const rejectedSchedule =
      Boolean(row.request.publishAt) &&
      row.last_error === 'buffer_mutation_rejected' &&
      row.request.lastFailure?.kind === 'mutation' &&
      row.request.lastFailure.providerType === 'InvalidInputError'
    const recovering =
      row.state === 'failed' &&
      Boolean(row.remote_post_id) &&
      (rejectedSchedule ||
        (!row.request.publishAt &&
          [
            'buffer_post_changed_review_required',
            'buffer_post_media_changed_review_required',
            'buffer_media_not_confirmed',
          ].includes(row.last_error ?? ''))) &&
      input.expectedRemoteText !== undefined &&
      input.expectedRemoteImageURL !== undefined
    if (
      (!retrying && !recovering && (row.state !== 'draft' || !row.remote_post_id)) ||
      !row.request.channel ||
      !row.request.text
    )
      throw new EditorialError(409, 'social_export_not_a_draft')
    if (
      (retrying || recovering) &&
      (input.postId !== row.post_id || input.locale !== row.request.locale)
    )
      throw new EditorialError(409, 'social_retry_source_must_match')
    if (retrying && !input.socialMediaId && !row.request.socialAsset)
      throw new EditorialError(422, 'social_retry_requires_reviewed_banner')
    if (recovering && !input.socialMediaId)
      throw new EditorialError(422, 'social_retry_requires_reviewed_banner')
    if (recovering) {
      const remote = await new BufferClient().post(row.remote_post_id!)
      if (
        remote.status !== 'draft' ||
        remote.channelId !== row.request.channel!.id ||
        remote.text !== input.expectedRemoteText ||
        !imageMatches(remote, input.expectedRemoteImageURL ?? undefined)
      )
        throw new EditorialError(409, 'buffer_remote_review_is_stale')
    }
    if (
      row.request.socialAsset &&
      !input.socialMediaId &&
      (input.postId !== row.post_id || input.locale !== row.request.locale)
    )
      throw new EditorialError(422, 'social_new_source_requires_reviewed_banner')
    // This operation already holds the common delivery lock. A legacy draft
    // must not be reassigned to a scope managed by a durable intention.
    if(input.postId !== row.post_id || input.locale !== row.request.locale)
      await assertNoManagedSocialIntent(req.payload.db.pool,input.postId,input.locale,row.request.channel.id)
    const post = await publicPost(req, input.postId, input.locale)
    const request = {
      ...(await socialRequest(
        req,
        post,
        input.locale,
        row.request.channel,
        input.text,
        false,
        input.socialMediaId ?? row.request.socialAsset?.mediaId,
      )),
      previousText: recovering ? input.expectedRemoteText : row.request.text,
      ...(recovering
        ? { previousImageURL: input.expectedRemoteImageURL }
        : row.request.imageURL
          ? { previousImageURL: row.request.imageURL }
          : {}),
    }
    const updated = await socialQuery<SocialExport>(
      req,
      `UPDATE insight_social_exports SET post_id=$2,state=$6,request=$3::jsonb,body_hash=$4,last_error=NULL,updated_at=GREATEST(date_trunc('milliseconds', now()), updated_at + interval '1 millisecond') WHERE id=$1 AND updated_at=$5::timestamptz AND state=$7 RETURNING *`,
      [
        row.id,
        post.id,
        JSON.stringify(request),
        hash(request),
        row.updated_at,
        retrying ? 'pending-draft' : 'pending-revision',
        row.state,
      ],
    )
    if (!updated.length) throw new EditorialError(409, 'stale_social_export')
    return { ok: true, export: summarizeExport(updated[0]) }
  }
  const cancellation = input.operation === 'buffer-cancel-schedule'
  if (!cancellation && Date.parse(input.publishAt) < Date.now() + 120000)
    throw new EditorialError(422, 'social_schedule_requires_two_minutes_notice')
  const rows = await socialQuery<SocialExport>(
    req,
    'SELECT * FROM insight_social_exports WHERE id=$1',
    [input.exportId],
  )
  const row = rows[0]
  if (!row) throw new EditorialError(404, 'social_export_not_found')
  if (new Date(row.updated_at).getTime() !== Date.parse(input.expectedUpdatedAt))
    throw new EditorialError(409, 'stale_social_export')
  const target = cancellation ? 'pending-cancel' : 'pending-schedule'
  if (
    !(cancellation
      ? ['scheduled', 'pending-schedule'].includes(row.state)
      : row.state === 'draft') ||
    !row.remote_post_id
  )
    throw new EditorialError(409, 'social_export_not_ready')
  if (!cancellation) {
    const asset = row.request.socialAsset
    if (
      !asset ||
      asset.postId !== row.post_id ||
      asset.locale !== row.request.locale ||
      asset.channelId !== row.request.channel?.id
    )
      throw new EditorialError(422, 'social_schedule_requires_reviewed_banner')
    const current = await selectSocialAsset(
      req,
      asset.mediaId,
      row.post_id,
      asset.locale,
      asset.channelId,
    )
    if (current.url !== asset.url)
      throw new EditorialError(409, 'social_asset_changed_review_required')
  }
  const request = {
    ...row.request,
    ...(cancellation ? {} : { publishAt: input.publishAt }),
  }
  const updated = await socialQuery<SocialExport>(
    req,
    `UPDATE insight_social_exports SET state=$2,request=$3::jsonb,last_error=NULL,updated_at=GREATEST(date_trunc('milliseconds', now()), updated_at + interval '1 millisecond')
    WHERE id=$1 AND updated_at=$4::timestamptz AND state=$5 RETURNING *`,
    [row.id, target, JSON.stringify(request), row.updated_at, row.state],
  )
  if (!updated.length) throw new EditorialError(409, 'stale_social_export')
  return { ok: true, export: summarizeExport(updated[0]) }
}

// Use the delivery lock for approval/cancellation too: a worker cannot overwrite
// a newer cancellation while it is waiting for the provider response.
async function executeBufferOperationWithLock(
  req: PayloadRequest,
  input: Parameters<typeof executeBufferOperationUnlocked>[1],
) {
  if (
    !['buffer-schedule-post', 'buffer-cancel-schedule', 'buffer-update-draft'].includes(
      input.operation,
    )
  )
    return executeBufferOperationUnlocked(req, input)
  const lock = await req.payload.db.pool.connect()
  try {
    await lock.query('BEGIN')
    const result = await lock.query('SELECT pg_try_advisory_xact_lock(946321, 2) AS locked')
    if (!result.rows[0]?.locked) throw new EditorialError(409, 'buffer_worker_busy_retry')
    return await executeBufferOperationUnlocked(req, input)
  } finally {
    try {
      await lock.query('ROLLBACK')
    } finally {
      lock.release()
    }
  }
}

export async function executeBufferOperation(
  req: PayloadRequest,
  input: Parameters<typeof executeBufferOperationUnlocked>[1],
) {
  const result = await executeBufferOperationWithLock(req, input)
  if (!['buffer-status', 'buffer-list-posts'].includes(input.operation))
    await wakePublicationScheduler(Date.now(), req.payload.logger)
  return result
}

export function bootstrapChannel(channels: BufferChannel[]): BufferChannel | null {
  const candidates = channels.filter(
    (c) => /trigenys/i.test(c.name) && ['linkedin', 'facebook'].includes(c.service.toLowerCase()),
  )
  for (const service of ['linkedin', 'facebook']) {
    const exact = candidates.filter(
      (c) => c.service.toLowerCase() === service && /^trigenys insight$/i.test(c.name.trim()),
    )
    if (exact.length === 1) return exact[0]
    const matches = candidates.filter((c) => c.service.toLowerCase() === service)
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) return null
  }
  return null
}
export async function processBufferOutbox(req: PayloadRequest, client = new BufferClient()) {
  if (!process.env.BUFFER_API_KEY?.trim()) return { processed: 0, failed: 0, configured: false }
  const lock = await req.payload.db.pool.connect()
  try {
    await lock.query('BEGIN')
    const acquired = await lock.query('SELECT pg_try_advisory_xact_lock(946321, 2) AS locked')
    if (!acquired.rows[0]?.locked) return { processed: 0, failed: 0, busy: true }
    // A crashed mutation has an unknown outcome. It is never blindly sent again.
    await socialQuery(
      req,
      `UPDATE insight_social_exports SET state='uncertain',last_error='buffer_delivery_interrupted',updated_at=GREATEST(date_trunc('milliseconds', now()), updated_at + interval '1 millisecond')
      WHERE state='sending' AND updated_at < now() - interval '2 minutes'`,
    )
    const pending = await socialQuery<SocialExport>(
      req,
      `SELECT * FROM insight_social_exports
      WHERE state IN ('pending-channel-draft','pending-bootstrap','pending-preparation','pending-revision','pending-draft','pending-schedule','pending-cancel','uncertain')
      ORDER BY CASE WHEN state='uncertain' THEN 1 ELSE 0 END, created_at ASC LIMIT 1`,
    )
    if (!pending.length) return { processed: 0, failed: 0 }
    const row = pending[0]
    let mutationAttempted = false
    let receiptPending = false
    let request = row.request
    let remote: BufferPost | null | undefined
    try {
      // Withdrawal of the article must never prevent cancelling its social schedule.
      if (row.state !== 'pending-cancel') await publicPost(req, row.post_id, row.request.locale)
      if (['pending-bootstrap', 'pending-channel-draft'].includes(row.state)) {
        const named = row.state === 'pending-channel-draft'
        if (named && (!request.targetChannelName || !request.text))
          throw new EditorialError(422, 'buffer_named_draft_incomplete')
        const connection = await syncBufferConnection(req, client)
        const channel = named
          ? selectNamedSocialChannel(connection.channels, request.targetChannelName!)
          : bootstrapChannel(connection.channels)
        if (!channel)
          throw new EditorialError(
            409,
            named
              ? 'buffer_named_channel_not_found_or_ambiguous'
              : 'buffer_test_needs_channel_selection',
          )
        request = await socialRequest(
          req,
          await publicPost(req, row.post_id, request.locale),
          request.locale,
          channel,
          named ? adaptTrackedSource(request.text!, channel.service) : undefined,
          !named,
        )
        await socialQuery(
          req,
          "UPDATE insight_social_exports SET request=$2::jsonb,body_hash=$3,updated_at=GREATEST(date_trunc('milliseconds', now()), updated_at + interval '1 millisecond') WHERE id=$1",
          [row.id, JSON.stringify(request), hash(request)],
        )
      }
      if (['pending-preparation', 'pending-revision'].includes(row.state)) {
        if (!request.channel || !request.text)
          throw new EditorialError(422, 'buffer_export_incomplete')
        request = {
          ...(await socialRequest(
            req,
            await publicPost(req, row.post_id, request.locale),
            request.locale,
            request.channel,
            request.text,
            false,
            request.socialAsset?.mediaId,
          )),
          ...(request.previousText ? { previousText: request.previousText } : {}),
          ...(request.previousImageURL !== undefined
            ? { previousImageURL: request.previousImageURL }
            : {}),
        }
        await socialQuery(
          req,
          'UPDATE insight_social_exports SET request=$2::jsonb,body_hash=$3 WHERE id=$1',
          [row.id, JSON.stringify(request), hash(request)],
        )
      }
      if (!request.channel || !request.text)
        throw new EditorialError(422, 'buffer_export_incomplete')
      if (request.socialAsset) {
        const asset = request.socialAsset
        if (
          asset.postId !== row.post_id ||
          asset.locale !== request.locale ||
          asset.channelId !== request.channel.id
        )
          throw new EditorialError(409, 'social_asset_scope_mismatch')
        const current = await selectSocialAsset(
          req,
          asset.mediaId,
          row.post_id,
          request.locale,
          request.channel.id,
        )
        if (current.url !== request.imageURL || current.alt !== asset.alt)
          throw new EditorialError(409, 'social_asset_changed_review_required')
      }
      if (
        [
          'pending-draft',
          'pending-bootstrap',
          'pending-channel-draft',
          'pending-preparation',
          'uncertain',
        ].includes(row.state) &&
        !row.remote_post_id
      ) {
        remote = await client.findMatching(
          request.channel,
          request.previousText ?? request.text,
          request.sourceURL,
        )
        if (!remote && row.state === 'uncertain')
          throw new EditorialError(409, 'buffer_outcome_unknown_review_required')
        if (!remote) {
          await socialQuery(
            req,
            "UPDATE insight_social_exports SET state='sending',attempts=attempts+1,updated_at=GREATEST(date_trunc('milliseconds', now()), updated_at + interval '1 millisecond') WHERE id=$1",
            [row.id],
          )
          mutationAttempted = true
          remote = await client.createDraft(
            request.channel.id,
            request.text,
            request.imageURL,
            request.channel.service,
            request.socialAsset?.alt,
          )
        } else if (
          remote.status === 'draft' &&
          remote.text === request.previousText &&
          (remote.text !== request.text || !imageMatches(remote, request.imageURL))
        ) {
          if (
            request.previousImageURL !== undefined &&
            !imageMatches(remote, request.previousImageURL ?? undefined)
          )
            throw new EditorialError(409, 'buffer_post_media_changed_review_required')
          mutationAttempted = true
          remote = await client.editDraft(
            remote.id,
            request.text,
            request.imageURL,
            request.channel.service,
            request.socialAsset?.alt,
          )
        }
        if (
          remote.status !== 'draft' ||
          remote.channelId !== request.channel.id ||
          remote.text !== request.text
        )
          throw new BufferAPIError('buffer_draft_state_unexpected', true)
      } else {
        if (!row.remote_post_id) throw new EditorialError(422, 'buffer_post_id_missing')
        remote = await client.post(row.remote_post_id)
        if (
          remote.channelId !== request.channel.id ||
          (remote.text !== request.text &&
            !(row.state === 'pending-revision' && remote.text === request.previousText))
        )
          throw new EditorialError(409, 'buffer_post_changed_review_required')
        if (row.state === 'pending-revision') {
          if (remote.status !== 'draft') throw new EditorialError(409, 'buffer_post_not_a_draft')
          if (remote.text !== request.text || !imageMatches(remote, request.imageURL)) {
            if (
              request.previousImageURL !== undefined &&
              !imageMatches(remote, request.previousImageURL ?? undefined) &&
              !imageMatches(remote, request.imageURL)
            )
              throw new EditorialError(409, 'buffer_post_media_changed_review_required')
            mutationAttempted = true
            remote = await client.editDraft(
              remote.id,
              request.text,
              request.imageURL,
              request.channel.service,
              request.socialAsset?.alt,
            )
          }
          if (
            remote.id !== row.remote_post_id ||
            remote.status !== 'draft' ||
            remote.channelId !== request.channel.id ||
            remote.text !== request.text
          )
            throw new BufferAPIError('buffer_revision_state_unexpected', true)
        } else if (row.state === 'pending-schedule') {
          if (!request.socialAsset || !imageMatches(remote, request.imageURL))
            throw new EditorialError(409, 'social_schedule_requires_reviewed_banner')
          if (Date.parse(request.publishAt ?? '') <= Date.now() + 15000)
            throw new EditorialError(422, 'social_schedule_is_no_longer_future')
          if (
            remote.status === 'scheduled' &&
            remote.dueAt &&
            Date.parse(remote.dueAt) === Date.parse(request.publishAt!)
          ) {
            /* prior scheduling request succeeded */
          } else {
            if (remote.status !== 'draft') throw new EditorialError(409, 'buffer_post_not_a_draft')
            mutationAttempted = true
            remote = await client.schedule(remote.id, request.publishAt!, request.channel.service, {
              text: request.text,
              imageURL: request.socialAsset.url,
              altText: request.socialAsset.alt,
            })
          }
          if (
            remote.status !== 'scheduled' ||
            Date.parse(remote.dueAt ?? '') !== Date.parse(request.publishAt!)
          )
            throw new BufferAPIError('buffer_schedule_state_unexpected', true)
        } else if (row.state === 'pending-cancel') {
          if (!['draft', 'scheduled'].includes(remote.status))
            throw new EditorialError(409, 'buffer_post_already_processed')
          if (remote.status !== 'draft') {
            mutationAttempted = true
            remote = await client.cancel(remote.id, request.channel.service)
          }
          if (remote.status !== 'draft')
            throw new BufferAPIError('buffer_cancel_state_unexpected', true)
        } else if (
          row.state === 'uncertain' &&
          !(!request.publishAt && remote.status === 'draft' && remote.text === request.text)
        )
          throw new EditorialError(409, 'buffer_outcome_unknown_review_required')
      }
      if (
        request.socialAsset &&
        row.state !== 'pending-cancel' &&
        !imageMatches(remote, request.imageURL)
      )
        throw new BufferAPIError('buffer_media_not_confirmed', mutationAttempted)
      receiptPending = true
      const state =
        remote.status === 'draft' ? 'draft' : remote.status === 'sent' ? 'sent' : 'scheduled'
      await socialQuery(
        req,
        `UPDATE insight_social_exports SET state=$2,remote_post_id=$3,remote_status=$4,request=$5::jsonb,last_error=NULL,updated_at=GREATEST(date_trunc('milliseconds', now()), updated_at + interval '1 millisecond') WHERE id=$1`,
        [
          row.id,
          state,
          remote.id,
          remote.status,
          JSON.stringify({
            ...request,
            previousText: undefined,
            previousImageURL: undefined,
            lastFailure: undefined,
            remoteAssets: remote.assets,
            ...(row.state === 'pending-cancel' ? { publishAt: undefined } : {}),
          }),
        ],
      )
      return { processed: 1, failed: 0, exportId: row.id, state }
    } catch (error) {
      const ambiguous =
        (error instanceof BufferAPIError && error.ambiguous) ||
        (mutationAttempted && receiptPending)
      const code =
        error instanceof EditorialError || error instanceof BufferAPIError
          ? error.code
          : 'buffer_delivery_failed'
      await socialQuery(
        req,
        "UPDATE insight_social_exports SET state=$2,last_error=$3,request=$4::jsonb,remote_post_id=COALESCE($5,remote_post_id),remote_status=COALESCE($6,remote_status),updated_at=GREATEST(date_trunc('milliseconds', now()), updated_at + interval '1 millisecond') WHERE id=$1",
        [
          row.id,
          ambiguous
            ? 'uncertain'
            : code === 'buffer_outcome_unknown_review_required'
              ? 'blocked'
              : 'failed',
          code,
          JSON.stringify({
            ...request,
            lastFailure: error instanceof BufferAPIError ? error.diagnostic : undefined,
          }),
          remote?.channelId === request.channel?.id ? remote?.id : null,
          remote?.channelId === request.channel?.id ? remote?.status : null,
        ],
      )
      return { processed: 0, failed: 1, error: code }
    }
  } finally {
    try {
      await lock.query('ROLLBACK')
    } finally {
      lock.release()
    }
  }
}
