/**
 * Every abuse limit, timing and ranking constant in one place. (Content limits shared with the
 * frontend form live in src/contract/limits.ts.)
 */

export const RATE_LIMITS = {
  /**
   * New browsers counted as visitors per IP address. Over the limit they can still browse and like, and they are counted
   * when they check in again and there is room (schools, offices and mobile networks share addresses).
   */
  newVisitorsPerIp: { hour: 60, day: 300 },
  /** Likes and unlikes per browser. */
  likesPerVisitor: { minute: 30, day: 300 },
  /** Likes from one IP that are counted. Over the limit they are saved but not counted. */
  countedLikesPerIpPerPrompt: { day: 5 },
  countedLikesPerIp: { day: 200 },
  /** Copy clicks per browser (each prompt also counts once per browser per day). */
  copiesPerVisitor: { minute: 60 },
  /** A browser's heartbeats closer together than this are ignored. */
  heartbeatMinSeconds: 20,
  /** Impressions plus uses counted per browser. A person sees a few hundred cards a day at the very most. */
  countedPerVisitor: { day: 2000 },
  reportsPerVisitor: { day: 5 },
  uploadsPerUser: { hour: 20, day: 60 },
  /** A creator's picture: upload forms handed out, and pictures put to use (each at most this often). */
  avatarsPerUser: { hour: 6, day: 15 },
  submissionsPerUser: { day: 5, pending: 3 },
  handleChangeDays: 14,
  requestBodyBytes: 64 * 1024,
} as const

export const PRESENCE = {
  /** Heartbeat interval grows by one minute per this many live visitors... */
  visitorsPerStep: 1000,
  minIntervalSeconds: 60,
  /** ...up to this. Keeps heartbeat traffic flat as the audience grows. */
  maxIntervalSeconds: 300,
  /** Live = heartbeats within (2 × interval + grace). */
  graceSeconds: 30,
  keepRowsMinutes: 10,
} as const

export const UPLOADS = {
  slotMinutes: 15,
  /** Uploads never attached to a prompt are deleted after this. */
  unattachedHours: 24,
  /** How long private image links (review queue, my submissions) work. */
  privateLinkSeconds: 3600,
} as const

export const PUBLISHER = {
  rankingEveryMinutes: 5,
  leaseSeconds: 240,
  /** Prompt pages rewritten per run during the weekly full rebuild. */
  weeklyBatchSize: 200,
  /** The hourly job refreshes 1/24th of the "More like this" lists, so all of them daily. */
  relatedSlices: 24,
  /** Only the last 24 hours are read (Trending's "Today"). Impressions fill this table fast, so it stays short. */
  hourlyStatsKeepDays: 2,
  outboxBatch: 500,
  /** Creator pages written at a time: their cards and counters are read together. */
  creatorBatch: 100,
  /** Tally rows counted per run at most, so a run stays short even after an outage... */
  tallyBatch: 250_000,
  /** ...and batches of impressions and uses (up to 50 of them each). */
  tallyBatches: 20_000,
} as const

export const RANKING = {
  /** Points (Trending, its page and Popular): an impression is worth 1, a use this many. Ties go to the newer prompt. */
  usedWeight: 50,
  /** Trending looks at the last 7 days, each day worth 80% of the next. */
  trendingDays: 7,
  trendingDayDecay: 0.8,
  /**
   * Popular (the default list) adds points per like: one is worth three uses. Copies aren't added: each is a use
   * already, and would count twice.
   */
  popularLikeWeight: 150,
  /** Underrated, and "More like this": a copy says more than a like. */
  copyWeight: 2,
  /** Underrated: new prompts start at the site's average rate, as if this many people had seen them. */
  underratedPriorSeen: 200,
  defaultRate: 0.05,
  /** Similar-prompt threshold for the review queue (trigram similarity, 0–1). */
  similarityThreshold: 0.12,
} as const

export function heartbeatInterval(live: number): number {
  const steps = Math.floor(Math.max(0, live) / PRESENCE.visitorsPerStep)
  return Math.min(PRESENCE.maxIntervalSeconds, PRESENCE.minIntervalSeconds * (1 + steps))
}
