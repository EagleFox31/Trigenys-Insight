import { z } from 'zod'
import { acceptBlockedSocialHandoff, verifySocialReservationProof } from '@/integrations/buffer/socialHandoff'
import type { Endpoint } from 'payload'
import { operationSchema } from '../../packages/insight-automation/src/schema'
import { readEditorialJSON } from '@/automation/requestBody'
import { authorizedEditorialRequest, authorizedEditorialSession, authorizedStudioInventoryRequest } from '@/automation/auth'
import { EditorialError, executeEditorialOperation } from '@/automation/service'

const reservationRequest = z.object({
  operation:z.literal('reserve-blocked-social-intent'),
  envelope:z.unknown(),
}).strict()
const reservationHeaders = {'Cache-Control':'no-store'}
async function reservationOnly(req:Parameters<typeof acceptBlockedSocialHandoff>[0], proof:string) {
  // The existing inventory token and ordinary editorial bearer/session do
  // not grant this operation. This scheme cannot enter the generic dispatcher.
  if(process.env.INSIGHT_SOCIAL_RESERVATION_ENABLED !== 'true')
    return Response.json({error:'social_reservation_disabled'},{status:503,headers:reservationHeaders})
  const key=process.env.INSIGHT_SOCIAL_RESERVATION_SECRET
  // Separate key ownership is required; refuse reuse of the article signer.
  if(!key || key===process.env.INSIGHT_SERIES_PERMIT_SECRET)
    return Response.json({error:'social_reservation_signing_unavailable'},{status:503,headers:reservationHeaders})
  try {
    verifySocialReservationProof(proof,key)
    const parsed=reservationRequest.safeParse(await readEditorialJSON(req,32768))
    if(!parsed.success || parsed.data.envelope===undefined)
      return Response.json({error:'invalid_social_reservation_request'},{status:400,headers:reservationHeaders})
    const receipt=await acceptBlockedSocialHandoff(req,parsed.data.envelope,proof,key)
    return Response.json({ok:true,...receipt},{headers:reservationHeaders})
  }catch(error) {
    if(error instanceof EditorialError)
      return Response.json({error:error.code},{status:error.status,headers:reservationHeaders})
    // Never log a signed proof, request envelope, or credentials.
    req.payload.logger.error('Blocked social reservation failed')
    return Response.json({error:'social_reservation_failed'},{status:500,headers:reservationHeaders})
  }
}

export const editorialOSEndpoint: Endpoint = {
  path: '/editorial-os',
  method: 'post',
  handler: async (req) => {
    const authorization = req.headers.get('authorization')
    if(authorization?.startsWith('StudioReservation '))
      return reservationOnly(req,authorization.slice('StudioReservation '.length))
    const inventoryOnly = authorizedStudioInventoryRequest(authorization)
    // A matching restricted credential never gains broader session privileges.
    if (!inventoryOnly && !authorizedEditorialRequest(authorization) && !authorizedEditorialSession(req)) {
      return Response.json({ error: 'unauthorized' }, { status: 401 })
    }
    let json: unknown
    try {
      json = await readEditorialJSON(req)
    } catch (error) {
      if (error instanceof EditorialError)
        return Response.json({ error: error.code }, { status: error.status })
      return Response.json({ error: 'invalid_json' }, { status: 400 })
    }
    const parsed = operationSchema.safeParse(json)
    if (!parsed.success) {
      return Response.json(
        {
          error: 'invalid_request',
          issues: parsed.error.issues.map(({ path, message }) => ({ path, message })),
        },
        { status: 400 },
      )
    }
    const storedSocialInventory = parsed.data.operation === 'buffer-list-posts' && parsed.data.refresh !== true
    if (inventoryOnly && parsed.data.operation !== 'list-posts' && parsed.data.operation !== 'get-revision-manifest' && !storedSocialInventory) {
      return Response.json({ error: 'insufficient_scope' }, { status: 403 })
    }
    try {
      return Response.json(await executeEditorialOperation(req, parsed.data))
    } catch (error) {
      if (error instanceof EditorialError)
        return Response.json({ error: error.code }, { status: error.status })
      req.payload.logger.error({ err: error }, 'Editorial automation request failed')
      return Response.json({ error: 'publication_failed' }, { status: 500 })
    }
  },
}
