// @vitest-environment node
import { createHmac } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { verifyStudioPermit } from '@/automation/reviewedPublication'
import { operationScopes } from '@/automation/oauth/core'

vi.mock('@/collections/Posts/hooks/revalidatePost', () => ({ refreshCommittedPublication: vi.fn() }))
const key = 'fixture-key-fixture-key-fixture-key-12345'
const now = Date.parse('2026-12-06T15:00:00Z')
const base = { v: 1, postId: 42, documentHash: 'a'.repeat(64),
  approvalId: '11111111-1111-4111-8111-111111111111', taskId: '22222222-2222-4222-8222-222222222222',
  productionKey: 'series:insight:industry:1:intro', publishAt: now - 1000, issuedAt: now, expiresAt: now + 60000 }
const encode = (value: Record<string, unknown>, secret = key) => {
  const payload = Buffer.from(JSON.stringify(value)).toString('base64url')
  return payload + '.' + createHmac('sha256', secret).update('studio-series-v1.' + payload).digest('hex')
}
describe('Studio reviewed publication permit', () => {
  it('accepts a current signed due approval and requires publication scope', () => {
    expect(verifyStudioPermit(encode(base), key, now)).toEqual(base)
    expect(operationScopes({ operation: 'publish-reviewed-revision' })).toEqual(['editorial:write', 'editorial:publish'])
  })
  it('fails closed on missing key, altered permit, future date or expired grant', () => {
    expect(() => verifyStudioPermit(encode(base), undefined, now)).toThrow('series_publication_not_configured')
    expect(() => verifyStudioPermit(encode(base, 'wrong'), key, now)).toThrow('invalid_studio_publication_permit')
    expect(() => verifyStudioPermit(encode({ ...base, publishAt: now + 1000 }), key, now)).toThrow('studio_publication_permit_not_current')
    expect(() => verifyStudioPermit(encode(base), key, now + 60000)).toThrow('studio_publication_permit_not_current')
  })
})
