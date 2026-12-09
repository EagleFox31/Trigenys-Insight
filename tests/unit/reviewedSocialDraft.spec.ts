// @vitest-environment node
import { createHash, createHmac } from 'node:crypto'
import { qualifyAuthenticatedSocialEnvelope, verifySocialReservationProof } from '@/integrations/buffer/socialHandoff'
import sharp from 'sharp'
import type { PayloadRequest } from 'payload'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BufferClient, draftInput } from '@/integrations/buffer/client'
import { observeReviewedDraft, qualifyStudioSocialEnvelope } from '@/integrations/buffer/reviewedDraft'

afterEach(()=>{ vi.unstubAllGlobals(); vi.restoreAllMocks() })
const url='https://insight.trigenys.com/media/fixture.png'
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex')
async function fixture() {
  const bytes=await sharp({create:{width:1080,height:1350,channels:3,background:'red'}}).png().toBuffer()
  const media={id:7,filename:'fixture.png',url,alt:'Reviewed banner',mimeType:'image/png',
    width:1080,height:1350,filesize:bytes.length}
  const req={payload:{findByID:vi.fn(async()=>media)}} as unknown as PayloadRequest
  const review={postId:42,locale:'fr',channelId:'fixture-channel',service:'facebook',text:'Approved text',
    mediaId:7,imageSha256:sha(bytes),imageURL:url,altText:media.alt,mimeType:media.mimeType}
  const serve=(body:Buffer=bytes,status=200,declared=body.length)=>{
    const fetcher=vi.fn(async (_url:string|URL|Request,init?:RequestInit)=>{
      expect(String(_url)).toBe(url)
      expect(init?.redirect).toBe('manual')
      return new Response(init?.method==='HEAD'?null:new Uint8Array(body),{
        status:init?.method==='HEAD'?200:status,headers:{
          'content-type':'image/png','content-length':String(init?.method==='HEAD'?media.filesize:declared)}})
    })
    vi.stubGlobal('fetch',fetcher)
    return fetcher
  }
  return {bytes,media,req,review,serve}
}
describe('review-only exact Buffer draft evidence',()=>{
  it('hashes actual bytes and the same provider payload as the existing client, no publication',async()=>{
    const f=await fixture(); const observed=f.serve()
    const a=await observeReviewedDraft(f.req,f.review)
    expect(a).toMatchObject({imageSha256:f.review.imageSha256,byteSize:f.bytes.length,
      mediaBytesObserved:true,publicationAuthorized:false,providerCallAuthorized:false})
    expect(observed.mock.calls.map(x=>x[1]?.method)).toEqual(['HEAD','GET'])
    const fake=vi.fn(async (_url:string|URL|Request,init?:RequestInit)=>{
      expect(JSON.parse(String(init?.body)).variables.input).toEqual(draftInput(
        f.review.channelId,f.review.text,url,'facebook',f.review.altText))
      return Response.json({data:{createPost:{__typename:'PostActionSuccess',post:{id:'fixture',text:f.review.text,status:'draft',channelId:f.review.channelId}}}})
    })
    await new BufferClient('fixture-key',fake).createDraft(f.review.channelId,f.review.text,url,'facebook',f.review.altText)
    expect(fake).toHaveBeenCalledTimes(1)
    const b=await observeReviewedDraft(f.req,{...f.review,text:'Different text'})
    expect(b.providerPayloadSha256).not.toBe(a.providerPayloadSha256)
  })
  it('rejects same-size changed bytes, redirects and oversized responses',async()=>{
    const f=await fixture()
    const changed=Buffer.from(f.bytes); changed[changed.length-1]^=1
    f.serve(changed)
    await expect(observeReviewedDraft(f.req,f.review)).rejects.toMatchObject({code:'reviewed_social_asset_bytes_changed'})
    f.serve(f.bytes,307)
    await expect(observeReviewedDraft(f.req,f.review)).rejects.toMatchObject({code:'reviewed_social_asset_unavailable'})
    f.serve(f.bytes,200,4*1024*1024)
    await expect(observeReviewedDraft(f.req,f.review)).rejects.toMatchObject({code:'reviewed_social_asset_size_invalid'})
  })
  it('refuses substituted URLs/alt, invalid image even with matching digest, and oversized Threads copy',async()=>{
    const f=await fixture(); const observed=f.serve()
    await expect(observeReviewedDraft(f.req,{...f.review,imageURL:'https://elsewhere.invalid/file.png'}))
      .rejects.toMatchObject({code:'reviewed_social_asset_metadata_changed'})
    expect(observed.mock.calls.map(x=>x[1]?.method)).toEqual(['HEAD'])
    await expect(observeReviewedDraft(f.req,{...f.review,altText:'Changed'}))
      .rejects.toMatchObject({code:'reviewed_social_asset_metadata_changed'})
    const bad=Buffer.alloc(f.bytes.length,0); f.serve(bad)
    await expect(observeReviewedDraft(f.req,{...f.review,imageSha256:sha(bad)}))
      .rejects.toMatchObject({code:'reviewed_social_asset_format_changed'})
    await expect(observeReviewedDraft(f.req,{...f.review,service:'threads',text:'é'.repeat(251)}))
      .rejects.toMatchObject({code:'social_threads_text_not_supported'})
  })
})

