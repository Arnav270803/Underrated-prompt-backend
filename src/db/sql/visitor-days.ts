/** One row per browser per IST day (migration 0010), and what the admin reads from them. */
import type { Queryable } from '../types'

/**
 * The browser's first ping of the day. Does nothing if it already has a row for the day. A browser that was already
 * in `visitors` on an earlier day, with no row here yet, came before tracking: its source is 'earlier', not what it
 * reports now. Returns whether a row was written.
 */
export async function recordVisitorDay(q: Queryable, visitorId: string, day: string, source: string): Promise<boolean> {
  const { rowCount } = await q.query(
    `INSERT INTO visitor_days (visitor_id, day, source)
     VALUES ($1, $2::date,
       CASE WHEN EXISTS (SELECT 1 FROM visitors v WHERE v.id = $1 AND (v.first_seen AT TIME ZONE 'Asia/Kolkata')::date < $2::date)
                 AND NOT EXISTS (SELECT 1 FROM visitor_days d WHERE d.visitor_id = $1)
            THEN 'earlier' ELSE $3 END)
     ON CONFLICT (visitor_id, day) DO NOTHING`,
    [visitorId, day, source],
  )
  return rowCount > 0
}

/**
 * Each browser with its first tracked day, that day's source (the first-touch source) and the day it was first seen at
 * all (`visitors.first_seen`, if that was earlier: it was here before tracking).
 */
const FIRST = `
  SELECT DISTINCT ON (d.visitor_id) d.visitor_id, d.source,
         LEAST(d.day, COALESCE((v.first_seen AT TIME ZONE 'Asia/Kolkata')::date, d.day)) AS first_day
  FROM visitor_days d LEFT JOIN visitors v ON v.id = d.visitor_id
  ORDER BY d.visitor_id, d.day`

export interface SourceRow {
  source: string
  all_time: number
  last7d: number
  new7d: number
}

export interface VisitorSourceStats {
  tracked: number
  bySource: SourceRow[]
  returningAll: number
  returning7d: number
  daily: Array<{ day: string; new_visitors: number; returning: number }>
}

/** `today`: the IST day, `2026-11-14`. Days run `today - 6` .. `today` (7 days) and `today - 13` .. `today` (14). */
export async function visitorSourceStats(q: Queryable, today: string): Promise<VisitorSourceStats> {
  const sources = await q.query<SourceRow>(
    `WITH first AS (${FIRST})
     SELECT f.source, count(*)::int AS all_time,
            count(*) FILTER (WHERE EXISTS (SELECT 1 FROM visitor_days x WHERE x.visitor_id = f.visitor_id AND x.day >= $1::date - 6))::int AS last7d,
            count(*) FILTER (WHERE f.first_day >= $1::date - 6)::int AS new7d
     FROM first f GROUP BY f.source ORDER BY all_time DESC, f.source`,
    [today],
  )
  const returning = await q.query<{ all_time: number; last7d: number }>(
    `WITH first AS (${FIRST})
     SELECT count(DISTINCT d.visitor_id)::int AS all_time,
            count(DISTINCT d.visitor_id) FILTER (WHERE d.day >= $1::date - 6)::int AS last7d
     FROM visitor_days d JOIN first f ON f.visitor_id = d.visitor_id WHERE d.day > f.first_day`,
    [today],
  )
  const daily = await q.query<{ day: string; new_visitors: number; returning: number }>(
    `WITH first AS (${FIRST})
     SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
            count(*) FILTER (WHERE d.day = f.first_day)::int AS new_visitors,
            count(*) FILTER (WHERE d.day > f.first_day)::int AS returning
     FROM visitor_days d JOIN first f ON f.visitor_id = d.visitor_id
     WHERE d.day >= $1::date - 13 AND d.day <= $1::date
     GROUP BY d.day ORDER BY d.day`,
    [today],
  )
  return {
    tracked: sources.rows.reduce((n, r) => n + r.all_time, 0),
    bySource: sources.rows,
    returningAll: returning.rows[0]?.all_time ?? 0,
    returning7d: returning.rows[0]?.last7d ?? 0,
    daily: daily.rows,
  }
}
