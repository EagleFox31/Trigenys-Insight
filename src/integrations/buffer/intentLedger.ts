import { randomUUID } from 'node:crypto'
import type { PayloadRequest } from 'payload'
import { z } from 'zod'
import { EditorialError } from '@/automation/errors'

const intent = z.object({
  postId: z.number().int().positive().max(2147483647),
  locale: z.enum(['fr', 'en']),
  channelId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  occurrenceKey: z.string().regex(/^[a-z0-9][a-z0-9:_-]{0,159}$/),
  taskId: z.string().uuid().transform(value => value.toLowerCase()),
  approvalId: z.string().uuid().transform(value => value.toLowerCase()),
  payloadSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
export type SocialIntent = z.input<typeof intent>
type IntentRow = {
  claim_id: string
  post_id: number
  locale: 'fr' | 'en'
  channel_id: string
  occurrence_key: string
  task_id: string
  approval_id: string
  payload_sha256: string
  created_at: Date | string
}

function receipt(row: IntentRow, approved: z.output<typeof intent>) {
  if (row.post_id !== approved.postId || row.locale !== approved.locale ||
      row.channel_id !== approved.channelId || row.occurrence_key !== approved.occurrenceKey ||
      row.task_id !== approved.taskId || row.approval_id !== approved.approvalId ||
      row.payload_sha256 !== approved.payloadSha256)
    throw new EditorialError(409, 'social_intent_conflict')
  return {
    claimId: row.claim_id,
    ...approved,
    createdAt: new Date(row.created_at).toISOString(),
    state: 'reserved' as const,
    publicationAuthorized: false as const,
    providerCallAuthorized: false as const,
  }
}

/**
 * INTERNAL persistence primitive; not an approval verifier, public endpoint,
 * scheduler, or outbox writer. The future trusted caller must derive the
 * occurrence key and payload digest from actual reviewed immutable evidence.
 * Do not use a caller-generated nonce as the occurrence key.
 *
 * A standalone INSERT commits the unique claim before any replay is read.
 * No update, expiry, lease takeover, cascade deletion, or provider call.
 * Replays use the same receipt, not a second reservation.
 */
function validateIntent(req: PayloadRequest, input: unknown) {
  const validated = intent.safeParse(input)
  if (!validated.success) throw new EditorialError(400, 'invalid_social_intent')
  if (req.transactionID != null) throw new EditorialError(409, 'unexpected_social_intent_transaction')
  return validated.data
}

type IntentQuery = Pick<PayloadRequest['payload']['db']['pool'], 'query'>

async function reserveWith(query: IntentQuery, value: z.output<typeof intent>, lock: boolean) {
  const key = [value.postId, value.locale, value.channelId, value.occurrenceKey]
  await query.query(
    `INSERT INTO insight_social_intents
      (claim_id, post_id, locale, channel_id, occurrence_key, task_id, approval_id, payload_sha256)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (post_id, locale, channel_id, occurrence_key) DO NOTHING`,
    [randomUUID(), ...key, value.taskId, value.approvalId, value.payloadSha256],
  )
  // Separate statement: under READ COMMITTED, a concurrently committed
  // unique-key winner is visible here. Uncertain transport errors propagate;
  // no provider work and no alternative claim key are attempted.
  const stored = await query.query(
    `SELECT claim_id, post_id, locale, channel_id, occurrence_key, task_id,
      approval_id, payload_sha256, created_at FROM insight_social_intents
      WHERE post_id=$1 AND locale=$2 AND channel_id=$3 AND occurrence_key=$4${lock ? ' FOR UPDATE' : ''}`, key)
  const row = stored.rows[0] as IntentRow | undefined
  if (!row) throw new EditorialError(503, 'social_intent_unavailable')
  return receipt(row, value)
}


export async function reserveSocialIntent(req: PayloadRequest, input: unknown) {
  return reserveWith(req.payload.db.pool, validateIntent(req, input), false)
}

const stagedReason = 'social_intent_awaiting_qualified_handoff'

/** Qualification-only bridge: atomically reserve and bind a BLOCKED outbox
 * placeholder. No provider payload, approved content, scheduler wake or
 * activation. A future verified handoff must replace this placeholder via a
 * separately reviewed state machine. Historical overlap fails closed.
 */
export async function bindBlockedSocialIntent(req: PayloadRequest, input: unknown) {
  const value = validateIntent(req, input)
  const client = await req.payload.db.pool.connect()
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
    const claim = await reserveWith(client, value, true)
    const linked = await client.query(
      'SELECT export_id FROM insight_social_intent_exports WHERE claim_id=$1', [claim.claimId])
    let exportId: string
    if (linked.rows.length) {
      exportId = linked.rows[0].export_id as string
      const stored = await client.query(
        'SELECT post_id, idempotency_key, body_hash, state, request, remote_post_id, remote_status, last_error, attempts FROM insight_social_exports WHERE id=$1 FOR SHARE', [exportId])
      const row = stored.rows[0]
      if (!row || row.post_id !== value.postId || row.idempotency_key !== 'intent:' + claim.claimId ||
          row.body_hash !== value.payloadSha256 || row.state !== 'blocked' ||
          row.last_error !== stagedReason || row.remote_post_id != null || row.remote_status != null ||
          row.attempts !== 0 || row.request?.postId !== value.postId ||
          row.request?.locale !== value.locale || row.request?.channelId !== value.channelId ||
          Object.keys(row.request).length !== 3)
        throw new EditorialError(409, 'social_intent_export_recovery_required')
    } else {
      // Existing records have no reviewed occurrence key. Do not silently
      // adopt one or infer absence from an unknown channel/locale.
      const prior = await client.query(
        `SELECT id FROM insight_social_exports WHERE post_id=$1
           AND (request->>'locale' IS NULL OR request->>'locale'=$2)
           AND (COALESCE(request->'channel'->>'id', request->>'channelId') IS NULL
                OR COALESCE(request->'channel'->>'id', request->>'channelId')=$3)
         LIMIT 1`, [value.postId, value.locale, value.channelId])
      if (prior.rows.length) throw new EditorialError(409, 'social_intent_existing_export_review_required')
      exportId = randomUUID()
      await client.query(
        `INSERT INTO insight_social_exports (id,post_id,idempotency_key,body_hash,state,request,last_error)
          VALUES ($1,$2,$3,$4,'blocked',$5::jsonb,$6)`,
        [exportId, value.postId, 'intent:' + claim.claimId, value.payloadSha256,
          JSON.stringify({postId:value.postId,locale:value.locale,channelId:value.channelId}), stagedReason])
      await client.query('INSERT INTO insight_social_intent_exports (claim_id,export_id) VALUES ($1,$2)',
        [claim.claimId, exportId])
    }
    await client.query('COMMIT')
    return { ...claim, exportId, exportState:'blocked' as const }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}
