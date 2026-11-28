/**
 * The public files the publisher writes and the site reads from the CDN.
 * Every file is JSON with `v` (format version) and `generatedAt`, except the link-preview pages and the sitemap.
 */
import { z } from 'zod'
import { SORT_KEYS, type SortKey, TREND_WINDOWS, type TrendWindow, TYPE_FILTERS, type TypeFilter } from './catalog'
import { cardSchema, profileSchema, promptDetailSchema, promptIdSchema } from './schemas'

const int = z.number().int().nonnegative()
const envelope = { v: z.literal(1), generatedAt: z.iso.datetime() }

export const feedFileSchema = z.object({
  ...envelope,
  sort: z.enum(SORT_KEYS),
  type: z.enum(TYPE_FILTERS),
  page: z.number().int().min(1),
  /** How many pages exist for this sort and type: as many as it takes to list every live prompt in it. */
  pages: z.number().int().min(1),
  /** Prompts in this list, across all pages: every live prompt of this type (or all of them, for `all`). */
  total: int,
  items: z.array(cardSchema),
})

export const trendingFileSchema = z.object({
  ...envelope,
  window: z.enum(TREND_WINDOWS),
  items: z.array(cardSchema.extend({ rank: z.number().int().min(1) })),
})

export const promptFileSchema = z.object({
  ...envelope,
  prompt: promptDetailSchema,
  related: z.array(cardSchema),
})

/**
 * Counters for every published prompt: [likes, copies, used, impressions]. Changes often, so it lives apart from
 * content. (`used` took the place of the views that used to be third, so older tabs still read the row correctly.)
 */
export const promptStatsFileSchema = z.object({
  ...envelope,
  prompts: z.record(promptIdSchema, z.tuple([int, int, int, int])),
})

export const siteStatsFileSchema = z.object({ ...envelope, visitors: int, live: int })

export const creatorFileSchema = z.object({
  ...envelope,
  profile: profileSchema,
  prompts: z.array(cardSchema),
})

export const searchIndexFileSchema = z.object({ ...envelope, items: z.array(cardSchema) })

export type FeedFile = z.infer<typeof feedFileSchema>
export type TrendingFile = z.infer<typeof trendingFileSchema>
export type PromptFile = z.infer<typeof promptFileSchema>
export type PromptStatsFile = z.infer<typeof promptStatsFileSchema>
export type SiteStatsFile = z.infer<typeof siteStatsFileSchema>
export type CreatorFile = z.infer<typeof creatorFileSchema>
export type SearchIndexFile = z.infer<typeof searchIndexFileSchema>

/** Where each file lives, relative to the site root. */
export const FILE_PATHS = {
  feed: (sort: SortKey, type: TypeFilter, page: number) => `data/feed/${sort}/${type}/${page}.json`,
  /** The folder holding one list's pages. */
  feedPages: (sort: SortKey, type: TypeFilter) => `data/feed/${sort}/${type}/`,
  trending: (window: TrendWindow) => `data/trending/${window}.json`,
  prompt: (id: string) => `data/p/${id}.json`,
  promptStats: 'data/stats/prompts.json',
  siteStats: 'data/stats/site.json',
  creator: (handle: string) => `data/u/${handle}.json`,
  searchIndex: 'data/search/index.json',
  og: (id: string) => `og/${id}.html`,
  sitemap: 'sitemap.xml',
  image: (promptId: string, imageId: string, size: 'full' | 'thumb', extension: 'webp' | 'jpg' = 'webp') =>
    `img/${promptId}/${imageId}${size === 'thumb' ? '-t' : ''}.${extension}`,
} as const
