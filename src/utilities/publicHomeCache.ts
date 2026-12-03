import { revalidateTag } from 'next/cache'
import type { CollectionAfterChangeHook, CollectionAfterDeleteHook } from 'payload'

export const PUBLIC_HOME_POSTS_TAG = 'public-home-posts'

// A withdrawn article must not be served once more via stale-while-revalidate.
export function expirePublicHomePosts() {
  revalidateTag(PUBLIC_HOME_POSTS_TAG, { expire: 0 })
}

export const expireHomeAfterChange: CollectionAfterChangeHook = ({ doc, req }) => {
  if (!req.context.disableRevalidate) expirePublicHomePosts()
  return doc
}

export const expireHomeAfterDelete: CollectionAfterDeleteHook = ({ doc, req }) => {
  if (!req.context.disableRevalidate) expirePublicHomePosts()
  return doc
}
