import { editorialOSEndpoint } from '@/endpoints/editorialOS'
// @vitest-environment node
import { createHmac, createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import sharp from 'sharp'
import { acceptBlockedSocialHandoff } from '@/integrations/buffer/socialHandoff'
import { draftInput } from '@/integrations/buffer/client'
import { enqueueLegacySocialDraft } from '@/integrations/buffer/producerFence'
import { reserveSocialIntent, bindBlockedSocialIntent } from '@/integrations/buffer/intentLedger'
import { migrations } from '@/migrations/index'
import { intentLedgerDDL, intentLedgerRollbackDDL } from '@/migrations/20261208_090000_social_intents'
import { postgresAdapter } from '@payloadcms/db-postgres'
import { buildConfig, createLocalReq, getPayload, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readRevisionManifest } from '@/automation/revisionManifest'
import { publishDocumentInTransaction } from '@/automation/revisionPublication'
import { publishReviewedRevision } from '@/automation/reviewedPublication'
import { refreshCommittedPublication } from '@/collections/Posts/hooks/revalidatePost'

vi.mock('@/collections/Posts/hooks/revalidatePost', () => ({ refreshCommittedPublication: vi.fn(async () => {}) }))

// Intentionally separate from the real application config and credentials.
// Run only on an explicitly named disposable loopback DB in CI. No plugins,
// notifications, cache revalidation, media storage or external credentials.
const dbURL = process.env.INSIGHT_REVISION_LAB_DATABASE_URL
const lab = dbURL ? new URL(dbURL) : null
if (lab && (lab.hostname !== '127.0.0.1' || lab.pathname !== '/insight_revision_lab'))
  throw new Error('Revision lab requires disposable loopback insight_revision_lab database')
let payload: Payload
const content = (text: string) => ({ root: { type: 'root', version: 1, direction: null, format: '', indent: 0,
  children: [{ type: 'paragraph', version: 1, children: [{ type: 'text', version: 1, text }] }] } })

async function seed() {
  const post = await payload.create({ collection: 'posts', draft: true, locale: 'fr',
    data: { title: 'Titre', excerpt: 'Résumé', slug: 'lab-' + crypto.randomUUID(), content: content('Texte approuvé') } as never })
  await payload.update({ collection: 'posts', id: post.id, draft: true, locale: 'en',
    data: { title: 'Title', excerpt: 'Summary', content: content('Approved text') } as never })
  return post.id
}

async function transaction(action: (req: PayloadRequest) => Promise<void>) {
  const req = await createLocalReq({}, payload)
  const id = await payload.db.beginTransaction({ isolationLevel: 'serializable' })
  if (id == null) throw new Error('Transactions required')
  req.transactionID = id
  try {
    await action(req)
    await payload.db.commitTransaction(id)
  } catch (error) {
    await payload.db.rollbackTransaction(id)
    throw error
  }
}

describe.skipIf(!lab)('revision publication qualification — Payload/PostgreSQL', () => {
  beforeAll(async () => {
    if (!dbURL) throw new Error('Missing isolated lab database')
    // Minimal schema matching localized Post fields. Actual production hooks,
    // relationship graphs and migrations remain a separate qualification.
    payload = await getPayload({ config: buildConfig({
      secret: 'isolated-revision-lab-not-a-production-secret',
      db: postgresAdapter({ pool: { connectionString: dbURL, max: 5 }, push: true,
        transactionOptions: { isolationLevel: 'serializable' } }),
      localization: { locales: ['fr', 'en'], defaultLocale: 'fr', fallback: false },
      collections: [{
        slug: 'posts',
        fields: [
          { name: 'title', type: 'text', localized: true, required: true },
          { name: 'excerpt', type: 'text', localized: true },
          { name: 'slug', type: 'text', required: true },
          { name: 'content', type: 'json', localized: true, required: true },
        ],
        versions: { drafts: { schedulePublish: true }, maxPerDoc: 50 },
      }],
    }) })
  }, 60000)
  afterAll(async () => { if (payload) await payload.destroy() })

  it('publishes the matching bilingual document inside a transaction', async () => {
    const postId = await seed()
    const req = await createLocalReq({}, payload)
    const expected = await readRevisionManifest(req, { postId, version: 'latest' })
    await transaction(async tx => {
      expect(await publishDocumentInTransaction(tx, { postId, expectedDocumentHash: expected.documentHash }))
        .toMatchObject({ status: 'candidate_verified' })
    })
    expect((await readRevisionManifest(req, { postId, version: 'published' })).documentHash).toBe(expected.documentHash)
  })

  it('refuses an edit after approval and rolls back a successful candidate if the outer transaction fails', async () => {
    const postId = await seed()
    const req = await createLocalReq({}, payload)
    const first = await readRevisionManifest(req, { postId, version: 'latest' })
    await payload.update({ collection: 'posts', id: postId, locale: 'en', draft: true, data: { title: 'Edited title' } })
    await expect(transaction(tx => publishDocumentInTransaction(tx, { postId, expectedDocumentHash: first.documentHash }).then(() => {})))
      .rejects.toMatchObject({ code: 'approved_document_changed' })
    const current = await readRevisionManifest(req, { postId, version: 'latest' })
    await expect(transaction(async tx => {
      await publishDocumentInTransaction(tx, { postId, expectedDocumentHash: current.documentHash })
      throw new Error('forced rollback')
    })).rejects.toThrow('forced rollback')
    expect((await readRevisionManifest(req, { postId, version: 'latest' })).status).toBe('draft')
    await expect(readRevisionManifest(req, { postId, version: 'published' })).rejects.toThrow()
  })

  it('does not silently publish an edited English draft between the check and write', async () => {
    const postId = await seed()
    const req = await createLocalReq({}, payload)
    const expected = await readRevisionManifest(req, { postId, version: 'latest' })
    const originalUpdate = payload.update.bind(payload)
    let injected = false
    const update = vi.spyOn(payload, 'update')
    update.mockImplementation((async (args: Parameters<typeof payload.update>[0]) => {
      if (!injected) {
        injected = true
        await originalUpdate({ collection: 'posts', id: postId, locale: 'en', draft: true, data: { title: 'Concurrent edit' } })
      }
      return originalUpdate(args)
    }) as typeof payload.update)
    let rejected = false
    try {
      await transaction(tx => publishDocumentInTransaction(tx, { postId, expectedDocumentHash: expected.documentHash }).then(() => {}))
    } catch { rejected = true }
    finally { update.mockRestore() }
    expect(injected).toBe(true)
    // Reject or publish only the approved snapshot. Never accept the changed
    // document as the approved revision. The outcome is characterized by CI.
    if (rejected) {
      expect((await readRevisionManifest(req, { postId, version: 'latest' })).status).toBe('draft')
      await expect(readRevisionManifest(req, { postId, version: 'published' })).rejects.toThrow()
    } else {
      expect((await readRevisionManifest(req, { postId, version: 'published' })).documentHash).toBe(expected.documentHash)
    }
  }, 30000)
  it('executes a signed Studio handoff and reconciles replay on committed public state', async () => {
    const postId = await seed()
    const req = await createLocalReq({}, payload)
    const expected = await readRevisionManifest(req, { postId, version: 'latest' })
    const key = 'fixture-series-permit-lab-fixture-key-123456'
    const now = Date.now()
    const grant = { v: 1, postId, documentHash: expected.documentHash,
      approvalId: '11111111-1111-4111-8111-111111111111',
      taskId: '22222222-2222-4222-8222-222222222222',
      productionKey: 'series:insight:lab:1:intro', publishAt: now - 1000, issuedAt: now, expiresAt: now + 120000 }
    const sign = (claim: object) => {
      const encoded = Buffer.from(JSON.stringify(claim)).toString('base64url')
      return encoded + '.' + createHmac('sha256', key).update('studio-series-v1.' + encoded).digest('hex')
    }
    vi.stubEnv('INSIGHT_SERIES_PERMIT_SECRET', key)
    try {
      await expect(publishReviewedRevision(req, sign({ ...grant, documentHash: '0'.repeat(64) })))
        .rejects.toMatchObject({ code: 'approved_document_changed' })
      expect(refreshCommittedPublication).not.toHaveBeenCalled()
      expect((await readRevisionManifest(req, { postId, version: 'latest' })).status).toBe('draft')
      const first = await publishReviewedRevision(req, sign(grant))
      expect(first).toMatchObject({ status: 'PUBLISHED', changed: true, documentHash: expected.documentHash, refreshPending: false })
      expect((await readRevisionManifest(req, { postId, version: 'published' })).documentHash).toBe(expected.documentHash)
      expect(await publishReviewedRevision(req, sign(grant))).toMatchObject({ status: 'PUBLISHED', changed: false })
      expect(refreshCommittedPublication).toHaveBeenCalledTimes(2)
    } finally { vi.unstubAllEnvs() }
  })

  it('reconciles the observed historical journal without replaying historical data migrations',()=>{
    // Names observed in the production READ ONLY transaction on 2026-12-08.
    // No production connection, journal mutation or simulated migration success.
    const applied=[
      '20260909_073929','20260909_075327','20260909_075411','20260910_202858_add_media_prefix',
      '20261011_232139_add_post_answer_fields','20261011_232733_add_author_public_profile',
      '20261014_121500_add_mcp_oauth','20261015_161000_repair_article_translations',
      '20261015_162000_archive_ecommerce_duplicate','20261015_224500_add_buffer_outbox',
      '20261016_000500_refresh_linkedin_drafts','20261016_062000_add_linkedin_hashtags',
      '20261016_185500_recreate_agenstudio_drafts','20261016_230000_bind_agenstudio_linkedin_channel',
      '20261029_104000_enable_post_trash','20261030_093000_retire_categories','20261101_160000_article_views',
    ]
    const registered=migrations.map(m=>m.name)
    expect(new Set(registered).size).toBe(registered.length)
    expect(registered.slice(0,applied.length)).toEqual(applied)
    expect(registered.filter(name=>!applied.includes(name))).toEqual([
      '20261206_150000_revision_pins','20261208_090000_social_intents',
    ])
    // This proves registry continuity, not execution of Payload's migrator.
  })

  describe('durable social intent reservations (no provider calls)', () => {
    beforeAll(async () => {
      // DDL reproduced from historical 20261015_224500 migration, minus its
      // bootstrap seed and secondary indexes. No actual provider or scheduler.
      await payload.db.pool.query(`CREATE TABLE insight_social_exports (
        id uuid PRIMARY KEY, post_id integer NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
        idempotency_key varchar(200) NOT NULL UNIQUE, body_hash varchar(64) NOT NULL,
        state varchar(30) NOT NULL, request jsonb NOT NULL, remote_post_id text UNIQUE, remote_status text,
        last_error text, attempts integer NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now()), created_at timestamptz NOT NULL DEFAULT now()
      )`)
      // Run the exact candidate DDL over a populated historical outbox.
      // Compare all columns, not just row count. No production data.
      const postId=await seed()
      const historicalId=randomUUID()
      await payload.db.pool.query(
        `INSERT INTO insight_social_exports(id,post_id,idempotency_key,body_hash,state,request,remote_post_id,remote_status,attempts)
          VALUES ($1,$2,$3,$4,'scheduled',$5::jsonb,$6,'scheduled',2)`,
        [historicalId,postId,'migration-fixture:'+historicalId,'f'.repeat(64),JSON.stringify({postId,locale:'fr',channelId:'historic-fixture'}),'remote-fixture:'+historicalId])
      const before=(await payload.db.pool.query('SELECT * FROM insight_social_exports ORDER BY id')).rows
      const client=await payload.db.pool.connect()
      try {
        await client.query('BEGIN')
        await client.query(intentLedgerDDL)
        await client.query('COMMIT')
        expect((await client.query('SELECT * FROM insight_social_exports ORDER BY id')).rows).toEqual(before)
        expect((await client.query('SELECT count(*)::int AS n FROM insight_social_intents')).rows[0].n).toBe(0)
        expect((await client.query('SELECT count(*)::int AS n FROM insight_social_intent_exports')).rows[0].n).toBe(0)
        await client.query('BEGIN')
        await client.query(intentLedgerRollbackDDL)
        await client.query('COMMIT')
        expect((await client.query("SELECT to_regclass('insight_social_intents') AS claims, to_regclass('insight_social_intent_exports') AS links")).rows[0])
          .toEqual({claims:null,links:null})
        expect((await client.query('SELECT * FROM insight_social_exports ORDER BY id')).rows).toEqual(before)
        await client.query('BEGIN')
        await client.query(intentLedgerDDL)
        await client.query('COMMIT')
        expect((await client.query('SELECT * FROM insight_social_exports ORDER BY id')).rows).toEqual(before)
      }catch(error){await client.query('ROLLBACK');throw error}
      finally{client.release()}
    })
    const approved = (postId: number) => ({
      postId, locale: 'fr' as const, channelId: 'fixture-channel',
      occurrenceKey: 'campaign:lab:initial',
      taskId: randomUUID(), approvalId: randomUUID(), payloadSha256: 'a'.repeat(64),
    })
    it('concurrent identical reservations produce exactly one durable receipt', async () => {
      const postId = await seed()
      const input = approved(postId)
      const receipts = await Promise.all(Array.from({ length: 12 }, async () =>
        reserveSocialIntent(await createLocalReq({}, payload), input)))
      expect(new Set(receipts.map(r => r.claimId)).size).toBe(1)
      expect(receipts.every(r => r.state === 'reserved' && !r.publicationAuthorized && !r.providerCallAuthorized)).toBe(true)
      const count = await payload.db.pool.query('SELECT count(*)::int AS n FROM insight_social_intents WHERE post_id=$1', [postId])
      expect(count.rows[0].n).toBe(1)
      expect(await reserveSocialIntent(await createLocalReq({}, payload), input)).toEqual(receipts[0])
    })
    it('conflicting concurrent payloads cannot replace the winning claim', async () => {
      const postId = await seed()
      const input = approved(postId)
      const req = await createLocalReq({}, payload)
      const outcomes = await Promise.allSettled([
        reserveSocialIntent(req, input),
        reserveSocialIntent(req, { ...input, payloadSha256: 'b'.repeat(64) }),
      ])
      expect(outcomes.filter(x => x.status === 'fulfilled')).toHaveLength(1)
      expect(outcomes.filter(x => x.status === 'rejected')).toHaveLength(1)
      const winner = outcomes.find(x => x.status === 'fulfilled')
      const loser = outcomes.find(x => x.status === 'rejected')
      expect(loser).toMatchObject({ reason: { code: 'social_intent_conflict' } })
      if (winner?.status !== 'fulfilled') throw Error('missing winner')
      await expect(reserveSocialIntent(req, { ...input, payloadSha256: winner.value.payloadSha256, approvalId: randomUUID() }))
        .rejects.toMatchObject({ code: 'social_intent_conflict' })
      await expect(reserveSocialIntent(req, { ...input, payloadSha256: winner.value.payloadSha256, taskId: randomUUID() }))
        .rejects.toMatchObject({ code: 'social_intent_conflict' })
      expect(await reserveSocialIntent(req, { ...input, payloadSha256: winner.value.payloadSha256 })).toEqual(winner.value)
    })
    it('separates reviewed occurrences, locales and exact channel identities', async () => {
      const input = approved(await seed())
      const req = await createLocalReq({}, payload)
      const receipts = await Promise.all([input, { ...input, locale: 'en' },
        { ...input, channelId: 'other-channel' }, { ...input, occurrenceKey: 'campaign:lab:followup' }]
        .map(row => reserveSocialIntent(req, row)))
      expect(new Set(receipts.map(r => r.claimId)).size).toBe(4)
      await expect(reserveSocialIntent(req, { ...input, occurrenceKey: '' })).rejects.toMatchObject({ code: 'invalid_social_intent' })
      await expect(reserveSocialIntent(req, { ...input, extra: true })).rejects.toMatchObject({ code: 'invalid_social_intent' })
      await expect(reserveSocialIntent({ ...req, transactionID: 'fixture-transaction' } as PayloadRequest, input))
        .rejects.toMatchObject({ code: 'unexpected_social_intent_transaction' })
    })
    it('retains the claim and refuses destructive rollback after source removal', async () => {
      const postId = await seed()
      const req = await createLocalReq({}, payload)
      const input = approved(postId)
      const first = await reserveSocialIntent(req, input)
      await payload.delete({ collection: 'posts', id: postId })
      expect(await reserveSocialIntent(req, input)).toEqual(first)
      const client = await payload.db.pool.connect()
      try {
        await client.query('BEGIN')
        await expect(client.query(intentLedgerRollbackDDL)).rejects.toThrow('Refusing to erase retained social publication intent claims')
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
      expect(await reserveSocialIntent(req, input)).toEqual(first)
    })
    it('binds concurrent requests to exactly one blocked existing-outbox row', async () => {
      const input = approved(await seed())
      const receipts = await Promise.all(Array.from({length:12}, async () =>
        bindBlockedSocialIntent(await createLocalReq({},payload), input)))
      expect(new Set(receipts.map(r=>r.claimId)).size).toBe(1)
      expect(new Set(receipts.map(r=>r.exportId)).size).toBe(1)
      expect(receipts.every(r=>r.exportState==='blocked'&&!r.providerCallAuthorized)).toBe(true)
      const rows = await payload.db.pool.query('SELECT * FROM insight_social_exports WHERE post_id=$1',[input.postId])
      expect(rows.rows).toHaveLength(1)
      expect(rows.rows[0]).toMatchObject({state:'blocked', attempts:0, remote_post_id:null, remote_status:null,
        request:{postId:input.postId,locale:input.locale,channelId:input.channelId}})
      expect(rows.rows[0].request).not.toHaveProperty('text')
      expect(await bindBlockedSocialIntent(await createLocalReq({},payload),input)).toEqual(receipts[0])
    })
    it('rolls back a newly reserved claim if insertion of the outbox fails', async () => {
      const input = approved(await seed())
      await payload.delete({collection:'posts',id:input.postId})
      await expect(bindBlockedSocialIntent(await createLocalReq({},payload),input)).rejects.toThrow()
      const rows = await payload.db.pool.query('SELECT claim_id FROM insight_social_intents WHERE post_id=$1',[input.postId])
      expect(rows.rows).toHaveLength(0)
    })
    it('does not adopt or duplicate a legacy export with unknown occurrence', async () => {
      const input = approved(await seed())
      await payload.db.pool.query(`INSERT INTO insight_social_exports (id,post_id,idempotency_key,body_hash,state,request)
        VALUES ($1,$2,$3,$4,'failed',$5::jsonb)`,[randomUUID(),input.postId,randomUUID(),'c'.repeat(64),
        JSON.stringify({postId:input.postId,locale:input.locale})])
      await expect(bindBlockedSocialIntent(await createLocalReq({},payload),input))
        .rejects.toMatchObject({code:'social_intent_existing_export_review_required'})
      expect((await payload.db.pool.query('SELECT claim_id FROM insight_social_intents WHERE post_id=$1',[input.postId])).rows).toHaveLength(0)
    })
    it('keeps link evidence after the outbox cascades away; replay cannot create another export', async () => {
      const input=approved(await seed())
      const req=await createLocalReq({},payload)
      const first=await bindBlockedSocialIntent(req,input)
      await payload.delete({collection:'posts',id:input.postId})
      expect((await payload.db.pool.query('SELECT export_id FROM insight_social_intent_exports WHERE claim_id=$1',[first.claimId])).rows[0].export_id).toBe(first.exportId)
      await expect(bindBlockedSocialIntent(req,input)).rejects.toMatchObject({code:'social_intent_export_recovery_required'})
      expect((await payload.db.pool.query('SELECT id FROM insight_social_exports WHERE post_id=$1',[input.postId])).rows).toHaveLength(0)
    })

    it('fences legacy enqueue after a managed reservation and preserves unrelated exact replay',async()=>{
      const input=approved(await seed())
      const req=await createLocalReq({},payload)
      const request={postId:input.postId,locale:input.locale,channelId:input.channelId,
        channel:{id:input.channelId,service:'linkedin',name:'Fixture',organizationId:'fixture'},text:'Fixture'}
      await bindBlockedSocialIntent(req,input)
      await expect(enqueueLegacySocialDraft(req,request,'legacy:'+randomUUID(),'c'.repeat(64)))
        .rejects.toMatchObject({code:'social_intent_managed_scope'})
      const other={...request,locale:'en' as const}
      const key='legacy:'+randomUUID()
      const first=await enqueueLegacySocialDraft(req,other,key,'d'.repeat(64))
      expect(await enqueueLegacySocialDraft(req,other,key,'d'.repeat(64))).toEqual(first)
      await expect(enqueueLegacySocialDraft(req,other,key,'e'.repeat(64)))
        .rejects.toMatchObject({code:'social_idempotency_conflict'})
      await expect(enqueueLegacySocialDraft(req,other,'intent:'+randomUUID(),'d'.repeat(64)))
        .rejects.toMatchObject({code:'social_intent_invalid_legacy_identity'})
      const count=await payload.db.pool.query('SELECT count(*)::int AS n FROM insight_social_exports WHERE post_id=$1',[input.postId])
      expect(count.rows[0].n).toBe(2)
    })
    it('rejects managed binding when legacy enqueue already committed',async()=>{
      const input=approved(await seed())
      const req=await createLocalReq({},payload)
      const request={postId:input.postId,locale:input.locale,channelId:input.channelId,
        channel:{id:input.channelId,service:'linkedin',name:'Fixture',organizationId:'fixture'},text:'Fixture'}
      const legacy=await enqueueLegacySocialDraft(req,request,'legacy:'+randomUUID(),'c'.repeat(64))
      await expect(bindBlockedSocialIntent(req,input)).rejects.toMatchObject({code:'social_intent_existing_export_review_required'})
      const rows=await payload.db.pool.query('SELECT id FROM insight_social_exports WHERE post_id=$1',[input.postId])
      expect(rows.rows).toEqual([{id:legacy.id}])
    })
    it('does not enqueue through the legacy path while the existing worker lock is held',async()=>{
      const input=approved(await seed())
      const req=await createLocalReq({},payload)
      const lock=await payload.db.pool.connect()
      try {
        await lock.query('BEGIN')
        await lock.query('SELECT pg_advisory_xact_lock(946321,2)')
        await expect(enqueueLegacySocialDraft(req,{postId:input.postId,locale:input.locale,channelId:input.channelId,
          channel:{id:input.channelId,service:'linkedin',name:'Fixture',organizationId:'fixture'},text:'Fixture'},
          'legacy:'+randomUUID(),'c'.repeat(64))).rejects.toMatchObject({code:'buffer_worker_busy_retry'})
        expect((await lock.query('SELECT id FROM insight_social_exports WHERE post_id=$1',[input.postId])).rows).toHaveLength(0)
      }finally{await lock.query('ROLLBACK');lock.release()}
    })

    it('authenticates a reviewed public article and exact media, then binds only a blocked export',async()=>{
      const postId=await seed()
      const req=await createLocalReq({},payload)
      const draft=await readRevisionManifest(req,{postId,version:'latest'})
      await transaction(tx=>publishDocumentInTransaction(tx,{postId,expectedDocumentHash:draft.documentHash}).then(()=>{}))
      const published=await readRevisionManifest(req,{postId,version:'published'})
      const bytes=await sharp({create:{width:1080,height:1350,channels:3,background:'red'}}).png().toBuffer()
      const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex')
      const canonical=(value:unknown):string=>{
        if(value===null||typeof value!=='object')return JSON.stringify(value)??'null'
        if(Array.isArray(value))return '['+value.map(canonical).join(',')+']'
        return '{'+Object.entries(value as Record<string,unknown>).sort(([a],[b])=>a<b?-1:a>b?1:0)
          .map(([k,v])=>JSON.stringify(k)+':'+canonical(v)).join(',')+'}'
      }
      const media={id:7,filename:'fixture.png',url:'https://insight.trigenys.com/media/fixture.png',
        alt:'Fixture banner',mimeType:'image/png',width:1080,height:1350,filesize:bytes.length}
      const reviewedDocument={contract:'insight-social-intent-review-v2',postId,locale:'fr',accountId:randomUUID(),
        channelId:'fixture-channel',channel:'linkedin',documentHash:published.documentHash,text:'Approved fixture text',
        mediaId:media.id,imageSha256:hash(bytes),imageURL:media.url,altText:media.alt,mimeType:media.mimeType}
      const reviewBody=JSON.stringify(reviewedDocument)
      const binding={taskId:randomUUID(),approvalId:randomUUID(),contentVersionId:randomUUID(),
        contentHash:hash(reviewBody),assetSetHash:hash('[]')}
      const providerPayloadSha256=hash(canonical({algorithm:'insight-buffer-draft-v1-sha256',postId,locale:'fr',
        mediaId:media.id,imageSha256:reviewedDocument.imageSha256,
        providerInput:draftInput(reviewedDocument.channelId,reviewedDocument.text,media.url,'linkedin',media.alt)}))
      const payloadSha256=hash(canonical({algorithm:'insight-social-intent-v2-sha256',postId,locale:'fr',
        channelId:reviewedDocument.channelId,occurrenceKey:'campaign:initial',...binding,providerPayloadSha256,reviewedDocument}))
      const envelope={reviewBody,...binding,providerPayloadSha256,payloadSha256}
      const key='isolated-social-reservation-lab-key-123456'
      const now=Date.now()
      const claim={v:1,purpose:'reserve-blocked-social-intent',aud:'trigenys-insight',
        payloadSha256,providerPayloadSha256,issuedAt:now,expiresAt:now+120000}
      const encoded=Buffer.from(JSON.stringify(claim)).toString('base64url')
      const permit=encoded+'.'+createHmac('sha256',key).update('studio-social-reservation-v1.'+encoded).digest('hex')
      const original=payload.findByID.bind(payload)
      const find=vi.spyOn(payload,'findByID')
      find.mockImplementation((async(args:Parameters<typeof payload.findByID>[0])=>{
        if(args.collection==='media')return media
        return original(args)
      }) as typeof payload.findByID)
      const fetcher=vi.fn(async(url:string|URL|Request,init?:RequestInit)=>{
        expect(String(url)).toBe(media.url)
        return new Response(init?.method==='HEAD'?null:new Uint8Array(bytes),
          {headers:{'content-type':media.mimeType,'content-length':String(bytes.length)}})
      })
      const networkFetch=globalThis.fetch.bind(globalThis)
      vi.stubGlobal('fetch',fetcher)
      try {
        await expect(acceptBlockedSocialHandoff(req,envelope,permit,'wrong-key-fixture-12345678901234567890'))
          .rejects.toMatchObject({code:'invalid_social_reservation_proof'})
        expect(fetcher).not.toHaveBeenCalled()
        const first=await acceptBlockedSocialHandoff(req,envelope,permit,key)
        expect(first).toMatchObject({exportState:'blocked',approvalAuthenticated:true,mediaBytesObserved:true,
          publicRevisionObserved:true,publicationAuthorized:false,providerCallAuthorized:false})
        expect(await acceptBlockedSocialHandoff(req,envelope,permit,key)).toEqual(first)
        const rows=await payload.db.pool.query('SELECT state,attempts,remote_post_id FROM insight_social_exports WHERE post_id=$1',[postId])
        expect(rows.rows).toEqual([{state:'blocked',attempts:0,remote_post_id:null}])
        expect(fetcher.mock.calls.map(x=>x[1]?.method)).toEqual(['HEAD','GET','HEAD','GET'])
        // Invoke the existing Payload REST handler with its actual parser,
        // verifier and disposable database; media fetch remains simulated.
        const call=(authorization:string,body:unknown)=>{
          const request=new Request('https://insight.example/api/editorial-os',{
            method:'POST',headers:{authorization,'content-type':'application/json'},
            body:JSON.stringify(body)})
          return editorialOSEndpoint.handler(Object.assign(Object.create(req),{
            headers:request.headers,body:request.body,
          }))
        }
        const body={operation:'reserve-blocked-social-intent',envelope}
        vi.stubEnv('INSIGHT_SOCIAL_RESERVATION_ENABLED','false')
        vi.stubEnv('INSIGHT_SOCIAL_RESERVATION_SECRET',key)
        try {
          expect((await call('StudioReservation '+permit,body)).status).toBe(503)
          vi.stubEnv('INSIGHT_SOCIAL_RESERVATION_ENABLED','true')
          vi.stubEnv('INSIGHT_SERIES_PERMIT_SECRET',key)
          expect((await call('StudioReservation '+permit,body)).status).toBe(503)
          vi.stubEnv('INSIGHT_SERIES_PERMIT_SECRET','different-series-fixture-key-123456')
          expect((await call('StudioReservation '+permit+'x',body)).status).toBe(403)
          expect((await call('StudioReservation '+permit,{operation:'publish-reviewed-revision',permit})).status).toBe(400)
          expect((await call('StudioReservation '+permit,{...body,extra:'x'.repeat(33000)})).status).toBe(413)
          vi.stubEnv('INSIGHT_STUDIO_INVENTORY_TOKEN_SHA256',hash('inventory-fixture'))
          expect((await call('Bearer inventory-fixture',body)).status).toBe(400)
          expect(fetcher).toHaveBeenCalledTimes(4)
          const response=await call('StudioReservation '+permit,body)
          expect(response.status).toBe(200)
          expect(response.headers.get('cache-control')).toBe('no-store')
          expect(await response.json()).toEqual({ok:true,...first})
          expect(fetcher).toHaveBeenCalledTimes(6)
          // Stored-only inventory exposes the reservation scope, not a
          // fabricated provider channel, remote receipt or approval.
          const inventory=await call('Bearer inventory-fixture',{
            operation:'buffer-list-posts',postId,page:1,limit:100,refresh:false})
          expect(inventory.status).toBe(200)
          const page=await inventory.json()
          expect(page.totalDocs).toBe(1)
          expect(page.docs).toEqual([expect.objectContaining({
            id:first.exportId,postId,locale:'fr',channelId:reviewedDocument.channelId,
            channel:null,state:'blocked',bufferPostId:null,bufferStatus:null,
            text:null,sourceURL:null,attempts:0})])
          // Exercise the unfiltered query as well; its placeholders have a
          // different numbering. Both calls must remain stored-only.
          const allInventory=await call('Bearer inventory-fixture',{
            operation:'buffer-list-posts',page:1,limit:100,refresh:false})
          expect(allInventory.status).toBe(200)
          const allPage=await allInventory.json()
          expect(allPage.docs).toEqual(expect.arrayContaining([
            expect.objectContaining({id:first.exportId,channelId:reviewedDocument.channelId,state:'blocked'})]))
          expect(fetcher).toHaveBeenCalledTimes(6)
          // Real TCP loopback, existing REST handler and disposable PostgreSQL.
          // Never forward to the real host, never use production credentials.
          const server=createServer(async(incoming,outgoing)=>{
            try{
              if(incoming.method!=='POST'||incoming.url!=='/api/editorial-os'){
                outgoing.writeHead(404).end();return
              }
              const chunks:Buffer[]=[]
              let count=0
              for await(const part of incoming){
                const chunk=Buffer.from(part)
                count+=chunk.length
                if(count>32768){outgoing.writeHead(413).end();return}
                chunks.push(chunk)
              }
              const response=await call(String(incoming.headers.authorization??''),JSON.parse(Buffer.concat(chunks).toString('utf8')))
              outgoing.writeHead(response.status,Object.fromEntries(response.headers.entries()))
              outgoing.end(await response.text())
            }catch{outgoing.writeHead(500).end()}
          })
          await new Promise<void>((resolve,reject)=>{
            server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve())
          })
          try{
            const port=(server.address() as AddressInfo).port
            const endpoint='http://127.0.0.1:'+port+'/api/editorial-os'
            const request=()=>networkFetch(endpoint,{method:'POST',redirect:'error',
              signal:AbortSignal.timeout(15000),headers:{authorization:'StudioReservation '+permit,'content-type':'application/json'},
              body:JSON.stringify(body)})
            const result=await request()
            expect(result.status).toBe(200)
            expect(await result.json()).toEqual({ok:true,...first})
            // Simulate caller discarding the committed response, then explicitly
            // reconcile the same signed intent; no automatic retry mechanism.
            const lost=await request()
            expect(lost.status).toBe(200)
            await lost.body?.cancel()
            const reconciled=await request()
            expect(await reconciled.json()).toEqual({ok:true,...first})
            expect(fetcher.mock.calls.map(x=>x[1]?.method)).toEqual(Array.from({length:6},()=>['HEAD','GET']).flat())
          }finally{
            server.closeAllConnections()
            await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()))
          }
          expect((await payload.db.pool.query('SELECT state,attempts,remote_post_id FROM insight_social_exports WHERE post_id=$1',[postId])).rows)
            .toEqual([{state:'blocked',attempts:0,remote_post_id:null}])
        }finally{vi.unstubAllEnvs()}
      }finally{find.mockRestore();vi.unstubAllGlobals()}
    })
    it('rolls back reservation and export if freshness fails before commit',async()=>{
      const input=approved(await seed())
      const req=await createLocalReq({},payload)
      let checks=0
      await expect(bindBlockedSocialIntent(req,input,()=>{if(++checks===2)throw Error('expired fixture')}))
        .rejects.toThrow('expired fixture')
      expect(checks).toBe(2)
      expect((await payload.db.pool.query('SELECT claim_id FROM insight_social_intents WHERE post_id=$1',[input.postId])).rows).toHaveLength(0)
      expect((await payload.db.pool.query('SELECT id FROM insight_social_exports WHERE post_id=$1',[input.postId])).rows).toHaveLength(0)
    })

  })

})