// Same independently calculated UTF-8 vector as Studio #185.
it('qualifies the shared v2 envelope and refuses substituted evidence',()=>{
  const vector={
  "reviewBody": "{\"accountId\":\"11111111-1111-4111-8111-111111111111\",\"altText\":\"Bannière approuvée\",\"channel\":\"facebook\",\"channelId\":\"fixture-channel\",\"contract\":\"insight-social-intent-review-v2\",\"documentHash\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"imageSha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"imageURL\":\"https://insight.trigenys.com/media/fixture.png\",\"locale\":\"fr\",\"mediaId\":7,\"mimeType\":\"image/png\",\"postId\":42,\"text\":\"Épreuve — texte approuvé\\nhttps://insight.trigenys.com/fr/posts/fixture\"}",
  "taskId": "22222222-2222-4222-8222-222222222222",
  "approvalId": "33333333-3333-4333-8333-333333333333",
  "contentVersionId": "44444444-4444-4444-8444-444444444444",
  "assetSetHash": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
  "contentHash": "d5eafd8db2f866c3a1a43bcb25d1bf670349e857a9d92697ead8b78a00f75972",
  "providerPayloadSha256": "ebd9b7b39c3bda865f4bd7a2e1cddf371d951ec6194ed22273c6cdba26e71094",
  "payloadSha256": "b3367818c53840d438b4289e9dcc255bed18648b741a0a585feab5a1de58d7ac"
}
  const out=qualifyStudioSocialEnvelope(vector)
  const key='fixture-social-reservation-key-only-123456'
  const now=1760000000000
  const claim={v:1,purpose:'reserve-blocked-social-intent',aud:'trigenys-insight',payloadSha256:vector.payloadSha256,
    providerPayloadSha256:vector.providerPayloadSha256,issuedAt:now,expiresAt:now+120000}
  const sign=(body:object,domain='studio-social-reservation-v1.')=>{
    const encoded=Buffer.from(JSON.stringify(body)).toString('base64url')
    return encoded+'.'+createHmac('sha256',key).update(domain+encoded).digest('hex')
  }
  const permit=sign(claim)
  expect(qualifyAuthenticatedSocialEnvelope(vector,permit,key,now)).toMatchObject({approvalAuthenticated:true,
    publicationAuthorized:false,providerCallAuthorized:false})
  expect(()=>verifySocialReservationProof(permit,key,now+120000)).toThrow('social_reservation_proof_not_current')
  expect(()=>verifySocialReservationProof(sign({...claim,expiresAt:now+120001}),key,now)).toThrow('social_reservation_proof_not_current')
  expect(()=>verifySocialReservationProof(sign({...claim,aud:'wrong'}),key,now)).toThrow('invalid_social_reservation_proof')
  expect(()=>verifySocialReservationProof(sign(claim,'studio-series-v1.'),key,now)).toThrow('invalid_social_reservation_proof')
  expect(()=>verifySocialReservationProof(permit,undefined,now)).toThrow('social_reservation_signing_unavailable')
  expect(()=>qualifyAuthenticatedSocialEnvelope(vector,sign({...claim,payloadSha256:'d'.repeat(64)}),key,now))
    .toThrow('social_reservation_proof_mismatch')
  expect(out).toMatchObject({providerPayloadSha256:vector.providerPayloadSha256,
    reservation:{postId:42,locale:'fr',channelId:'fixture-channel',occurrenceKey:'campaign:initial',
      taskId:vector.taskId,approvalId:vector.approvalId,payloadSha256:vector.payloadSha256},
    approvalAuthenticated:false,publicationAuthorized:false,providerCallAuthorized:false})
  expect(()=>qualifyStudioSocialEnvelope({...vector,reviewBody:vector.reviewBody+' '}))
    .toThrow('social_review_content_mismatch')
  expect(()=>qualifyStudioSocialEnvelope({...vector,providerPayloadSha256:'d'.repeat(64)}))
    .toThrow('social_review_provider_digest_mismatch')
  expect(()=>qualifyStudioSocialEnvelope({...vector,approvalId:'55555555-5555-4555-8555-555555555555'}))
    .toThrow('social_review_intent_digest_mismatch')
  expect(()=>qualifyStudioSocialEnvelope({...vector,assetSetHash:'d'.repeat(64)}))
    .toThrow('social_review_intent_digest_mismatch')
  expect(()=>qualifyStudioSocialEnvelope({...vector,payloadSha256:'d'.repeat(64)}))
    .toThrow('social_review_intent_digest_mismatch')
})
