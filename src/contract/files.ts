/**
 * The public files the publisher writes and the site reads from the CDN.
 * Every file is JSON with `v` (format version) and `generatedAt`, except the link-preview pages and the sitemap.
 */
import { z } from 'zod'
import { FEED_SCOPES, type FeedScope, SORT_KEYS, type SortKey, TREND_WINDOWS, type TrendWindow } from './catalog'
import { BADGE_IDS, MAX_BADGES } from './creator'
import {
  cardSchema,
  creatorTotalsSchema,
  makesShareSchema,
  profileSchema,
  promptDetailSchema,
  promptIdSchema,
  skillCardSchema,
  skillDetailSchema,
} from './schemas'

const int = z.number().int().nonnegative()
const envelope = { v: z.literal(1), generatedAt: z.iso.datetime() }

export const feedFileSchema = z.object({
  ...envelope,
  sort: z.enum(SORT_KEYS),
  type: z.enum(FEED_SCOPES),
  page: z.number().int().min(1),
  /** How many pages exist for this sort and type: as many as it takes to list every live prompt in it. */
  pages: z.number().int().min(1),
  /** Prompts in this list, across all pages: every live prompt of this type (`all`: all; `choice`: the admin's picks). */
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

/** `visitors`: unique visitors (browsers, each counted once, ever). `live`: browsers on the site right now. */
export const siteStatsFileSchema = z.object({ ...envelope, visitors: int, live: int })

export const creatorFileSchema = z.object({
  ...envelope,
  profile: profileSchema,
  /**
   * Sums over every prompt below. Rewritten with any change to the creator or a prompt of theirs, and once an hour if
   * the counters moved (the counters file above is fresher; the app shows whichever is higher).
   */
  totals: creatorTotalsSchema,
  /** The share of each category, biggest first. */
  makes: z.array(makesShareSchema),
  /** The badges their pass shows (src/contract/creator.ts has the rules). */
  badges: z.array(z.enum(BADGE_IDS)).max(MAX_BADGES),
  prompts: z.array(cardSchema),
  /** Skills they posted, newest first. (Files from before skills have none.) */
  skills: z.array(skillCardSchema).optional(),
})

export const searchIndexFileSchema = z.object({ ...envelope, items: z.array(cardSchema) })

/** Every live skill, most popular first (impressions + 50 × used; newer first on ties). The app filters it by category. */
export const skillsFileSchema = z.object({ ...envelope, items: z.array(skillCardSchema) })

export const skillFileSchema = z.object({ ...envelope, skill: skillDetailSchema })

/** Counters for every live skill: [used, impressions]. */
export const skillStatsFileSchema = z.object({ ...envelope, skills: z.record(promptIdSchema, z.tuple([int, int])) })

export type FeedFile = z.infer<typeof feedFileSchema>
export type TrendingFile = z.infer<typeof trendingFileSchema>
export type PromptFile = z.infer<typeof promptFileSchema>
export type PromptStatsFile = z.infer<typeof promptStatsFileSchema>
export type SiteStatsFile = z.infer<typeof siteStatsFileSchema>
export type CreatorFile = z.infer<typeof creatorFileSchema>
export type SearchIndexFile = z.infer<typeof searchIndexFileSchema>
export type SkillsFile = z.infer<typeof skillsFileSchema>
export type SkillFile = z.infer<typeof skillFileSchema>
export type SkillStatsFile = z.infer<typeof skillStatsFileSchema>

/** Where each file lives, relative to the site root. */
export const FILE_PATHS = {
  feed: (sort: SortKey, scope: FeedScope, page: number) => `data/feed/${sort}/${scope}/${page}.json`,
  /** The folder holding one list's pages. */
  feedPages: (sort: SortKey, scope: FeedScope) => `data/feed/${sort}/${scope}/`,
  trending: (window: TrendWindow) => `data/trending/${window}.json`,
  prompt: (id: string) => `data/p/${id}.json`,
  promptStats: 'data/stats/prompts.json',
  siteStats: 'data/stats/site.json',
  creator: (handle: string) => `data/u/${handle}.json`,
  searchIndex: 'data/search/index.json',
  skills: 'data/skills/index.json',
  skill: (id: string) => `data/skills/${id}.json`,
  skillStats: 'data/stats/skills.json',
  /**
   * A prompt's page, or a skill's (IDs are never shared): what everyone opening /p/<slug>-<id> or /skills/<slug>-<id> gets,
   * with its own title, description, canonical link, link-preview tags and text, then the app (src/publisher/pages.ts).
   * (Until 2026-12-03 these were link-preview pages for bots only, at og/<id>.html; the weekly sweep deletes those.)
   */
  og: (id: string) => `page/${id}.html`,
  sitemap: 'sitemap.xml',
  /** An image of a prompt, or of a skill: IDs are never shared. */
  image: (itemId: string, imageId: string, size: 'full' | 'thumb', extension: 'webp' | 'jpg' = 'webp') =>
    `img/${itemId}/${imageId}${size === 'thumb' ? '-t' : ''}.${extension}`,
  /** The folder with an item's images: those the site shows, and no others. */
  imageFolder: (itemId: string) => `img/${itemId}/`,
  /** A creator's picture. A new picture gets a new name; the folder stays theirs. */
  avatar: (folder: string, file: string) => `img/avatars/${folder}/${file}`,
  /** The folder with a creator's picture in it: the one the site shows, and no other. */
  avatarFolder: (folder: string) => `img/avatars/${folder}/`,
} as const
