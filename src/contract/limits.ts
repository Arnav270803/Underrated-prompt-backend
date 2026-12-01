/**
 * Content limits shared with the frontend form. (Abuse and rate limits live in src/core/limits.ts.)
 */
export const CONTENT_LIMITS = {
  title: { min: 5, max: 80 },
  body: { min: 20, max: 8000 },
  whatItDoes: { min: 10, max: 200 },
  sampleOutput: 2000,
  tips: 500,
  settings: 120,
  alt: 200,
  tags: 5,
  tagLength: 24,
  tools: 6,
  /** Example images of one prompt or skill. */
  images: 4,
  handle: { min: 3, max: 24 },
  displayName: 40,
  bio: 160,
  links: 3,
  linkLength: 300,
  reportNote: 500,
  moderationReason: 300,
  /** Impressions and uses reported in one request, together. */
  eventsPerBatch: 50,
  /** Who made it, when it isn't the poster's own work. */
  credit: { authors: 10, name: 80, url: 500, license: 80, changes: 300, notice: 6000 },
  /** A skill that a creator shares. (Its body has to fit into a request: RATE_LIMITS.requestBodyBytes.) */
  skill: { name: { min: 3, max: 60 }, body: { min: 20, max: 16_000 }, command: 400, requirements: 300 },
  /** What the import may post: an author's own text, as it is, so longer than what is typed into the share form. */
  imported: { body: 100_000, steps: 8, caveats: 8, line: 400 },
} as const

/**
 * Example images arrive as two files made in the browser: a card-size thumbnail and the full image. (The picked file
 * itself, whatever its kind and size, never leaves the browser.)
 */
export const IMAGE_LIMITS = {
  /** WebP where the browser can make it; JPEG otherwise (Safari can't encode WebP). */
  contentType: 'image/webp',
  contentTypes: ['image/webp', 'image/jpeg'],
  full: { maxSide: 1600, maxBytes: 1_500_000 },
  thumb: { maxSide: 640, maxBytes: 300_000 },
} as const

/** A creator's picture: one square file, cropped and shrunk in the browser. */
export const AVATAR_LIMITS = {
  /** Exactly this many pixels on each side. */
  side: 256,
  /** What the browser aims for (it lowers the quality until it gets there)... */
  targetBytes: 50_000,
  /** ...and the most the server takes. */
  maxBytes: 60_000,
} as const

export const FEED_LIMITS = {
  /** Cards per feed page. A feed has as many pages as it needs: every live prompt in its scope is listed. */
  pageSize: 20,
  trendingSize: 15,
  related: 5,
} as const
