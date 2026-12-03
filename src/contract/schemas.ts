/**
 * Every request and response of the API (`/api/*`).
 */
import { z } from 'zod'
import { IMAGE_ROLES, ITEM_KINDS, PROMPT_STATUSES, PROMPT_TYPES, REPORT_REASONS, TOOLS } from './catalog'
import type { Credit, CreditDetail } from './credit'
import { IMAGE_LIMITS, CONTENT_LIMITS as L } from './limits'
import { HANDLE_PATTERN, isHttpUrl, PROMPT_ID_PATTERN, TAG_PATTERN, UPLOAD_ID_PATTERN, withoutHidden } from './text'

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
    /**
     * Sent with the browser's first heartbeat of each IST day (and only then): where it first came from (?ref= or the
     * referring site, 'direct' if neither), as it kept it from its first visit. The server cleans it (src/contract/sources.ts)
     * and records the day. Without it, nothing about the day is written.
     */
    source: z.string().max(200).optional(),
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

/** An image of a prompt or a skill: a fresh upload (`uploadId`) or one it already has (`imageId`, when editing). */
export const itemImageRequest = z
  .object({
    uploadId: uploadIdSchema.optional(),
    imageId: imageIdSchema.optional(),
    role: z.enum(IMAGE_ROLES).default('result'),
    alt: z.string().trim().max(L.alt, `Keep the description under ${L.alt} characters`).default(''),
  })
  .refine((v) => Boolean(v.uploadId) !== Boolean(v.imageId), 'Each image needs an uploadId or an imageId')

/** All of them, in their order. The first one is the cover. */
const itemImages = z.array(itemImageRequest).max(L.images, `Up to ${L.images} images`)

const whatItDoes = z
  .string()
  .trim()
  .min(L.whatItDoes.min, 'Describe the result in one short sentence')
  .max(L.whatItDoes.max, `Keep it under ${L.whatItDoes.max} characters`)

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
  whatItDoes,
  tools: z
    .array(z.enum(TOOLS))
    .min(1, 'Pick at least one tool it works with')
    .max(L.tools, `Pick up to ${L.tools} tools`)
    .refine(unique, 'Each tool only once'),
  tags: z.array(tagSchema).max(L.tags, `Up to ${L.tags} tags`).refine(unique, 'Each tag only once').default([]),
  images: itemImages.default([]),
  videoUrl: z.union([z.literal(''), httpUrlSchema]).default(''),
  sampleOutput: z.string().trim().max(L.sampleOutput, 'Sample output can be up to 2,000 characters').default(''),
  tips: z.string().trim().max(L.tips, `Tips can be up to ${L.tips} characters`).default(''),
  settings: z.string().trim().max(L.settings, 'Keep settings to one short line').default(''),
})

/**
 * A skill that a creator shares: what it is, its SKILL.md, and how to install it. Agents do what it says, so nothing in it
 * is out of sight.
 */
export const skillRequest = z.object({
  name: z
    .string()
    .overwrite(withoutHidden)
    .trim()
    .min(L.skill.name.min, 'Give it a name of at least 3 characters')
    .max(L.skill.name.max, `Keep the name under ${L.skill.name.max} characters`),
  type: z.enum(PROMPT_TYPES, { message: 'Pick what this skill is for' }),
  whatItDoes,
  body: z
    .string()
    .overwrite(withoutHidden)
    .trim()
    .min(L.skill.body.min, 'The SKILL.md needs at least 20 characters')
    .max(L.skill.body.max, 'A SKILL.md can be up to 16,000 characters'),
  /** What installs it, to copy. Without one, its page says how to do it by hand. */
  command: z
    .string()
    .overwrite(withoutHidden)
    .trim()
    .max(L.skill.command, `Keep the command under ${L.skill.command} characters`)
    .default(''),
  requirements: z
    .string()
    .overwrite(withoutHidden)
    .trim()
    .max(L.skill.requirements, `Keep it under ${L.skill.requirements} characters`)
    .default(''),
  images: itemImages.default([]),
})

