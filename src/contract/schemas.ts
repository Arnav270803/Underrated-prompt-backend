/**
 * Every request and response of the API (`/api/*`).
 */
import { z } from 'zod'
import { IMAGE_ROLES, PROMPT_STATUSES, PROMPT_TYPES, REPORT_REASONS, TOOLS } from './catalog'
import { IMAGE_LIMITS, CONTENT_LIMITS as L } from './limits'
import { HANDLE_PATTERN, isHttpUrl, PROMPT_ID_PATTERN, TAG_PATTERN, UPLOAD_ID_PATTERN } from './text'

const int = z.number().int().nonnegative()
const unique = <T>(items: T[]) => new Set(items).size === items.length

/* ---------------------------------------------------------------- building blocks */

export const promptIdSchema = z.string().regex(PROMPT_ID_PATTERN, 'Not a valid prompt ID')
export const imageIdSchema = promptIdSchema
export const uploadIdSchema = z.string().regex(UPLOAD_ID_PATTERN, 'Not a valid upload ID')
export const visitorIdSchema = z.uuid({ message: 'Not a valid visitor ID' })

export const handleSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(HANDLE_PATTERN, '3–24 characters: lowercase letters, numbers, dots or underscores, starting with a letter')

export const tagSchema = z.string().regex(TAG_PATTERN, 'Tags use lowercase letters, numbers and dashes')

export const httpUrlSchema = z
  .string()
  .trim()
  .max(L.linkLength, 'That link is too long')
  .refine(isHttpUrl, 'Use a full link starting with https://')

/* ---------------------------------------------------------------- requests */

/** What this browser did since it last checked in, at most `eventsPerBatch` of it. */
const promptIds = z.array(promptIdSchema).max(L.eventsPerBatch, `At most ${L.eventsPerBatch} at a time`).default([])

/**
 * A heartbeat, or (`leaving`) what's left to report as the page is hidden or closes. Items are named by ID only, so
 * whatever is published as a row of `prompts` is counted the same way.
 */
export const heartbeatRequest = z
  .object({
    /** Cards seen: at least half on screen for a second (impressions). */
    seen: promptIds,
    /** Prompts used: page opened, copied, or opened in an AI tool. */
    used: promptIds,
    /** What tabs opened before impressions existed call `used`. */
    viewed: promptIds,
    /** A beacon can't carry headers, so it has the visitor ID here. Otherwise it's in X-Visitor-Id. */
    visitorId: visitorIdSchema.optional(),
    /** Sent by a page that is hidden or closing: its events count, but the browser isn't marked live. */
    leaving: z.boolean().default(false),
    /**
     * This browser keeps nothing between pages (localStorage and cookies are both blocked), so its ID is new on every
     * load. It can be live, but it is never counted: it would be a new visitor each time.
     */
    temporary: z.boolean().default(false),
  })
  .refine((v) => v.seen.length + v.used.length + v.viewed.length <= L.eventsPerBatch, {
    message: `At most ${L.eventsPerBatch} at a time`,
    path: ['seen'],
  })

export const reportRequest = z.object({
  promptId: promptIdSchema,
  reason: z.enum(REPORT_REASONS, { message: 'Pick a reason' }),
  note: z.string().trim().max(L.reportNote).default(''),
})

export const profileRequest = z.object({
  handle: handleSchema,
  displayName: z.string().trim().min(1, 'Add a display name').max(L.displayName, 'Keep it under 40 characters'),
  bio: z.string().trim().max(L.bio, `Keep your bio under ${L.bio} characters`).default(''),
  links: z.array(httpUrlSchema).max(L.links, `Up to ${L.links} links`).default([]),
})

/** An image on a prompt: a fresh upload (`uploadId`) or one the prompt already has (`imageId`, when editing). */
export const promptImageRequest = z
  .object({
    uploadId: uploadIdSchema.optional(),
    imageId: imageIdSchema.optional(),
    role: z.enum(IMAGE_ROLES),
    alt: z.string().trim().max(L.alt).default(''),
  })
  .refine((v) => Boolean(v.uploadId) !== Boolean(v.imageId), 'Each image needs an uploadId or an imageId')

export const promptRequest = z.object({
  title: z
    .string()
    .trim()
    .min(L.title.min, 'Give it a title of at least 5 characters')
    .max(L.title.max, `Keep the title under ${L.title.max} characters`),
  body: z
    .string()
    .trim()
    .min(L.body.min, 'The prompt needs at least 20 characters')
    .max(L.body.max, 'Prompts can be up to 8,000 characters'),
  type: z.enum(PROMPT_TYPES, { message: 'Pick what this prompt is for' }),
  whatItDoes: z
    .string()
    .trim()
    .min(L.whatItDoes.min, 'Describe the result in one short sentence')
    .max(L.whatItDoes.max, `Keep it under ${L.whatItDoes.max} characters`),
  tools: z
    .array(z.enum(TOOLS))
    .min(1, 'Pick at least one tool it works with')
    .max(L.tools, `Pick up to ${L.tools} tools`)
    .refine(unique, 'Each tool only once'),
  tags: z.array(tagSchema).max(L.tags, `Up to ${L.tags} tags`).refine(unique, 'Each tag only once').default([]),
  images: z.array(promptImageRequest).max(L.images, `Up to ${L.images} images`).default([]),
  videoUrl: z.union([z.literal(''), httpUrlSchema]).default(''),
  sampleOutput: z.string().trim().max(L.sampleOutput, 'Sample output can be up to 2,000 characters').default(''),
  tips: z.string().trim().max(L.tips, `Tips can be up to ${L.tips} characters`).default(''),
  settings: z.string().trim().max(L.settings, 'Keep settings to one short line').default(''),
})

