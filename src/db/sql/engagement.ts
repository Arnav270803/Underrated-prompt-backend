import { hash32 } from '../../core/hash'
import type { Queryable } from '../types'

export type TallyKind = 'like' | 'copy'

/** What one browser did: the prompts and skills (by ID) whose cards it saw, and the ones it used. */
export interface VisitorEvents {
  seen: string[]
  used: string[]
}

/**
 * Records a heartbeat unless this browser sent one less than `minGapSeconds` ago.
 * Returns false for a heartbeat that came too soon (it is ignored).
 */
export async function touchPresence(
  q: Queryable,
  visitorId: string,
  now: Date,
  minGapSeconds: number,
): Promise<boolean> {
  const { rowCount } = await q.query(
    `INSERT INTO presence (visitor_id, last_seen) VALUES ($1, $2)
     ON CONFLICT (visitor_id) DO UPDATE SET last_seen = EXCLUDED.last_seen
     WHERE presence.last_seen <= $3`,
    [visitorId, now, new Date(now.getTime() - minGapSeconds * 1000)],
  )
  return rowCount > 0
}

/** Takes a browser off Live at once, instead of when its last heartbeat gets old. */
export async function deletePresence(q: Queryable, visitorId: string): Promise<void> {
  await q.query('DELETE FROM presence WHERE visitor_id = $1', [visitorId])
}

/** Whether a browser has checked in lately (its presence row is kept `PRESENCE.keepRowsMinutes`). */
export async function isPresent(q: Queryable, visitorId: string): Promise<boolean> {
  return (await q.query('SELECT 1 FROM presence WHERE visitor_id = $1', [visitorId])).rowCount > 0
}

export interface VisitorRow {
  /** It counts: what it sees and uses does too. False for the smoke test, and (for now) over the per-IP limit. */
  counted: boolean
  /** It is in the Visitors total. (Not yet, if it was last here before the total started again: migration 0006.) */
  in_total: boolean
}

/** A browser the server has registered; null if it never checked in. One look at the primary key. */
export async function findVisitor(q: Queryable, visitorId: string): Promise<VisitorRow | null> {
  const { rows } = await q.query<VisitorRow>(
    'SELECT counted, counted_at IS NOT NULL AS in_total FROM visitors WHERE id = $1',
    [visitorId],
  )
  return rows[0] ?? null
}

/**
 * Registers a browser: its one row, with when it was first seen. Returns whether it was new. (Two first heartbeats
 * can cross; the primary key lets one of them in, and the other waits for it and adds nothing.)
 */
export async function insertVisitor(
  q: Queryable,
  visitorId: string,
  { counted, now }: { counted: boolean; now: Date },
): Promise<boolean> {
  const { rowCount } = await q.query(
    `INSERT INTO visitors (id, first_seen, counted, counted_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO NOTHING`,
    [visitorId, now, counted, counted ? now : null],
  )
  return rowCount > 0
}

/** A browser registered earlier counts from now on. Returns whether it wasn't in the total yet. */
export async function markInTotal(q: Queryable, visitorId: string, now: Date): Promise<boolean> {
  const { rowCount } = await q.query(
    'UPDATE visitors SET counted = true, counted_at = $2 WHERE id = $1 AND counted_at IS NULL',
    [visitorId, now],
  )
  return rowCount > 0
}

/**
 * One more unique visitor. Only in the transaction that gave a `visitors` row its `counted_at`, so the total and the
 * rows can't disagree; and last in it, so the total is locked for no longer than the commit takes.
 */
export async function addToVisitors(q: Queryable): Promise<void> {
  await q.query('UPDATE site_stats SET unique_visitors = unique_visitors + 1 WHERE id = 1')
}

export async function addTally(
  q: Queryable,
  promptId: string,
  kind: TallyKind,
  delta: number,
  now: Date,
): Promise<void> {
  await q.query(`INSERT INTO tallies (prompt_id, kind, delta, created_at) VALUES ($1, $2, $3, $4)`, [
    promptId,
    kind,
    delta,
    now,
  ])
}

/**
 * Impressions and uses: each prompt or skill once per browser per day per kind, published ones only. One statement, one
 * row per browser per day (what it was already counted for) and at most one waiting row per kind, however big the batch.
 * A batch with nothing new in it writes nothing. The row is locked while it's updated, so two batches from one
 * browser arriving together can't both count the same thing. Returns how many were new.
 */