/** Admin: the images of something published, all of them in their order. What is left out is deleted. */
export const itemImagesRequest = z.object({
  images: itemImages,
  /** Those it had when the editor opened. If it has others by now, nothing changes: somebody else was faster. */
  before: z.array(imageIdSchema).optional(),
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

/** An address in a credit: a commit-pinned GitHub file can be long. */
const creditUrlSchema = z
  .string()
  .trim()
  .max(L.credit.url, 'That link is too long')
  .refine(isHttpUrl, 'Use a full link starting with https://')

/** Empty counts as left out. */
const optionalText = (max: number, message: string) => z.string().trim().max(max, message).default('')
const optionalUrl = z.union([z.literal(''), creditUrlSchema]).default('')

/** Who made it and where it is from (admin, and the import). Everything but the authors may be left out. */
export const creditRequest = z.object({
  authors: z
    .array(
      z.object({
        name: z.string().trim().min(1, 'Who made it?').max(L.credit.name, 'That name is too long'),
        url: optionalUrl,
      }),
    )
    .min(1, 'Name at least one author')
    .max(L.credit.authors, `Up to ${L.credit.authors} authors`),
  sourceUrl: optionalUrl,
  license: optionalText(L.credit.license, 'Use the short name, such as MIT'),
  licenseUrl: optionalUrl,
  changes: optionalText(L.credit.changes, 'Keep it to one sentence'),
  notice: optionalText(L.credit.notice, 'That notice is too long'),
})

/** Admin: the Admin choice flag, and the credit (null takes it away). What is left out stays as it is. */
export const curationRequest = z
  .object({
    adminChoice: z.boolean().optional(),
    credit: creditRequest.nullable().optional(),
  })
  .refine((v) => v.adminChoice !== undefined || v.credit !== undefined, 'Nothing to change')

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

/** Who made it, when it isn't the poster's own work: what a card shows... */
export const creditSchema = z.object({
  authors: z.array(z.object({ name: z.string(), url: z.string().optional() })).min(1),
  sourceUrl: z.string().optional(),
  license: z.string().optional(),
}) satisfies z.ZodType<Credit>

/** ...and what its page does. */
export const creditDetailSchema = creditSchema.extend({
  licenseUrl: z.string().optional(),
  changes: z.string().optional(),
  notice: z.string().optional(),
}) satisfies z.ZodType<CreditDetail>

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
  /** Who posted it. Who made it, if that is somebody else, is in `credit`. */
  author: authorSchema,
  credit: creditSchema.optional(),
  /** Picked by the admin. Left out otherwise. */
  adminChoice: z.literal(true).optional(),
  publishedAt: z.iso.datetime(),
})

export const promptDetailSchema = cardSchema.extend({
  tips: z.string().optional(),
  settings: z.string().optional(),
  videoUrl: z.string().optional(),
  credit: creditDetailSchema.optional(),
})

/** One way to install a skill, or one step of it: a command to copy, or words. */
export const installStepSchema = z.object({
  label: z.string(),
  command: z.string().optional(),
  text: z.string().optional(),
})

/** An instruction pack for AI agents, as its card shows it. */
export const skillCardSchema = z.object({
  id: promptIdSchema,
  slug: z.string(),
  name: z.string(),
  /** The same categories as prompts. */
  type: z.enum(PROMPT_TYPES),
  whatItDoes: z.string(),
  /** What it made. Left out when it has none. */
  images: z.array(publicImageSchema).optional(),
  /** The first command that installs it, for the card's copy button. Some are installed by hand. */
  command: z.string().optional(),
  /** What it is written in, when that isn't English. */
  language: z.string().optional(),
  author: authorSchema,
  credit: creditSchema.optional(),
  adminChoice: z.literal(true).optional(),
  publishedAt: z.iso.datetime(),
})

export const skillDetailSchema = skillCardSchema.extend({
  /** Its SKILL.md. */
  body: z.string(),
  install: z.array(installStepSchema),
  requirements: z.string().optional(),
  caveats: z.array(z.string()),
  credit: creditDetailSchema.optional(),
})

/** A skill's counters: how often its card was seen and how many used it, counted like a prompt's. */
export const skillStatsSchema = z.object({ impressions: int, used: int })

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
  contentType: z.enum(IMAGE_LIMITS.contentTypes, { message: 'Images must be WebP or JPEG' }).default('image/webp'),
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

/** A skill of one's own, whatever its state. */
export const skillSubmissionSchema = skillDetailSchema.omit({ publishedAt: true }).extend({
  status: z.enum(PROMPT_STATUSES),
  rejectReason: z.string().nullable(),
  removedReason: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  publishedAt: z.iso.datetime().nullable(),
  stats: skillStatsSchema,
})

