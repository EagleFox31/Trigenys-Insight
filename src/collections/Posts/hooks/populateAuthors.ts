import type { CollectionAfterReadHook, PayloadRequest } from 'payload'
import type { User } from 'src/payload-types'

type AuthorName = Pick<User, 'id' | 'name'>
// A list often contains twenty posts by one author. Keep this deduplication
// within the request only: no global cache of user records or identity data.
const authorNames = new WeakMap<PayloadRequest, Map<string, Promise<AuthorName | null>>>()

// The `user` collection has access control locked so that users are not publicly accessible
// This means that we need to populate the authors manually here to protect user privacy
// GraphQL will not return mutated user data that differs from the underlying schema
// So we use an alternative `populatedAuthors` field to populate the user data, hidden from the admin UI
export const populateAuthors: CollectionAfterReadHook = async ({ doc, req }) => {
  const { payload } = req
  if (doc?.authors && doc?.authors?.length > 0) {
    const authorDocs: AuthorName[] = []
    let names = authorNames.get(req)
    if (!names) {
      names = new Map()
      authorNames.set(req, names)
    }

    for (const author of doc.authors) {
      try {
        const id = typeof author === 'object' ? author?.id : author
        if (id === undefined || id === null) continue
        const key = String(id)
        if (!names.has(key)) {
          names.set(key, payload.findByID({
            id,
            collection: 'users',
            depth: 0,
            overrideAccess: true,
            select: { name: true },
            req,
          }).catch(() => { names!.delete(key); return null }))
        }
        const authorDoc = await names.get(key)

        if (authorDoc) {
          authorDocs.push(authorDoc)
        }

        if (authorDocs.length > 0) {
          doc.populatedAuthors = authorDocs.map((authorDoc) => ({
            id: authorDoc.id,
            name: authorDoc.name,
          }))
        }
      } catch {
        // swallow error
      }
    }
  }

  return doc
}
