import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { PayloadRequest } from 'payload'
import { EditorialError } from '@/automation/errors'
import { readRevisionManifest } from '@/automation/revisionManifest'
import { qualifyStudioSocialEnvelope, observeBoundSocialEnvelope } from './reviewedDraft'
import { bindBlockedSocialIntent } from './intentLedger'

const digest=z.string().regex(/^[a-f0-9]{64}$/)
const claimSchema=z.object({
  v:z.literal(1),purpose:z.literal('reserve-blocked-social-intent'),aud:z.literal('trigenys-insight'),
  payloadSha256:digest,providerPayloadSha256:digest,
  issuedAt:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  expiresAt:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict()
export function verifySocialReservationProof(permit:string,key:string|undefined,now=Date.now()) {
  if(!key || Buffer.byteLength(key,'utf8')<32)
    throw new EditorialError(503,'social_reservation_signing_unavailable')
  const parts=permit.split('.')
  if(permit.length>4096 || parts.length!==2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) ||
      !/^[a-f0-9]{64}$/.test(parts[1]))
    throw new EditorialError(403,'invalid_social_reservation_proof')
  const expected=createHmac('sha256',key).update('studio-social-reservation-v1.'+parts[0]).digest()
  if(!timingSafeEqual(expected,Buffer.from(parts[1],'hex')))
    throw new EditorialError(403,'invalid_social_reservation_proof')
  let claim:z.output<typeof claimSchema>
  try {claim=claimSchema.parse(JSON.parse(Buffer.from(parts[0],'base64url').toString('utf8')))}
  catch {throw new EditorialError(403,'invalid_social_reservation_proof')}
  if(!Number.isSafeInteger(now) || claim.issuedAt>now+5000 || claim.expiresAt<=now ||
      claim.expiresAt<=claim.issuedAt || claim.expiresAt-claim.issuedAt>120000)
    throw new EditorialError(409,'social_reservation_proof_not_current')
  return claim
}

// Internal verification and blocked binding only. This is not a network route,
// publisher, activation API, or immediate revocation mechanism.
export function qualifyAuthenticatedSocialEnvelope(envelope:unknown,permit:string,key:string|undefined,now=Date.now()) {
  const claim=verifySocialReservationProof(permit,key,now)
  const qualified=qualifyStudioSocialEnvelope(envelope)
  if(claim.payloadSha256!==qualified.reservation.payloadSha256 ||
      claim.providerPayloadSha256!==qualified.providerPayloadSha256)
    throw new EditorialError(403,'social_reservation_proof_mismatch')
  return {...qualified,approvalAuthenticated:true as const}
}

export async function acceptBlockedSocialHandoff(req:PayloadRequest,envelope:unknown,permit:string,key:string|undefined) {
  const qualified=qualifyAuthenticatedSocialEnvelope(envelope,permit,key)
  if(req.transactionID!=null) throw new EditorialError(409,'unexpected_social_intent_transaction')
  const readPublic=async()=>{
    const current=await readRevisionManifest(req,{postId:qualified.reservation.postId,version:'published'})
    if(current.status!=='published'||current.documentHash!==qualified.documentHash)
      throw new EditorialError(409,'approved_document_changed')
  }
  await readPublic()
  const observed=await observeBoundSocialEnvelope(req,envelope)
  if(observed.providerPayloadSha256!==qualified.providerPayloadSha256)
    throw new EditorialError(409,'social_review_provider_digest_mismatch')
  await readPublic()
  // Expiry is rechecked after acquiring the producer lock and again before
  // commit. No network IO or provider call under that lock.
  const check=()=>{verifySocialReservationProof(permit,key)}
  const reservation=await bindBlockedSocialIntent(req,qualified.reservation,check)
  return {...reservation,approvalAuthenticated:true as const,mediaBytesObserved:true as const,
    publicRevisionObserved:true as const,publicationAuthorized:false as const,providerCallAuthorized:false as const}
}
