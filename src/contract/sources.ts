/**
 * Where a visitor came from, kept from their first visit (first-touch), and the admin's view of it.
 * The app sends `source` with its first heartbeat of each IST day; the server records one row per browser per day.
 */
import { z } from 'zod'

/** What a browser with no ?ref= and no outside referrer is. */
export const SOURCE_DIRECT = 'direct'
/** A browser that was already counted before source tracking existed: its real source is unknown. */
export const SOURCE_EARLIER = 'earlier'
export const SOURCE_MAX_LENGTH = 32

/** "TAAFT " → "taaft": lowercase, only a–z 0–9 _ -, at most 32 characters. Null if nothing is left. */
export function cleanSource(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, SOURCE_MAX_LENGTH)
  return clean === '' ? null : clean
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const count = z.number().int().nonnegative()

/** GET /api/admin/visitor-sources. Days are IST calendar days. */
export const visitorSourcesResponse = z.object({
  /** Today, IST. "Last 7 days" and "last 14 days" end with it. */
  today: day,
  /** Browsers with at least one tracked day (tracking started when this shipped). */
  tracked: count,
  /**
   * By first-touch source. allTime: browsers by the source of their first tracked day. last7d: those seen in the last 7
   * days. new7d: those whose first tracked day is in the last 7 days.
   */
  bySource: z.array(z.object({ source: z.string(), allTime: count, last7d: count, new7d: count })),
  /** Browsers that came back on a later day than the first they were seen. */
  returning: z.object({ allTime: count, last7d: count }),
  /** The last 14 days, oldest first, with the days nobody came as zeros. */
  daily: z.array(z.object({ day, newVisitors: count, returning: count })),
})
export type VisitorSourcesResponse = z.infer<typeof visitorSourcesResponse>