export async function recordEvents(
  q: Queryable,
  day: string,
  visitorId: string,
  events: VisitorEvents,
  now: Date,
  maxPerDay: number,
): Promise<{ seen: number; used: number }> {
  const kinds = [...events.seen.map(() => 'impression'), ...events.used.map(() => 'used')]
  const ids = [...events.seen, ...events.used]
  const counted = { seen: 0, used: 0 }
  if (!ids.length) return counted
  const { rows } = await q.query<{ kind: 'impression' | 'used'; n: number }>(
    `WITH sent AS (
       SELECT DISTINCT e.kind, e.id, e.hash
       FROM unnest($3::text[], $4::text[], $5::integer[]) AS e(kind, id, hash)
       WHERE EXISTS (SELECT 1 FROM prompts p WHERE p.id = e.id AND p.status = 'published')
          OR EXISTS (SELECT 1 FROM skills k WHERE k.id = e.id AND k.status = 'published')
     ),
     before AS (
       INSERT INTO counted_today AS c (day, visitor_id, seen, used)
       SELECT $1::date, $2::uuid,
              COALESCE(array_agg(hash) FILTER (WHERE kind = 'impression'), '{}'),
              COALESCE(array_agg(hash) FILTER (WHERE kind = 'used'), '{}')
       FROM sent
       HAVING count(*) > 0
       ON CONFLICT (day, visitor_id) DO UPDATE SET
         seen = c.seen || ARRAY(SELECT h FROM unnest(EXCLUDED.seen) AS h WHERE h <> ALL (c.seen)),
         used = c.used || ARRAY(SELECT h FROM unnest(EXCLUDED.used) AS h WHERE h <> ALL (c.used))
       WHERE NOT (EXCLUDED.seen <@ c.seen AND EXCLUDED.used <@ c.used)
         AND cardinality(c.seen) + cardinality(c.used) < $7::integer
       RETURNING old.seen, old.used
     ),
     fresh AS (
       SELECT s.kind, s.id
       FROM sent s CROSS JOIN before b
       WHERE s.hash <> ALL (COALESCE(CASE s.kind WHEN 'used' THEN b.used ELSE b.seen END, '{}'))
     )
     INSERT INTO tally_batches (kind, prompt_ids, created_at)
     SELECT kind, array_agg(id ORDER BY id), $6 FROM fresh GROUP BY kind
     RETURNING kind, cardinality(prompt_ids) AS n`,
    [day, visitorId, kinds, ids, ids.map(hash32), now, maxPerDay],
  )
  for (const row of rows) counted[row.kind === 'used' ? 'used' : 'seen'] = row.n
  return counted
}

/** Counts a copy once per browser per prompt per day. Returns whether it counted. */
export async function recordCopy(
  q: Queryable,
  day: string,
  visitorId: string,
  promptId: string,
  now: Date,
): Promise<boolean> {
  const { rowCount } = await q.query(
    `WITH fresh AS (
       INSERT INTO seen_today (day, kind, visitor_id, prompt_id) VALUES ($1::date, 'copy', $2, $3)
       ON CONFLICT DO NOTHING
       RETURNING prompt_id
     )
     INSERT INTO tallies (prompt_id, kind, delta, created_at)
     SELECT prompt_id, 'copy', 1, $4 FROM fresh`,
    [day, visitorId, promptId, now],
  )
  return rowCount > 0
}

export async function insertLike(q: Queryable, promptId: string, visitorId: string, now: Date): Promise<boolean> {
  const { rowCount } = await q.query(
    `INSERT INTO likes (prompt_id, visitor_id, counted, created_at) VALUES ($1, $2, false, $3)
     ON CONFLICT DO NOTHING`,
    [promptId, visitorId, now],
  )
  return rowCount > 0
}

export async function markLikeCounted(q: Queryable, promptId: string, visitorId: string): Promise<void> {
  await q.query('UPDATE likes SET counted = true WHERE prompt_id = $1 AND visitor_id = $2', [promptId, visitorId])
}

export async function deleteLike(
  q: Queryable,
  promptId: string,
  visitorId: string,
): Promise<{ counted: boolean } | null> {
  const { rows } = await q.query<{ counted: boolean }>(
    'DELETE FROM likes WHERE prompt_id = $1 AND visitor_id = $2 RETURNING counted',
    [promptId, visitorId],
  )
  return rows[0] ?? null
}

export interface SiteStatsRow {
  /** Unique visitors. (The column named `visitors` holds the total from before migration 0006: unread.) */
  visitors: number
  live: number
  heartbeat_seconds: number
}

export async function getSiteStats(q: Queryable): Promise<SiteStatsRow> {
  const { rows } = await q.query<SiteStatsRow>(
    'SELECT unique_visitors AS visitors, live, heartbeat_seconds FROM site_stats WHERE id = 1',
  )
  return rows[0] ?? { visitors: 0, live: 0, heartbeat_seconds: 60 }
}
