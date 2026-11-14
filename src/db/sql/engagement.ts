import type { Queryable } from '../types'

export type TallyKind = 'like' | 'copy' | 'view' | 'visitor'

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

/** Returns whether the browser is new, and whether it counts as a visitor. */
export async function registerVisitor(
  q: Queryable,
  visitorId: string,
  now: Date,
): Promise<{ isNew: boolean; counted: boolean }> {
  // One round trip: insert if new, otherwise read the existing row (without rewriting it).
  const { rows } = await q.query<{ is_new: boolean; counted: boolean }>(
    `WITH inserted AS (
       INSERT INTO visitors (id, first_seen, counted) VALUES ($1, $2, false)
       ON CONFLICT (id) DO NOTHING
       RETURNING counted
     )
     SELECT true AS is_new, counted FROM inserted
     UNION ALL
     SELECT false AS is_new, counted FROM visitors WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM inserted)`,
    [visitorId, now],
  )
  return { isNew: rows[0]?.is_new ?? false, counted: rows[0]?.counted ?? false }
}

export async function markVisitorCounted(q: Queryable, visitorId: string): Promise<void> {
  await q.query('UPDATE visitors SET counted = true WHERE id = $1', [visitorId])
}

export async function isKnownVisitor(q: Queryable, visitorId: string): Promise<boolean> {
  const { rowCount } = await q.query('SELECT 1 FROM visitors WHERE id = $1', [visitorId])
  return rowCount > 0
}

export async function addTally(
  q: Queryable,
  promptId: string | null,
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

/** Counts each prompt once per browser per day; only published prompts count. Returns how many were new. */
export async function recordViews(
  q: Queryable,
  day: string,
  visitorId: string,
  promptIds: string[],
  now: Date,
): Promise<number> {
  if (!promptIds.length) return 0
  const { rowCount } = await q.query(
    `WITH fresh AS (
       INSERT INTO seen_today (day, kind, visitor_id, prompt_id)
       SELECT $1::date, 'view', $2, p.id FROM prompts p WHERE p.id = ANY($3::text[]) AND p.status = 'published'
       ON CONFLICT DO NOTHING
       RETURNING prompt_id
     )
     INSERT INTO tallies (prompt_id, kind, delta, created_at)
     SELECT prompt_id, 'view', 1, $4 FROM fresh`,
    [day, visitorId, promptIds, now],
  )
  return rowCount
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
  visitors: number
  live: number
  heartbeat_seconds: number
}

export async function getSiteStats(q: Queryable): Promise<SiteStatsRow> {
  const { rows } = await q.query<SiteStatsRow>('SELECT visitors, live, heartbeat_seconds FROM site_stats WHERE id = 1')
  return rows[0] ?? { visitors: 0, live: 0, heartbeat_seconds: 60 }
}
