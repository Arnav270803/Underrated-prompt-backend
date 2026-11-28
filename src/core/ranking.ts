/**
 * How each list is ordered. Pure functions over numbers the publisher reads from the database,
 * so they can be tuned and tested without a database.
 */
import type { PromptType, SortKey, TrendWindow } from '../contract/catalog'
import { RANKING } from './limits'
import { hoursBetween } from './time'

export interface RankInput {
  id: string
  type: PromptType
  publishedAt: Date
  likes: number
  copies: number
  views: number
  /** Likes + copies over the last 7 days, each day worth 80% of the next. */
  recent: number
  /** Likes + copies received in the last 24 hours, 7 days and 30 days. */
  day: number
  week: number
  month: number
}

export const engagement = (likes: number, copies: number) => likes + RANKING.copyWeight * copies

/** Popular: views + 3 × likes + 6 × copies, all time (RANKING.popularity). */
export function popularityScore(input: Pick<RankInput, 'views' | 'likes' | 'copies'>): number {
  const weight = RANKING.popularity
  return weight.view * input.views + weight.like * input.likes + weight.copy * input.copies
}

export function trendingScore(input: RankInput, now: Date): number {
  const age = hoursBetween(input.publishedAt, now)
  return input.recent + RANKING.freshBoost * 0.5 ** (age / RANKING.freshHalfLifeHours)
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
 * Underrated: prompts with fewer views than most (at or below the median) come first, best rate of likes and
 * copies per view first. Each prompt starts at the site average, as if it already had a few hundred views,
 * so one lucky like on a brand-new prompt can't win. The more-seen half follows, by the same rate: a sort
 * never hides a live prompt, so every list still shows everything in it.
 */
export function underratedOrder(inputs: RankInput[]): string[] {
  if (!inputs.length) return []
  const totalViews = inputs.reduce((sum, i) => sum + i.views, 0)
  const totalEngagement = inputs.reduce((sum, i) => sum + engagement(i.likes, i.copies), 0)
  const siteRate = totalViews > 0 ? totalEngagement / totalViews : RANKING.defaultRate
  const prior = RANKING.underratedPriorViews
  const cutoff = median(inputs.map((i) => i.views))
  const rate = (i: RankInput) => (engagement(i.likes, i.copies) + prior * siteRate) / (i.views + prior)
  return [
    ...orderBy(
      inputs.filter((i) => i.views <= cutoff),
      rate,
    ),
    ...orderBy(
      inputs.filter((i) => i.views > cutoff),
      rate,
    ),
  ]
}

/** Every input's ID, in the order of `sort`. Each sort keeps every prompt; only the order differs. */
export function sortIds(inputs: RankInput[], sort: SortKey, now: Date): string[] {
  switch (sort) {
    case 'popular':
      return orderBy(inputs, popularityScore)
    case 'trending':
      return orderBy(inputs, (i) => trendingScore(i, now))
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

/** The Trending page: likes and copies received inside the window (all time: total likes and copies). */
export function windowOrder(inputs: RankInput[], window: TrendWindow, limit: number): string[] {
  const score: Record<TrendWindow, (i: RankInput) => number> = {
    day: (i) => i.day,
    week: (i) => i.week,
    month: (i) => i.month,
    all: (i) => engagement(i.likes, i.copies),
  }
  return orderBy(inputs, score[window]).slice(0, limit)
}
