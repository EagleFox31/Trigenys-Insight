// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ find: vi.fn(), entries: new Map<string, Promise<unknown>>() }))
vi.mock('@payload-config', () => ({ default: {} }))
vi.mock('payload', () => ({ getPayload: vi.fn(async () => ({ find: mocks.find })) }))
vi.mock('next/cache', () => ({
  unstable_cache: (fn: (...args: unknown[]) => Promise<unknown>, key: string[], options: { tags: string[] }) => {
    expect(options.tags).toEqual(['public-home-posts'])
    return (...args: unknown[]) => {
      const id = JSON.stringify([key, args])
      if (!mocks.entries.has(id)) {
        const pending = fn(...args).catch(error => { mocks.entries.delete(id); throw error })
        mocks.entries.set(id, pending)
      }
      return mocks.entries.get(id)
    }
  },
  revalidateTag: vi.fn(() => mocks.entries.clear()),
  revalidatePath: vi.fn(),
}))
vi.mock('@/seo/indexNow', () => ({
  collectLocalizedPostUrls: vi.fn(), indexNowPostFingerprint: vi.fn(), submitIndexNowUrls: vi.fn(),
}))

import { revalidateTag } from 'next/cache'
import { getPublicHomePosts } from '@/components/insights/homePosts'
import { expireHomeAfterChange, expireHomeAfterDelete } from '@/utilities/publicHomeCache'
import { revalidateDelete, revalidatePost } from '@/collections/Posts/hooks/revalidatePost'

const complete = { id: 1, slug: 'public', title: 'Public', excerpt: 'Summary', content: { root: {} } }
const req = () => ({ context: { disableIndexNow: true }, payload: { logger: { info: vi.fn() } } })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.entries.clear()
  mocks.find.mockResolvedValue({ docs: [complete] })
})

describe('anonymous home data', () => {
  it('reuses the public result across visits and separates locales', async () => {
    for (let i = 0; i < 12; i++) expect(await getPublicHomePosts('fr')).toEqual([complete])
    await getPublicHomePosts('en')
    expect(mocks.find).toHaveBeenCalledTimes(2)
    expect(mocks.find.mock.calls.map(([query]) => query.locale)).toEqual(['fr', 'en'])
    expect(mocks.find).toHaveBeenCalledWith(expect.objectContaining({
      draft: false, overrideAccess: false, fallbackLocale: false, depth: 1,
      limit: 20, pagination: false, where: { _status: { equals: 'published' } },
    }))
    expect(mocks.find.mock.calls[0][0].select).not.toHaveProperty('relatedPosts')
    expect(mocks.find.mock.calls[0][0].select).not.toHaveProperty('sources')
  })
  it('excludes an incomplete translation instead of borrowing the other locale', async () => {
    mocks.find.mockResolvedValue({ docs: [complete, { ...complete, id: 2, content: null }] })
    expect(await getPublicHomePosts('en')).toEqual([complete])
  })
  it('does not retain a transient database error as an empty home page', async () => {
    mocks.find.mockRejectedValueOnce(new Error('temporarily unavailable'))
    await expect(getPublicHomePosts('fr')).rejects.toThrow('temporarily unavailable')
    expect(await getPublicHomePosts('fr')).toEqual([complete])
    expect(mocks.find).toHaveBeenCalledTimes(2)
  })
})

describe('withdrawal and publication freshness', () => {
  it.each([['draft', 'published'], ['published', 'draft']])('expires %s to %s before the next visit', async (before, after) => {
    await getPublicHomePosts('fr')
    await revalidatePost({ doc: { ...complete, _status: after }, previousDoc: { ...complete, _status: before }, req: req() } as never)
    expect(revalidateTag).toHaveBeenCalledWith('public-home-posts', { expire: 0 })
    mocks.find.mockResolvedValue({ docs: [] })
    expect(await getPublicHomePosts('fr')).toEqual([])
  })
  it('does not invalidate public data for a wholly private draft edit', async () => {
    await revalidatePost({ doc: { _status: 'draft' }, previousDoc: { _status: 'draft' }, req: req() } as never)
    expect(revalidateTag).not.toHaveBeenCalled()
  })
  it('expires on deletion and related image, author or category changes', async () => {
    await revalidateDelete({ doc: complete, req: req() } as never)
    expect(revalidateTag).toHaveBeenCalledWith('public-home-posts', { expire: 0 })
    vi.mocked(revalidateTag).mockClear()
    expireHomeAfterChange({ doc: {}, req: req() } as never)
    expireHomeAfterDelete({ doc: {}, req: req() } as never)
    expect(revalidateTag).toHaveBeenCalledTimes(2)
  })
})
