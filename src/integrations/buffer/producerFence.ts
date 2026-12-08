import type { PayloadRequest } from 'payload'
import { EditorialError } from '@/automation/errors'
import { randomUUID } from 'node:crypto'
import type { SocialExport, SocialRequest } from './store'

type Pool = PayloadRequest['payload']['db']['pool']
type Client = Awaited<ReturnType<Pool['connect']>>

// Same lock identity as processBufferOutbox and legacy schedule/update/cancel.
// No provider or media network IO inside this helper.
export async function withSocialProducerTransaction<T>(
  req:PayloadRequest, wait:boolean, work:(client:Client)=>Promise<T>,
):Promise<T> {
  if(req.transactionID != null) throw new EditorialError(409,'unexpected_social_intent_transaction')
  const client=await req.payload.db.pool.connect()
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
    await client.query("SET LOCAL lock_timeout = '5s'")
    if(wait) await client.query('SELECT pg_advisory_xact_lock(946321, 2)')
    else {
      const result=await client.query('SELECT pg_try_advisory_xact_lock(946321, 2) AS locked')
      if(!result.rows[0]?.locked) throw new EditorialError(409,'buffer_worker_busy_retry')
    }
    const result=await work(client)
    await client.query('COMMIT')
    return result
  } catch(error) {
    await client.query('ROLLBACK')
    throw error
  } finally {client.release()}
}

type Query = Pick<Pool,'query'>
export async function assertNoManagedSocialIntent(query:Query,postId:number,locale:'fr'|'en',channelId:string) {
  const claimed=await query.query(
    'SELECT claim_id FROM insight_social_intents WHERE post_id=$1 AND locale=$2 AND channel_id=$3 LIMIT 1',
    [postId,locale,channelId])
  if(claimed.rows.length) throw new EditorialError(409,'social_intent_managed_scope')
}

// Internal legacy API enqueue. Exact replay retains the historical row;
 // a new key cannot circumvent an already reserved scope. The check and insert
// are in the same transaction as the common producer lock.
export async function enqueueLegacySocialDraft(req:PayloadRequest, request:SocialRequest,
  idempotencyKey:string, fingerprint:string):Promise<SocialExport> {
  if(!request.channel || request.channel.id!==request.channelId ||
      idempotencyKey.startsWith('intent:'))
    throw new EditorialError(409,'social_intent_invalid_legacy_identity')
  return withSocialProducerTransaction(req,false,async client=>{
    const existing=await client.query('SELECT * FROM insight_social_exports WHERE idempotency_key=$1',[idempotencyKey])
    if(existing.rows.length) {
      const row=existing.rows[0] as SocialExport
      if(row.body_hash!==fingerprint) throw new EditorialError(409,'social_idempotency_conflict')
      return row
    }
    await assertNoManagedSocialIntent(client,request.postId,request.locale,request.channel!.id)
    const inserted=await client.query(
      `INSERT INTO insight_social_exports (id,post_id,idempotency_key,body_hash,state,request)
       VALUES ($1,$2,$3,$4,'pending-draft',$5::jsonb) RETURNING *`,
      [randomUUID(),request.postId,idempotencyKey,fingerprint,JSON.stringify(request)])
    if(inserted.rows.length!==1) throw new EditorialError(503,'social_export_unavailable')
    return inserted.rows[0] as SocialExport
  })
}
