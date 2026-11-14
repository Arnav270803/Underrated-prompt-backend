/**
 * "More like this": for a prompt, the live prompts most like it.
 *   score = 2 if the same type + 1.5 per shared tag + ln(1 + likes + 2 × copies) / 3
 * Only prompts of the same type or with a shared tag qualify. Ties: newer first, then by ID.
 *
 * Built in memory once per publisher run from a small list (ID, type, tags, counts), then each lookup
 * touches only the prompts sharing a tag plus the few most popular of the same type. At 10,000 prompts
 * that is milliseconds, where the same scoring in SQL took seconds per batch.
 */
export interface RelatedItem {
  id: string
  type: string
  tags: readonly string[]
  publishedAt: number
  likes: number
  copies: number
}

interface Entry extends RelatedItem {
  popularity: number
}

export class RelatedIndex {
  readonly #items = new Map<string, Entry>()
  readonly #byTag = new Map<string, string[]>()
  /** Per type, most popular first (then newer, then by ID): the order same-type candidates score in. */
  readonly #byType = new Map<string, string[]>()

  constructor(items: Iterable<RelatedItem>) {
    for (const item of items) {
      const entry: Entry = { ...item, popularity: Math.log(1 + item.likes + 2 * item.copies) / 3 }
      this.#items.set(item.id, entry)
      for (const tag of new Set(item.tags)) {
        const list = this.#byTag.get(tag)
        if (list) list.push(item.id)
        else this.#byTag.set(tag, [item.id])
      }
      const list = this.#byType.get(item.type)
      if (list) list.push(item.id)
      else this.#byType.set(item.type, [item.id])
    }
    for (const list of this.#byType.values()) list.sort((a, b) => this.#compare(a, b, 0, 0))
  }

  has(id: string): boolean {
    return this.#items.has(id)
  }

  /** Higher score first, then newer, then by ID. */
  #compare(a: string, b: string, scoreA: number, scoreB: number): number {
    const x = this.#items.get(a)!
    const y = this.#items.get(b)!
    const byScore = scoreB + y.popularity - (scoreA + x.popularity)
    if (byScore !== 0) return byScore
    if (y.publishedAt !== x.publishedAt) return y.publishedAt - x.publishedAt
    return a < b ? -1 : a > b ? 1 : 0
  }

  related(id: string, limit: number): string[] {
    const source = this.#items.get(id)
    if (!source) return []
    // Shared tags and type, without popularity (added in the comparison).
    const bonus = new Map<string, number>()
    for (const tag of new Set(source.tags)) {
      for (const other of this.#byTag.get(tag) ?? []) {
        if (other !== id) bonus.set(other, (bonus.get(other) ?? 0) + 1.5)
      }
    }
    for (const [other, value] of bonus) {
      if (this.#items.get(other)!.type === source.type) bonus.set(other, value + 2)
    }
    // Same type without a shared tag: only the most popular few can make the list.
    let added = 0
    for (const other of this.#byType.get(source.type) ?? []) {
      if (added >= limit) break
      if (other === id || bonus.has(other)) continue
      bonus.set(other, 2)
      added++
    }
    return [...bonus.keys()].sort((a, b) => this.#compare(a, b, bonus.get(a)!, bonus.get(b)!)).slice(0, limit)
  }
}