/**
 * A creator's own picture, in two steps: ask for an upload form (POST), send the file through it, then say it's there
 * (PUT). Both name the kind of file the browser made: WebP, or JPEG where it can't make WebP.
 */
export const avatarRequest = z.object({
  contentType: z.enum(IMAGE_LIMITS.contentTypes, { message: 'Pictures must be WebP or JPEG' }).default('image/webp'),
})

/** Removing a published prompt: the creator sees the reason, so one is required. */
export const moderationRequest = z.object({
  reason: z.string().trim().min(3, 'Give a short reason').max(L.moderationReason),
})

/** Rejecting a submission: a reason is optional (the creator sees it when there is one). */
export const rejectRequest = z.object({
  reason: z
    .string()
    .trim()
    .max(L.moderationReason, `Keep the reason under ${L.moderationReason} characters`)
    .default(''),
})

export const resolveReportRequest = z.object({
  action: z.enum(['dismiss', 'actioned']),
})

export const banRequest = z.object({
  reason: z.string().trim().max(L.moderationReason).default(''),
})

/* ---------------------------------------------------------------- shared shapes in responses and files */

export const statsSchema = z.object({
  likes: int,
  copies: int,
  /** Times its card was seen: once per browser per day. */
  impressions: int,
  /** People who used it (opened, copied, or opened it in an AI tool): once per browser per day. */
  used: int,
})

/** A creator's counters, over every approved prompt of theirs. */
export const creatorTotalsSchema = statsSchema.extend({ prompts: int })

/** A category's share of a creator's prompts, in whole percent. */
export const makesShareSchema = z.object({ type: z.enum(PROMPT_TYPES), percent: int.max(100) })

export const authorSchema = z.object({
  handle: z.string(),
  displayName: z.string(),
  /** Their picture. Left out when they have none (the site then draws the mark made from their handle). */
  avatarUrl: z.string().optional(),
})

export const publicImageSchema = z.object({
  id: imageIdSchema,
  /** Full-size image (detail page). */
  url: z.string(),
  /** Card-size image (grids). */
  thumbUrl: z.string(),
  width: int,
  height: int,
  role: z.enum(IMAGE_ROLES),
  alt: z.string(),
})

/** What a prompt card in any grid needs, including the full text so "Copy prompt" works from the card. */
export const cardSchema = z.object({
  id: promptIdSchema,
  slug: z.string(),
  title: z.string(),
  type: z.enum(PROMPT_TYPES),
  whatItDoes: z.string(),
  body: z.string(),
  variables: z.array(z.string()),
  tools: z.array(z.string()),
  tags: z.array(z.string()),
  images: z.array(publicImageSchema),
  sampleOutput: z.string().optional(),
  author: authorSchema,
  publishedAt: z.iso.datetime(),
})

export const promptDetailSchema = cardSchema.extend({
  tips: z.string().optional(),
  settings: z.string().optional(),
  videoUrl: z.string().optional(),
})

export const profileSchema = z.object({
  handle: z.string(),
  displayName: z.string(),
  bio: z.string(),
  links: z.array(z.string()),
  joinedAt: z.iso.datetime(),
  /** Their picture, or null. In your own profile it may be a short-lived private link, until the site has it. */
  avatarUrl: z.string().nullable(),
})

/* ---------------------------------------------------------------- responses */

export const heartbeatResponse = z.object({
  /** Unique visitors: browsers counted, each once, ever. This one included, if it counts. */
  visitors: int,
  /** Browsers on the site right now. */
  live: int,
  /** Seconds until the next heartbeat. Grows as the live audience grows. */
  next: int,
})

export const likeResponse = z.object({ liked: z.boolean() })
export const copyResponse = z.object({ counted: z.boolean() })
export const okResponse = z.object({ ok: z.literal(true) })

export const meResponse = z.object({
  profile: profileSchema.nullable(),
  isAdmin: z.boolean(),
  banned: z.boolean(),
})

export const handleResponse = z.object({ handle: z.string(), available: z.boolean() })

export const presignedPostSchema = z.object({
  url: z.string(),
  fields: z.record(z.string(), z.string()),
  maxBytes: int,
  maxSide: int,
})

