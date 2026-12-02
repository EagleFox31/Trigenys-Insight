import { unstable_cache } from 'next/cache'
import { getPayload } from 'payload'
import configPromise from '@payload-config'

import type { SiteLocale } from '@/i18n/config'
import { PUBLIC_HOME_POSTS_TAG } from '@/utilities/publicHomeCache'

// Anonymous published data only. Locale is an argument and therefore part of
// the cache key; request cookies, admin identity and draft mode never enter it.
export const getPublicHomePosts = unstable_cache(
  async (locale: SiteLocale) => {
    const payload = await getPayload({ config: configPromise })
    const result = await payload.find({
      collection: 'posts',
      depth: 1,
      draft: false,
      fallbackLocale: false,
      limit: 20,
      locale,
      overrideAccess: false,
      pagination: false,
      sort: '-publishedAt',
      where: { _status: { equals: 'published' } },
      select: {
        title: true,
        slug: true,
        excerpt: true,
        // Retain the same locale completeness check as the uncached page.
        content: true,
        heroImage: true,
        meta: true,
        categories: true,
        authors: true,
        populatedAuthors: true,
        publishedAt: true,
        createdAt: true,
        updatedAt: true,
        kind: true,
        readingTime: true,
        featured: true,
        editorsPick: true,
        _status: true,
      },
    })
    return result.docs.filter((post) => Boolean(post.title && post.excerpt && post.content))
  },
  ['public-home-posts-v1'],
  { tags: [PUBLIC_HOME_POSTS_TAG], revalidate: 3600 },
)
