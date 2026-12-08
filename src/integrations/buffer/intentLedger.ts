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
export async function reserveSocialIntent(req: PayloadRequest, input: unknown) {
  const validated = intent.safeParse(input)
  if (!validated.success) throw new EditorialError(400, 'invalid_social_intent')
  if (req.transactionID != null) throw new EditorialError(409, 'unexpected_social_intent_transaction')
  const value = validated.data
  const key = [value.postId, value.locale, value.channelId, value.occurrenceKey]
  const pool = req.payload.db.pool
  await pool.query(
    `INSERT INTO insight_social_intents
      (claim_id, post_id, locale, channel_id, occurrence_key, task_id, approval_id, payload_sha256)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (post_id, locale, channel_id, occurrence_key) DO NOTHING`,
    [randomUUID(), ...key, value.taskId, value.approvalId, value.payloadSha256],
  )
  // Separate statement: under READ COMMITTED, a concurrently committed
  // unique-key winner is visible here. Uncertain transport errors propagate;
  // no provider work and no alternative claim key are attempted.
  const stored = await pool.query(
    `SELECT claim_id, post_id, locale, channel_id, occurrence_key, task_id,
      approval_id, payload_sha256, created_at FROM insight_social_intents
      WHERE post_id=$1 AND locale=$2 AND channel_id=$3 AND occurrence_key=$4`, key)
  const row = stored.rows[0] as IntentRow | undefined
  if (!row) throw new EditorialError(503, 'social_intent_unavailable')
  return receipt(row, value)
}
