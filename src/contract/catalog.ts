/**
 * Fixed lists shared by the backend and the frontend.
 * Edit here, then run `npm run sync:contract` to copy the contract into the frontend.
 */

export const PROMPT_TYPES = [
  'image',
  'video',
  'writing',
  'coding',
  'audio',
  'learning',
  'business',
  'productivity',
  'fun',
  'other',
] as const
export type PromptType = (typeof PROMPT_TYPES)[number]

export const TYPE_FILTERS = ['all', ...PROMPT_TYPES] as const
export type TypeFilter = (typeof TYPE_FILTERS)[number]

/**
 * What a feed lists: all prompts, those of one type, or (`choice`) the ones the admin picked, whatever their type. A
 * picked prompt is on All and on its type's lists as well.
 */
export const FEED_SCOPES = [...TYPE_FILTERS, 'choice'] as const
export type FeedScope = (typeof FEED_SCOPES)[number]

/**
 * Every sort lists every live prompt in its scope (all, or one type); a sort only changes the order.
 * `popular` is the default list: most seen, used and liked first (src/core/ranking.ts).
 */
export const SORT_KEYS = ['popular', 'trending', 'underrated', 'copied', 'top', 'new'] as const
export type SortKey = (typeof SORT_KEYS)[number]

export const TREND_WINDOWS = ['day', 'week', 'month', 'all'] as const
export type TrendWindow = (typeof TREND_WINDOWS)[number]

/** What is shared, reviewed, published and counted. An ID belongs to one or the other, never to both. */
export const ITEM_KINDS = ['prompt', 'skill'] as const
export type ItemKind = (typeof ITEM_KINDS)[number]

export const IMAGE_ROLES = ['result', 'input'] as const
export type ImageRole = (typeof IMAGE_ROLES)[number]

export const PROMPT_STATUSES = ['pending', 'published', 'rejected', 'removed'] as const
export type PromptStatus = (typeof PROMPT_STATUSES)[number]

/** "Works with" options. */
export const TOOLS = [
  'ChatGPT',
  'Claude',
  'Gemini',
  'Grok',
  'DeepSeek',
  'Perplexity',
  'Any chatbot',
  'Midjourney',
  'GPT Image',
  'Flux',
  'Stable Diffusion',
  'Ideogram',
  'Sora',
  'Veo',
  'Runway',
  'Kling',
  'Suno',
  'Udio',
  'ElevenLabs',
  'Lyria',
] as const
export type Tool = (typeof TOOLS)[number]

export const REPORT_REASONS = [
  'Spam or self-promotion',
  'Copied from someone else',
  'Harmful or inappropriate',
  "Doesn't work",
  'Something else',
] as const
export type ReportReason = (typeof REPORT_REASONS)[number]

/** Handles that can never be claimed (they collide with pages or look official). */
export const RESERVED_HANDLES: ReadonlySet<string> = new Set([
  'admin',
  'administrator',
  'api',
  'data',
  'img',
  'og',
  'share',
  'profile',
  'saved',
  'skills',
  'trending',
  'about',
  'help',
  'support',
  'underrated',
  'underratedprompt',
  'underratedprompts',
  'moderator',
  'official',
  'root',
  'system',
])
