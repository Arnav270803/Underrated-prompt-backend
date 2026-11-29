/**
 * What a creator's pass says about their work: totals, what they make, badges. Worked out from their approved prompts
 * alone. The publisher writes the result into the creator's file; the app uses the same rules for your own profile
 * (from the list it has anyway) and for the demo.
 *
 * Pure, and with no imports at run time, so the tests on both sides can load it as it is.
 */
import type { PromptType } from './catalog'
import type { Stats } from './schemas'

/** What the pass needs to know about one approved prompt. */
export interface CreatorItem {
  type: PromptType
  /** Its {{blanks}}. */
  variables: readonly string[]
  /** It shows what it makes: a result image, or a sample output. */
  showsResult: boolean
  /** Somebody else made it, and is credited: they only posted it. It adds to the totals, and to nothing else. */
  credited?: boolean
  stats: Stats
}

/** Sums over a creator's approved prompts. */
export interface CreatorTotals extends Stats {
  prompts: number
}

/** A category's share of their prompts, in whole percent. */
export interface MakesShare {
  type: PromptType
  percent: number
}

/** In the order they are given out: a pass has room for the first `MAX_BADGES` earned. */
export const BADGE_IDS = [
  'hidden-gem',
  'crowd-favorite',
  'fill-in-maker',
  'all-rounder',
  'specialist',
  'show-and-tell',
] as const
export type BadgeId = (typeof BADGE_IDS)[number]

export const MAX_BADGES = 3

/** What each badge takes. (The app's explanations quote these numbers.) */
export const BADGE_RULES = {
  /**
   * A prompt only a few people have seen, and loved by those: likes and copies come to at least a fifth of them. Too
   * few and one like would do it; too many and it isn't hidden.
   */
  hiddenGem: { minSeen: 20, maxSeen: 1000, minRate: 0.2 },
  /** People used their prompts at least this often, all together. */
  crowdFavorite: { minUsed: 100 },
  /** Prompts with {{blanks}}: at least so many, and at least half of all theirs. */
  fillInMaker: { minPrompts: 3, minShare: 0.5 },
  /** At least so many categories, none of them more than this share. */
  allRounder: { minCategories: 3, maxShare: 0.75 },
  /** One category has at least so many of their prompts, and at least this share. (Never both this and all-rounder.) */
  specialist: { minPrompts: 5, minShare: 0.8 },
  /** At least so many prompts, every one showing a result. */
  showAndTell: { minPrompts: 3 },
} as const

export function creatorTotals(items: readonly CreatorItem[]): CreatorTotals {
  const totals: CreatorTotals = { prompts: items.length, likes: 0, copies: 0, impressions: 0, used: 0 }
  for (const { stats } of items) {
    totals.likes += stats.likes
    totals.copies += stats.copies
    totals.impressions += stats.impressions
    totals.used += stats.used
  }
  return totals
}

/** How many prompts of each category, biggest first; equal ones in alphabetical order, so it never changes by itself. */
function categories(items: readonly CreatorItem[]): Array<{ type: PromptType; count: number }> {
  const counts = new Map<PromptType, number>()
  for (const { type } of items) counts.set(type, (counts.get(type) ?? 0) + 1)
  return [...counts]
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count || (a.type < b.type ? -1 : 1))
}

/**
 * The share of each category in whole percent, biggest first, adding up to exactly 100 (largest remainder). A category
 * too small for one percent is left out.
 */
export function creatorMakes(items: readonly CreatorItem[]): MakesShare[] {
  const shares = categories(items).map(({ type, count }) => {
    const exact = (count / items.length) * 100
    return { type, percent: Math.floor(exact), remainder: exact - Math.floor(exact) }
  })
  const missing = 100 - shares.reduce((sum, share) => sum + share.percent, 0)
  // (The sort is stable: of equal remainders, the bigger share gets the point.)
  for (const share of [...shares].sort((a, b) => b.remainder - a.remainder).slice(0, missing)) share.percent += 1
  return shares.filter((share) => share.percent > 0).map(({ type, percent }) => ({ type, percent }))
}

/**
 * How many have seen a prompt: its impressions, or its uses if there are more (links straight to its page, and uses
 * from before impressions were counted). The same as in the Underrated ranking.
 */
const seenBy = ({ impressions, used }: Stats) => Math.max(impressions, used)

const EARNED: Record<BadgeId, (items: readonly CreatorItem[]) => boolean> = {
  'hidden-gem': (items) => {
    const { minSeen, maxSeen, minRate } = BADGE_RULES.hiddenGem
    return items.some(({ stats }) => {
      const seen = seenBy(stats)
      return seen >= minSeen && seen <= maxSeen && (stats.likes + stats.copies) / seen >= minRate
    })
  },
  'crowd-favorite': (items) => creatorTotals(items).used >= BADGE_RULES.crowdFavorite.minUsed,
  'fill-in-maker': (items) => {
    const { minPrompts, minShare } = BADGE_RULES.fillInMaker
    const withBlanks = items.filter((item) => item.variables.length > 0).length
    return withBlanks >= minPrompts && withBlanks / items.length >= minShare
  },
  'all-rounder': (items) => {
    const { minCategories, maxShare } = BADGE_RULES.allRounder
    const list = categories(items)
    return list.length >= minCategories && list[0]!.count / items.length <= maxShare
  },
  specialist: (items) => {
    const { minPrompts, minShare } = BADGE_RULES.specialist
    const top = categories(items)[0]
    return Boolean(top) && top!.count >= minPrompts && top!.count / items.length >= minShare
  },
  'show-and-tell': (items) =>
    items.length >= BADGE_RULES.showAndTell.minPrompts && items.every((item) => item.showsResult),
}

/** Every badge these prompts have earned, in order. A pass shows the first `MAX_BADGES`. */
export function earnedBadges(items: readonly CreatorItem[]): BadgeId[] {
  return BADGE_IDS.filter((id) => EARNED[id](items))
}

export interface CreatorSummary {
  totals: CreatorTotals
  makes: MakesShare[]
  badges: BadgeId[]
}

/** The totals are of everything they posted. What they make, and their badges, are of what they made themselves. */
export function summarizeCreator(items: readonly CreatorItem[]): CreatorSummary {
  const own = items.filter((item) => !item.credited)
  return {
    totals: creatorTotals(items),
    makes: creatorMakes(own),
    badges: earnedBadges(own).slice(0, MAX_BADGES),
  }
}
