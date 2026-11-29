/**
 * How each list is ordered. Pure functions over numbers the publisher reads from the database,
 * so they can be tuned and tested without a database.
 */
import type { PromptType, SortKey, TrendWindow } from '../contract/catalog'
import { RANKING } from './limits'

export interface RankInput {
  id: string
  type: PromptType
  /** Picked by the admin: in the `choice` lists too. No list ranks by it. */
  adminChoice: boolean
  publishedAt: Date
  /** All time. */
  likes: number
  copies: number
  /** All time: people who opened it, copied it, or opened it in an AI tool (once per browser per day). */
  used: number
  /** All time: times its card was seen (once per browser per day). */
  impressions: number
  /** Points (below) over the last 7 days, each day worth 80% of the next. */
  recent: number
  /** Points in the last 24 hours, 7 days and 30 days. */
  day: number
  week: number
  month: number
}

/** The points behind Trending, its page and Popular: impressions + 50 × used. */
export const points = (impressions: number, used: number) => impressions + RANKING.usedWeight * used

/** Popular: all-time points, plus 150 per like. (A copy is a use already; adding copies would count them twice.) */
export function popularityScore(input: Pick<RankInput, 'impressions' | 'used' | 'likes'>): number {
  return points(input.impressions, input.used) + RANKING.popularLikeWeight * input.likes
}

/** Newer first, then by ID, so every ordering is stable. */
function tieBreak(a: RankInput, b: RankInput): number {
  return b.publishedAt.getTime() - a.publishedAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

function orderBy(inputs: RankInput[], score: (input: RankInput) => number): string[] {
  const scored = inputs.map((input) => ({ input, score: score(input) }))
  scored.sort((a, b) => b.score - a.score || tieBreak(a.input, b.input))
  return scored.map((s) => s.input.id)
}

function median(values: number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
}

/**
 * How many have seen it: its impressions, or its uses if there are more (links straight to its page, and whatever was
 * opened before impressions were counted).
 */
const seenBy = (i: RankInput) => Math.max(i.impressions, i.used)

/** What Underrated calls loved: likes + 2 × copies. */
const loved = (i: RankInput) => i.likes + RANKING.copyWeight * i.copies

/**
 * Underrated: prompts seen by no more people than the median come first, best rate of likes and copies per person
 * first. Each prompt starts at the site average, as if a few hundred people had seen it already, so one lucky like
 * on a brand-new prompt can't win. The more-seen half follows, by the same rate: a sort never hides a live prompt,
 * so every list still shows everything in it.
 */
export function underratedOrder(inputs: RankInput[]): string[] {
  if (!inputs.length) return []
  const totalSeen = inputs.reduce((sum, i) => sum + seenBy(i), 0)
  const totalLoved = inputs.reduce((sum, i) => sum + loved(i), 0)
  const siteRate = totalSeen > 0 ? totalLoved / totalSeen : RANKING.defaultRate
  const prior = RANKING.underratedPriorSeen
  const cutoff = median(inputs.map(seenBy))
  const rate = (i: RankInput) => (loved(i) + prior * siteRate) / (seenBy(i) + prior)
  return [
    ...orderBy(
      inputs.filter((i) => seenBy(i) <= cutoff),
      rate,
    ),
    ...orderBy(
      inputs.filter((i) => seenBy(i) > cutoff),
      rate,
    ),
  ]
}

/** Every input's ID, in the order of `sort`. Each sort keeps every prompt; only the order differs. */
export function sortIds(inputs: RankInput[], sort: SortKey): string[] {
  switch (sort) {
    case 'popular':
      return orderBy(inputs, popularityScore)
    case 'trending':
      return orderBy(inputs, (i) => i.recent)
    case 'underrated':
      return underratedOrder(inputs)
    case 'copied':
      return orderBy(inputs, (i) => i.copies)
    case 'top':
      return orderBy(inputs, (i) => i.likes)
    case 'new':
      return [...inputs].sort(tieBreak).map((i) => i.id)
  }
}

/** The Trending page: points received inside the window (all time: all points). */
export function windowOrder(inputs: RankInput[], window: TrendWindow, limit: number): string[] {
  const score: Record<TrendWindow, (i: RankInput) => number> = {
    day: (i) => i.day,
    week: (i) => i.week,
    month: (i) => i.month,
    all: (i) => points(i.impressions, i.used),
  }
  return orderBy(inputs, score[window]).slice(0, limit)
}