/** Which kind of image the browser made: WebP, or JPEG where it can't make WebP. */
export const uploadRequest = z.object({
  contentType: z.enum(IMAGE_LIMITS.contentTypes).default('image/webp'),
})

export const uploadSlotResponse = z.object({
  uploadId: uploadIdSchema,
  expiresAt: z.iso.datetime(),
  contentType: z.enum(IMAGE_LIMITS.contentTypes),
  full: presignedPostSchema,
  thumb: presignedPostSchema,
})

/** A signed form for one picture: it fixes the file's name, type and biggest size. */
export const avatarSlotResponse = z.object({
  contentType: z.enum(IMAGE_LIMITS.contentTypes),
  expiresAt: z.iso.datetime(),
  upload: presignedPostSchema,
})

export const submissionSchema = promptDetailSchema.omit({ publishedAt: true }).extend({
  status: z.enum(PROMPT_STATUSES),
  rejectReason: z.string().nullable(),
  removedReason: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  publishedAt: z.iso.datetime().nullable(),
  stats: statsSchema,
})

export const mySubmissionsResponse = z.object({ items: z.array(submissionSchema) })

export const similarPromptSchema = z.object({ prompt: cardSchema, similarity: z.number().min(0).max(1) })

export const queueItemSchema = z.object({
  submission: submissionSchema,
  author: authorSchema.extend({ banned: z.boolean(), approvedCount: int }),
  similar: z.array(similarPromptSchema),
})

export const queueResponse = z.object({ items: z.array(queueItemSchema) })

export const reportItemSchema = z.object({
  id: z.string(),
  reason: z.string(),
  note: z.string(),
  createdAt: z.iso.datetime(),
  /** Open reports on the same prompt, including this one. */
  openReportsOnPrompt: int,
  prompt: z.object({
    id: promptIdSchema,
    slug: z.string(),
    title: z.string(),
    status: z.enum(PROMPT_STATUSES),
    author: authorSchema.extend({ banned: z.boolean() }),
  }),
})

export const reportsResponse = z.object({ items: z.array(reportItemSchema) })

/** Creators' pictures, newest first (admin). */
export const avatarsResponse = z.object({
  items: z.array(
    z.object({
      handle: z.string(),
      displayName: z.string(),
      avatarUrl: z.string(),
      changedAt: z.iso.datetime(),
      banned: z.boolean(),
    }),
  ),
})

export const healthResponse = z.object({
  ok: z.literal(true),
  surface: z.string(),
  time: z.iso.datetime(),
  /** Where the API found the visitor's IP (never the IP itself). Behind CloudFront: "cloudfront-viewer-address". */
  ipSource: z.string(),
})

export const errorResponse = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    /** First problem per form field, for showing under each input. */
    fields: z.record(z.string(), z.string()).optional(),
  }),
})

/* ---------------------------------------------------------------- types */

export type HeartbeatRequest = z.input<typeof heartbeatRequest>
export type ReportRequest = z.input<typeof reportRequest>
export type ProfileRequest = z.input<typeof profileRequest>
export type PromptImageRequest = z.input<typeof promptImageRequest>
export type PromptRequest = z.input<typeof promptRequest>
export type PromptInput = z.output<typeof promptRequest>
export type ProfileInput = z.output<typeof profileRequest>
export type AvatarRequest = z.input<typeof avatarRequest>
export type UploadRequest = z.input<typeof uploadRequest>
export type RejectRequest = z.input<typeof rejectRequest>

export type Stats = z.infer<typeof statsSchema>
export type Author = z.infer<typeof authorSchema>
export type PublicImage = z.infer<typeof publicImageSchema>
export type Card = z.infer<typeof cardSchema>
export type PromptDetail = z.infer<typeof promptDetailSchema>
export type Profile = z.infer<typeof profileSchema>
export type HeartbeatResponse = z.infer<typeof heartbeatResponse>
export type LikeResponse = z.infer<typeof likeResponse>
export type CopyResponse = z.infer<typeof copyResponse>
export type MeResponse = z.infer<typeof meResponse>
export type HandleResponse = z.infer<typeof handleResponse>
export type PresignedPost = z.infer<typeof presignedPostSchema>
export type UploadSlotResponse = z.infer<typeof uploadSlotResponse>
export type AvatarSlotResponse = z.infer<typeof avatarSlotResponse>
export type Submission = z.infer<typeof submissionSchema>
export type MySubmissionsResponse = z.infer<typeof mySubmissionsResponse>
export type SimilarPrompt = z.infer<typeof similarPromptSchema>
export type QueueItem = z.infer<typeof queueItemSchema>
export type QueueResponse = z.infer<typeof queueResponse>
export type ReportItem = z.infer<typeof reportItemSchema>
export type ReportsResponse = z.infer<typeof reportsResponse>
export type AvatarsResponse = z.infer<typeof avatarsResponse>
export type HealthResponse = z.infer<typeof healthResponse>
export type ErrorResponse = z.infer<typeof errorResponse>