export const mySkillsResponse = z.object({ items: z.array(skillSubmissionSchema) })

export const similarPromptSchema = z.object({ prompt: cardSchema, similarity: z.number().min(0).max(1) })

/** Who shared what is waiting. `approvedCount`: how many prompts and skills of theirs are published. */
export const queueAuthorSchema = authorSchema.extend({ banned: z.boolean(), approvedCount: int })

export const queueItemSchema = z.object({
  submission: submissionSchema,
  author: queueAuthorSchema,
  similar: z.array(similarPromptSchema),
})

export const skillQueueItemSchema = z.object({ submission: skillSubmissionSchema, author: queueAuthorSchema })

/** What is waiting: prompts, and skills (a list of their own), each oldest first. */
export const queueResponse = z.object({ items: z.array(queueItemSchema), skills: z.array(skillQueueItemSchema) })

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

/** A published prompt or skill, with what the admin can set on it. */
export const curationItemSchema = z.object({
  kind: z.enum(ITEM_KINDS),
  id: promptIdSchema,
  slug: z.string(),
  title: z.string(),
  type: z.enum(PROMPT_TYPES),
  /** Those that are on the site. (The editor reads all of them: `itemImagesResponse`.) */
  images: z.array(publicImageSchema),
  author: authorSchema,
  adminChoice: z.boolean(),
  credit: creditDetailSchema.nullable(),
  publishedAt: z.iso.datetime(),
})

/** What is an Admin choice or credited, newest first; or, searching, whatever has the words in its title (admin). */
export const curationResponse = z.object({ items: z.array(curationItemSchema) })

/**
 * Every image of something published, in their order (admin). One that isn't on the site yet comes with short-lived
 * private links.
 */
export const itemImagesResponse = z.object({ images: z.array(publicImageSchema) })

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
export type ItemImageRequest = z.input<typeof itemImageRequest>
export type ItemImageInput = z.output<typeof itemImageRequest>
export type ItemImagesRequest = z.input<typeof itemImagesRequest>
export type ItemImagesInput = z.output<typeof itemImagesRequest>
export type PromptRequest = z.input<typeof promptRequest>
export type PromptInput = z.output<typeof promptRequest>
export type SkillRequest = z.input<typeof skillRequest>
export type SkillInput = z.output<typeof skillRequest>
export type ProfileInput = z.output<typeof profileRequest>
export type AvatarRequest = z.input<typeof avatarRequest>
export type UploadRequest = z.input<typeof uploadRequest>
export type RejectRequest = z.input<typeof rejectRequest>
export type CreditRequest = z.input<typeof creditRequest>
export type CreditInput = z.output<typeof creditRequest>
export type CurationRequest = z.input<typeof curationRequest>
export type CurationInput = z.output<typeof curationRequest>

export type Stats = z.infer<typeof statsSchema>
export type Author = z.infer<typeof authorSchema>
export type PublicImage = z.infer<typeof publicImageSchema>
export type Card = z.infer<typeof cardSchema>
export type PromptDetail = z.infer<typeof promptDetailSchema>
export type InstallStep = z.infer<typeof installStepSchema>
export type SkillCard = z.infer<typeof skillCardSchema>
export type SkillDetail = z.infer<typeof skillDetailSchema>
export type SkillStats = z.infer<typeof skillStatsSchema>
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
export type SkillSubmission = z.infer<typeof skillSubmissionSchema>
export type MySkillsResponse = z.infer<typeof mySkillsResponse>
export type SimilarPrompt = z.infer<typeof similarPromptSchema>
export type QueueAuthor = z.infer<typeof queueAuthorSchema>
export type QueueItem = z.infer<typeof queueItemSchema>
export type SkillQueueItem = z.infer<typeof skillQueueItemSchema>
export type QueueResponse = z.infer<typeof queueResponse>
export type ItemImagesResponse = z.infer<typeof itemImagesResponse>
export type ReportItem = z.infer<typeof reportItemSchema>
export type ReportsResponse = z.infer<typeof reportsResponse>
export type CurationItem = z.infer<typeof curationItemSchema>
export type CurationResponse = z.infer<typeof curationResponse>
export type AvatarsResponse = z.infer<typeof avatarsResponse>
export type HealthResponse = z.infer<typeof healthResponse>
export type ErrorResponse = z.infer<typeof errorResponse>
