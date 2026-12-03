/**
 * Anonymous actions: heartbeats (Visitors/Live counters, impressions and uses), likes, copies, reports. Each one is a
 * few small inserts. The publisher adds the tallies up once a minute; a new visitor is in the total at once.
 */

import type { CopyResponse, HeartbeatResponse, LikeResponse, ReportRequest } from '../contract/schemas'
import { cleanSource, SOURCE_DIRECT } from '../contract/sources'
import { fail } from '../core/errors'
import { ipHash, isTestClient, looksLikeBot } from '../core/ip'
import { RATE_LIMITS } from '../core/limits'
import { addMs, endOfUtcDay, HOUR, istDay, MINUTE, utcDay, utcHour, utcMinute } from '../core/time'
import {
  addTally,
  addToVisitors,
  deleteLike,
  deletePresence,
  findVisitor,
  getSiteStats,
  insertLike,
  insertVisitor,
  isPresent,
  markInTotal,
  markLikeCounted,
  recordCopy,
  recordEvents,
  touchPresence,
  type VisitorEvents,
} from '../db/sql/engagement'
import { insertReport } from '../db/sql/moderation'
import { getPromptStatus } from '../db/sql/prompts'
import { bumpCounter, readCounters } from '../db/sql/rate'
import { recordVisitorDay } from '../db/sql/visitor-days'
import type { Queryable } from '../db/types'
import type { Deps, Visitor } from './types'

export function createEngagementService({ db, config, clock }: Deps) {
  const scramble = (ip: string, now: Date) => ipHash(ip, config.IP_HASH_SECRET, utcDay(now))

  async function limit(q: Queryable, key: string, max: number, expiresAt: Date, message?: string) {
    if ((await bumpCounter(q, key, expiresAt)) > max) throw fail.rateLimited(message)
  }

  /** The browser, if it has checked in. One that keeps no ID is never registered: it is known while it is live. */
  async function knownVisitor(q: Queryable, visitorId: string): Promise<{ counted: boolean }> {
    const known = await findVisitor(q, visitorId)
    if (known) return known
    if (await isPresent(q, visitorId)) return { counted: false }
    throw fail.unknownVisitor()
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
   * Whether one more visitor may be counted from this IP address: each brings in so many an hour and a day, which bounds
   * what made-up IDs can do. If there is room, takes it. If there isn't, the browser can try again later.
   */
  async function takeRoomForVisitor(q: Queryable, address: string, now: Date): Promise<boolean> {
    const ip = scramble(address, now)
    const [hour, day] = [`nv:h:${ip}:${utcHour(now)}`, `nv:d:${ip}:${utcDay(now)}`]
    const [thisHour, today] = await readCounters(q, [hour, day])
    if (thisHour! >= RATE_LIMITS.newVisitorsPerIp.hour || today! >= RATE_LIMITS.newVisitorsPerIp.day) return false
    await bumpCounter(q, hour, addMs(now, 2 * HOUR))
    await bumpCounter(q, day, endOfUtcDay(now))
    return true
  }

  /**
   * Registers the browser, marks it live if it is, and counts what it saw and used since it last checked in. Bots leave
   * no trace.
   *
   * A browser is counted once, ever: its ID is the `visitors` primary key, and the total goes up in the transaction that
   * says in its row that it is counted. That is the first one, unless its address had brought in too many (then when
   * there is room), or it was counted before the total started again (then when it first comes back). Everything after
   * that only looks its row up.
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
      await insertVisitor(db, visitor.visitorId, { counted: false, now })
      return
    }
    if (visitor.temporary) {
      // Every load of its pages looks like somebody new, so it is no visitor, and what it sees and uses (once a day per
      // browser) can't be counted. It is live until the page with this ID goes away.
      if (options.live) await touchPresence(db, visitor.visitorId, now, RATE_LIMITS.heartbeatMinSeconds)
      else await deletePresence(db, visitor.visitorId)
      return
    }
    const any = events.seen.length + events.used.length > 0
    // The browser's first heartbeat of an IST day says where it came from: one row for the day, from counted browsers only.
    const day =
      visitor.source === undefined ? null : { day: istDay(now), source: cleanSource(visitor.source) ?? SOURCE_DIRECT }
    await db.tx(async (q) => {
      // Too soon after this browser's last heartbeat (another tab), or leaving: presence stays as it is, but the
      // events still count, so they aren't lost.
      const fresh = options.live && (await touchPresence(q, visitor.visitorId, now, RATE_LIMITS.heartbeatMinSeconds))
      if (!fresh && !any && !day) return
      const known = await findVisitor(q, visitor.visitorId)
      const counted = known?.counted || (await takeRoomForVisitor(q, visitor.ip, now))
      if (counted && day) await recordVisitorDay(q, visitor.visitorId, day.day, day.source)
      // Only from counted browsers, so made-up visitor IDs can't inflate the numbers.
      if (counted && any) await count(q, visitor.visitorId, events, now)
      if (known?.in_total) return
      const joins = known
        ? counted && (await markInTotal(q, visitor.visitorId, now))
        : (await insertVisitor(q, visitor.visitorId, { counted, now })) && counted
      if (joins) await addToVisitors(q)
    })
  }

  return {
    /** A visible page checking in: see `checkIn`. Everyone, bots included, gets the counters back. */
    async heartbeat(visitor: Visitor, events: VisitorEvents): Promise<HeartbeatResponse> {
      await checkIn(visitor, events, { live: true })
      return siteCounters()
    },

    /**
     * A page that was hidden or is closing: what it still had to report. It says nothing about being live, unless the
     * browser keeps no ID: then that page was all there was of it.
     */
    async leave(visitor: Visitor, events: VisitorEvents): Promise<void> {
      if (visitor.temporary || events.seen.length + events.used.length) await checkIn(visitor, events, { live: false })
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
