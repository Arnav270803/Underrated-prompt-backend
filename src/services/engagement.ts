/**
 * Anonymous actions: heartbeats (Visitors/Live counters, impressions and uses), likes, copies, reports.
 * Each one is a few small inserts; the publisher adds the tallies up once a minute.
 */
import type { CopyResponse, HeartbeatResponse, LikeResponse, ReportRequest } from '../contract/schemas'
import { fail } from '../core/errors'
import { ipHash, isTestClient, looksLikeBot } from '../core/ip'
import { RATE_LIMITS } from '../core/limits'
import { addMs, endOfUtcDay, HOUR, MINUTE, utcDay, utcHour, utcMinute } from '../core/time'
import {
  addTally,
  deleteLike,
  findVisitor,
  getSiteStats,
  insertLike,
  markLikeCounted,
  markVisitorCounted,
  recordCopy,
  recordEvents,
  registerVisitor,
  touchPresence,
  type VisitorEvents,
} from '../db/sql/engagement'
import { insertReport } from '../db/sql/moderation'
import { getPromptStatus } from '../db/sql/prompts'
import { bumpCounter } from '../db/sql/rate'
import type { Queryable } from '../db/types'
import type { Deps, Visitor } from './types'

export function createEngagementService({ db, config, clock }: Deps) {
  const scramble = (ip: string, now: Date) => ipHash(ip, config.IP_HASH_SECRET, utcDay(now))

  async function limit(q: Queryable, key: string, max: number, expiresAt: Date, message?: string) {
    if ((await bumpCounter(q, key, expiresAt)) > max) throw fail.rateLimited(message)
  }

  async function knownVisitor(q: Queryable, visitorId: string): Promise<{ counted: boolean }> {
    const known = await findVisitor(q, visitorId)
    if (!known) throw fail.unknownVisitor()
    return known
  }

  async function publishedPrompt(q: Queryable, promptId: string) {
    if ((await getPromptStatus(q, promptId)) !== 'published') throw fail.notFound('That prompt was not found.')
  }

  async function siteCounters(): Promise<HeartbeatResponse> {
    const site = await getSiteStats(db)
    return { visitors: site.visitors, live: Math.max(1, site.live), next: site.heartbeat_seconds }
  }

  const count = (q: Queryable, visitorId: string, events: VisitorEvents, now: Date) =>
    recordEvents(q, utcDay(now), visitorId, events, now, RATE_LIMITS.countedPerVisitor.day)

  /**
   * Registers the browser (counted as a visitor unless its IP already brought in too many new browsers), marks it
   * live if it is, and counts what it saw and used since it last checked in. Bots leave no trace. A browser is
   * counted once, ever: the `visitors` primary key is its ID.
   *
   * Writes, for a browser already counted: its presence row, at most once per `heartbeatMinSeconds`, and for a batch
   * with something new in it one row of what it was counted for today and one waiting row per kind. Nothing else.
   * (The browser itself sends one heartbeat per interval, whatever its tabs and reloads.)
   */
  async function checkIn(visitor: Visitor, events: VisitorEvents, options: { live: boolean }): Promise<void> {
    if (looksLikeBot(visitor.userAgent)) return
    const now = clock()
    if (isTestClient(visitor.userAgent)) {
      // The smoke test: known to the server, so it can try likes and copies; never a visitor, never live.
      await registerVisitor(db, visitor.visitorId, now)
      return
    }
    const any = events.seen.length + events.used.length > 0
    await db.tx(async (q) => {
      // Too soon after this browser's last heartbeat (another tab), or leaving: presence stays as it is, but the
      // events still count, so they aren't lost.
      const fresh = options.live && (await touchPresence(q, visitor.visitorId, now, RATE_LIMITS.heartbeatMinSeconds))
      if (!fresh && !any) return
      const { isNew, counted: alreadyCounted } = await registerVisitor(q, visitor.visitorId, now)
      let counted = alreadyCounted
      if (isNew) {
        const ip = scramble(visitor.ip, now)
        const perHour = await bumpCounter(q, `nv:h:${ip}:${utcHour(now)}`, addMs(now, 2 * HOUR))
        const perDay = await bumpCounter(q, `nv:d:${ip}:${utcDay(now)}`, endOfUtcDay(now))
        if (perHour <= RATE_LIMITS.newVisitorsPerIp.hour && perDay <= RATE_LIMITS.newVisitorsPerIp.day) {
          await markVisitorCounted(q, visitor.visitorId)
          await addTally(q, null, 'visitor', 1, now)
          counted = true
        }
      }
      // Only from counted browsers, so made-up visitor IDs can't inflate the numbers.
      if (counted && any) await count(q, visitor.visitorId, events, now)
    })
  }

  return {
    /** A visible page checking in: see `checkIn`. Everyone, bots included, gets the counters back. */
    async heartbeat(visitor: Visitor, events: VisitorEvents): Promise<HeartbeatResponse> {
      await checkIn(visitor, events, { live: true })
      return siteCounters()
    },

    /** A page that was hidden or is closing: what it still had to report. It says nothing about being live. */
    async leave(visitor: Visitor, events: VisitorEvents): Promise<void> {
      if (events.seen.length + events.used.length) await checkIn(visitor, events, { live: false })
    },

    async like(visitor: Visitor, promptId: string): Promise<LikeResponse> {
      const now = clock()
      return db.tx(async (q) => {
        await knownVisitor(q, visitor.visitorId)
        await limit(
          q,
          `lk:m:${visitor.visitorId}:${utcMinute(now)}`,
          RATE_LIMITS.likesPerVisitor.minute,
          addMs(now, 2 * MINUTE),
        )
        await limit(q, `lk:d:${visitor.visitorId}:${utcDay(now)}`, RATE_LIMITS.likesPerVisitor.day, endOfUtcDay(now))
        await publishedPrompt(q, promptId)
        if (!(await insertLike(q, promptId, visitor.visitorId, now))) return { liked: true }

        // Saved either way; counted only within the per-IP limits.
        const ip = scramble(visitor.ip, now)
        const day = utcDay(now)
        const onPrompt = await bumpCounter(q, `lc:p:${ip}:${promptId}:${day}`, endOfUtcDay(now))
        if (onPrompt > RATE_LIMITS.countedLikesPerIpPerPrompt.day) return { liked: true }
        const total = await bumpCounter(q, `lc:i:${ip}:${day}`, endOfUtcDay(now))
        if (total > RATE_LIMITS.countedLikesPerIp.day) return { liked: true }
        await markLikeCounted(q, promptId, visitor.visitorId)
        await addTally(q, promptId, 'like', 1, now)
        return { liked: true }
      })
    },

    async unlike(visitor: Visitor, promptId: string): Promise<LikeResponse> {
      const now = clock()
      return db.tx(async (q) => {
        await knownVisitor(q, visitor.visitorId)
        await limit(
          q,
          `lk:m:${visitor.visitorId}:${utcMinute(now)}`,
          RATE_LIMITS.likesPerVisitor.minute,
          addMs(now, 2 * MINUTE),
        )
        await limit(q, `lk:d:${visitor.visitorId}:${utcDay(now)}`, RATE_LIMITS.likesPerVisitor.day, endOfUtcDay(now))
        const removed = await deleteLike(q, promptId, visitor.visitorId)
        if (removed?.counted) await addTally(q, promptId, 'like', -1, now)
        return { liked: false }
      })
    },

    /** A copy is a use too, whichever the browser reports first that day: one copy plus one open is one use. */
    async copy(visitor: Visitor, promptId: string): Promise<CopyResponse> {
      const now = clock()
      return db.tx(async (q) => {
        const known = await knownVisitor(q, visitor.visitorId)
        await limit(
          q,
          `cp:m:${visitor.visitorId}:${utcMinute(now)}`,
          RATE_LIMITS.copiesPerVisitor.minute,
          addMs(now, 2 * MINUTE),
        )
        await publishedPrompt(q, promptId)
        // The smoke test checks the route works without adding a copy to a real prompt.
        if (isTestClient(visitor.userAgent)) return { counted: false }
        if (known.counted) await count(q, visitor.visitorId, { seen: [], used: [promptId] }, now)
        return { counted: await recordCopy(q, utcDay(now), visitor.visitorId, promptId, now) }
      })
    },

    async report(visitor: Visitor, input: Required<ReportRequest>): Promise<{ ok: true }> {
      const now = clock()
      await db.tx(async (q) => {
        await knownVisitor(q, visitor.visitorId)
        await limit(
          q,
          `rp:d:${visitor.visitorId}:${utcDay(now)}`,
          RATE_LIMITS.reportsPerVisitor.day,
          endOfUtcDay(now),
          "You've sent several reports today. Thanks — we'll look at them.",
        )
        await publishedPrompt(q, input.promptId)
        const saved = await insertReport(q, {
          promptId: input.promptId,
          visitorId: visitor.visitorId,
          ipHash: scramble(visitor.ip, now),
          reason: input.reason,
          note: input.note,
          now,
        })
        if (!saved) throw fail.conflict('You already reported this prompt.')
      })
      return { ok: true }
    },
  }
}

export type EngagementService = ReturnType<typeof createEngagementService>
