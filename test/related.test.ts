import { describe, expect, it } from 'vitest'
import { RelatedIndex, type RelatedItem } from '../src/core/related'

/** The definition, scored the slow way: every prompt against every other. */
function bruteForce(items: RelatedItem[], id: string, limit: number): string[] {
  const source = items.find((i) => i.id === id)!
  const popularity = (i: RelatedItem) => Math.log(1 + i.likes + 2 * i.copies) / 3
  return items
    .filter((o) => o.id !== id)
    .map((o) => {
      const shared = o.tags.filter((t) => source.tags.includes(t)).length
      const sameType = o.type === source.type
      return { o, ok: sameType || shared > 0, score: (sameType ? 2 : 0) + 1.5 * shared + popularity(o) }
    })
    .filter((x) => x.ok)
    .sort((a, b) => b.score - a.score || b.o.publishedAt - a.o.publishedAt || (a.o.id < b.o.id ? -1 : 1))
    .slice(0, limit)
    .map((x) => x.o.id)
}

/** Deterministic pseudo-random numbers, so a failure can be replayed. */
function random(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31
    return seed / 2 ** 31
  }
}

describe('related prompts', () => {
  it('matches the brute-force definition on random catalogs', () => {
    for (let round = 0; round < 20; round++) {
      const next = random(round + 1)
      const tags = Array.from({ length: 12 }, (_, i) => `tag${i}`)
      const items: RelatedItem[] = Array.from({ length: 300 }, (_, i) => ({
        id: `P${String(i).padStart(9, '0')}`,
        type: ['image', 'video', 'writing', 'coding'][Math.floor(next() * 4)]!,
        tags: [
          ...new Set(Array.from({ length: Math.floor(next() * 4) }, () => tags[Math.floor(next() * tags.length)]!)),
        ],
        // Coarse values, so ties (and the tie-break rules) actually happen.
        publishedAt: Math.floor(next() * 5),
        likes: Math.floor(next() * 4) * 10,
        copies: Math.floor(next() * 3),
      }))
      const index = new RelatedIndex(items)
      for (const item of items.slice(0, 60)) {
        expect(index.related(item.id, 5), `round ${round}, ${item.id}`).toEqual(bruteForce(items, item.id, 5))
      }
    }
  })

  it('returns nothing for unknown prompts and never lists a prompt as like itself', () => {
    const index = new RelatedIndex([
      { id: 'A', type: 'image', tags: ['x'], publishedAt: 1, likes: 0, copies: 0 },
      { id: 'B', type: 'video', tags: ['y'], publishedAt: 2, likes: 0, copies: 0 },
    ])
    expect(index.related('Z', 5)).toEqual([])
    expect(index.related('A', 5)).toEqual([])
  })
})
