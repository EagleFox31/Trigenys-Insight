// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { populateAuthors } from '@/collections/Posts/hooks/populateAuthors'

describe('public author name reads', () => {
  it('reads a shared author once per request and projects only the public name', async () => {
    const findByID = vi.fn(async () => ({ id: 1, name: 'AgenStudio', email: 'private', hash: 'private' }))
    const req = { payload: { findByID } }
    for (let i = 0; i < 20; i++) {
      const doc = await populateAuthors({ doc: { authors: [1] }, req } as never)
      expect(doc.populatedAuthors).toEqual([{ id: 1, name: 'AgenStudio' }])
    }
    expect(findByID).toHaveBeenCalledOnce()
    expect(findByID).toHaveBeenCalledWith(expect.objectContaining({ select: { name: true }, depth: 0, req }))
    await populateAuthors({ doc: { authors: [1] }, req: { payload: { findByID } } } as never)
    expect(findByID).toHaveBeenCalledTimes(2)
  })
  it('preserves author order and retries a failed lookup within the request', async () => {
    const findByID = vi.fn().mockRejectedValueOnce(new Error('transient')).mockResolvedValueOnce({ id: 1, name: 'First' }).mockResolvedValueOnce({ id: 2, name: 'Second' })
    const req = { payload: { findByID } }
    await populateAuthors({ doc: { authors: [1] }, req } as never)
    const doc = await populateAuthors({ doc: { authors: [1, { id: 2 }] }, req } as never)
    expect(doc.populatedAuthors).toEqual([{ id: 1, name: 'First' }, { id: 2, name: 'Second' }])
    expect(findByID).toHaveBeenCalledTimes(3)
  })
})
