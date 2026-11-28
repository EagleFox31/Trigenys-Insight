import { describe, expect, it } from 'vitest'

import { cloudflareAccessHeaders } from '@/utilities/editorialAccessHeaders'

describe('cloudflareAccessHeaders', () => {
  it('returns no header when the service token is not configured', () => {
    expect(cloudflareAccessHeaders({})).toEqual({})
  })

  it('returns both Access headers when configured', () => {
    expect(
      cloudflareAccessHeaders({
        EDITORIAL_OS_ACCESS_CLIENT_ID: 'id.access',
        EDITORIAL_OS_ACCESS_CLIENT_SECRET: 'secret',
      }),
    ).toEqual({ 'CF-Access-Client-Id': 'id.access', 'CF-Access-Client-Secret': 'secret' })
  })

  it('rejects a half-configured service token without leaking the value', () => {
    const run = () => cloudflareAccessHeaders({ EDITORIAL_OS_ACCESS_CLIENT_ID: 'id.access' })
    expect(run).toThrow(/incomplete/)
    expect(run).not.toThrow(/id\.access/)
  })
})
