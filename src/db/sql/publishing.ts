import type { PromptType } from '../../contract/catalog'
import { heartbeatInterval, PRESENCE, RANKING } from '../../core/limits'
import type { RankInput } from '../../core/ranking'
import { utcDay } from '../../core/time'
import type { Queryable } from '../types'

/* ---------------------------------------------------------------- counting */

/**
 * Adds up every waiting tally into the counters, the hourly and daily tables and the visitor total, and
 * deletes them, all in one statement. Exactly the rows that were deleted get counted, even while new
 * likes keep arriving.
 */
export async function countTallies(q: Queryable, now: Date): Promise<{ tallies: number; prompts: number }> {
  const { rows } = await q.query<{ tallies: number; prompts: number }>(
    `WITH moved AS (
       DELETE FROM tallies RETURNING prompt_id, kind, delta, created_at
     ),
     live_moved AS (
       SELECT m.* FROM moved m JOIN prompts p ON p.id = m.prompt_id
     ),
     hourly AS (
       INSERT INTO prompt_stats_hourly (prompt_id, hour, likes, copies, views)
       SELECT prompt_id, date_trunc('hour', created_at),
              COALESCE(sum(delta) FILTER (WHERE kind = 'like'), 0),
              COALESCE(sum(delta) FILTER (WHERE kind = 'copy'), 0),
              COALESCE(sum(delta) FILTER (WHERE kind = 'view'), 0)
       FROM live_moved GROUP BY 1, 2
       ON CONFLICT (prompt_id, hour) DO UPDATE SET
         likes = prompt_stats_hourly.likes + EXCLUDED.likes,
         copies = prompt_stats_hourly.copies + EXCLUDED.copies,
         views = prompt_stats_hourly.views + EXCLUDED.views
     ),
     daily AS (
       INSERT INTO prompt_stats_daily (prompt_id, day, likes, copies, views)
       SELECT prompt_id, (created_at AT TIME ZONE 'UTC')::date,
              COALESCE(sum(delta) FILTER (WHERE kind = 'like'), 0),
              COALESCE(sum(delta) FILTER (WHERE kind = 'copy'), 0),
              COALESCE(sum(delta) FILTER (WHERE kind = 'view'), 0)
       FROM live_moved GROUP BY 1, 2
       ON CONFLICT (prompt_id, day) DO UPDATE SET
         likes = prompt_stats_daily.likes + EXCLUDED.likes,
         copies = prompt_stats_daily.copies + EXCLUDED.copies,
         views = prompt_stats_daily.views + EXCLUDED.views
     ),
     site AS (
       UPDATE site_stats SET visitors = visitors + (SELECT count(*) FROM moved WHERE kind = 'visitor' AND delta > 0)
       WHERE id = 1
     ),
     totals AS (
       INSERT INTO prompt_stats (prompt_id, likes, copies, views, updated_at)
       SELECT prompt_id,
              COALESCE(sum(delta) FILTER (WHERE kind = 'like'), 0),
              COALESCE(sum(delta) FILTER (WHERE kind = 'copy'), 0),
              COALESCE(sum(delta) FILTER (WHERE kind = 'view'), 0),
              $1
       FROM live_moved GROUP BY 1
       ON CONFLICT (prompt_id) DO UPDATE SET
         likes = GREATEST(prompt_stats.likes + EXCLUDED.likes, 0),
         copies = GREATEST(prompt_stats.copies + EXCLUDED.copies, 0),
         views = GREATEST(prompt_stats.views + EXCLUDED.views, 0),
         updated_at = EXCLUDED.updated_at
       RETURNING 1
     )
     SELECT (SELECT count(*) FROM moved)::int AS tallies, (SELECT count(*) FROM totals)::int AS prompts`,
    [now],
  )
  return rows[0] ?? { tallies: 0, prompts: 0 }
}

/** Live = browsers with a heartbeat inside (2 × interval + grace). Also re-paces heartbeats. */
export async function refreshLive(
  q: Queryable,
  now: Date,
): Promise<{ visitors: number; live: number; interval: number }> {
  const current = await q.query<{ heartbeat_seconds: number }>('SELECT heartbeat_seconds FROM site_stats WHERE id = 1')
  const interval = current.rows[0]?.heartbeat_seconds ?? PRESENCE.minIntervalSeconds
  const since = new Date(now.getTime() - (interval * 2 + PRESENCE.graceSeconds) * 1000)
  const counted = await q.query<{ n: number }>('SELECT count(*)::int AS n FROM presence WHERE last_seen > $1', [since])
  const live = counted.rows[0]?.n ?? 0
  const next = heartbeatInterval(live)
  const { rows } = await q.query<{ visitors: number; live: number; heartbeat_seconds: number }>(
    `UPDATE site_stats SET live = $1, heartbeat_seconds = $2, updated_at = $3 WHERE id = 1
     RETURNING visitors, live, heartbeat_seconds`,
    [live, next, now],
  )
  await q.query('DELETE FROM presence WHERE last_seen < $1', [
    new Date(now.getTime() - PRESENCE.keepRowsMinutes * 60_000),
  ])
  return { visitors: rows[0]?.visitors ?? 0, live, interval: next }
}

/** Re-derives like counters from the likes table (the source of truth). Run in a repeatable-read transaction. */
export async function reconcileLikes(q: Queryable): Promise<number> {
  const { rowCount } = await q.query(
    `UPDATE prompt_stats ps SET likes = sub.n
     FROM (
       SELECT s.prompt_id, (SELECT count(*)::int FROM likes l WHERE l.prompt_id = s.prompt_id AND l.counted) AS n
       FROM prompt_stats s
     ) sub
     WHERE ps.prompt_id = sub.prompt_id AND ps.likes <> sub.n`,
  )
  return rowCount
}

export async function ensureStatsRow(q: Queryable, promptId: string, now: Date): Promise<void> {
  await q.query(`INSERT INTO prompt_stats (prompt_id, updated_at) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [
    promptId,
    now,
  ])
}

/* ---------------------------------------------------------------- outbox */

export interface OutboxEvent {
  id: string
  kind: 'publish' | 'unpublish' | 'author'
  ref: string
  payload: Record<string, unknown>
}

export async function insertOutbox(
  q: Queryable,
  kind: OutboxEvent['kind'],
  ref: string,
  payload: Record<string, unknown> = {},
): Promise<void> {
  await q.query(`INSERT INTO outbox (kind, ref, payload) VALUES ($1, $2, $3::jsonb)`, [
    kind,
    ref,
    JSON.stringify(payload),
  ])
}

export async function readOutbox(q: Queryable, limit: number): Promise<OutboxEvent[]> {
  const { rows } = await q.query<OutboxEvent>(
    'SELECT id::text AS id, kind, ref, payload FROM outbox ORDER BY id LIMIT $1',
    [limit],
  )
  return rows
}

export async function deleteOutboxUpTo(q: Queryable, maxId: string): Promise<void> {
  await q.query('DELETE FROM outbox WHERE id <= $1::bigint', [maxId])
}

/* ---------------------------------------------------------------- ranking inputs */

export async function rankInputs(q: Queryable, now: Date): Promise<RankInput[]> {
  const { rows } = await q.query<{
    id: string
    type: PromptType
    published_at: Date
    likes: number
    copies: number
    views: number
    recent: number
    day: number
    week: number
    month: number
  }>(
    `SELECT p.id, p.type, p.published_at,
            COALESCE(s.likes, 0) AS likes, COALESCE(s.copies, 0) AS copies, COALESCE(s.views, 0) AS views,
            COALESCE(d.recent, 0)::float8 AS recent,
            COALESCE(h.day, 0)::int AS day,
            COALESCE(d.week, 0)::int AS week,
            COALESCE(d.month, 0)::int AS month
     FROM prompts p
     LEFT JOIN prompt_stats s ON s.prompt_id = p.id
     LEFT JOIN (
       SELECT prompt_id,
              sum((likes + $3 * copies) * power($4::float8, ($1::date - day)))
                FILTER (WHERE day > $1::date - $5::int) AS recent,
              sum(likes + $3 * copies) FILTER (WHERE day > $1::date - 7) AS week,
              sum(likes + $3 * copies) AS month
       FROM prompt_stats_daily
       WHERE day > $1::date - 30
       GROUP BY prompt_id
     ) d ON d.prompt_id = p.id
     LEFT JOIN (
       SELECT prompt_id, sum(likes + $3 * copies) AS day
       FROM prompt_stats_hourly
       WHERE hour > $2::timestamptz - interval '24 hours'
       GROUP BY prompt_id
     ) h ON h.prompt_id = p.id
     WHERE p.status = 'published'`,
    [utcDay(now), now, RANKING.copyWeight, RANKING.trendingDayDecay, RANKING.trendingDays],
  )
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    publishedAt: r.published_at,
    likes: r.likes,
    copies: r.copies,
    views: r.views,
    recent: r.recent,
    day: r.day,
    week: r.week,
    month: r.month,
  }))
}

export async function allPromptStats(
  q: Queryable,
): Promise<Array<{ id: string; likes: number; copies: number; views: number }>> {
  const { rows } = await q.query<{ id: string; likes: number; copies: number; views: number }>(
    `SELECT p.id, COALESCE(s.likes, 0) AS likes, COALESCE(s.copies, 0) AS copies, COALESCE(s.views, 0) AS views
     FROM prompts p LEFT JOIN prompt_stats s ON s.prompt_id = p.id
     WHERE p.status = 'published'
     ORDER BY p.id`,
  )
  return rows
}

/* ---------------------------------------------------------------- related prompts */

/** Up to `limit` related prompts per source: same type, shared tags, then popularity. */
export async function computeRelated(q: Queryable, sourceIds: string[], limit: number): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>(sourceIds.map((id) => [id, []]))
  if (!sourceIds.length) return result
  const { rows } = await q.query<{ source_id: string; related_id: string }>(
    `SELECT s.id AS source_id, r.id AS related_id
     FROM prompts s
     CROSS JOIN LATERAL (
       SELECT o.id,
              (CASE WHEN o.type = s.type THEN 2 ELSE 0 END)
              + 1.5 * cardinality(ARRAY(SELECT unnest(o.tags) INTERSECT SELECT unnest(s.tags)))
              + ln(1 + COALESCE(st.likes, 0) + 2 * COALESCE(st.copies, 0)) / 3 AS score,
              o.published_at
       FROM prompts o
       LEFT JOIN prompt_stats st ON st.prompt_id = o.id
       WHERE o.status = 'published' AND o.id <> s.id AND (o.type = s.type OR o.tags && s.tags)
       ORDER BY score DESC, o.published_at DESC, o.id
       LIMIT $2
     ) r
     WHERE s.id = ANY($1::text[])
     ORDER BY s.id, r.score DESC, r.published_at DESC, r.id`,
    [sourceIds, limit],
  )
  for (const row of rows) result.get(row.source_id)?.push(row.related_id)
  return result
}

export async function getRelated(q: Queryable, ids: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>()
  if (!ids.length) return map
  const { rows } = await q.query<{ prompt_id: string; related_ids: string[] }>(
    'SELECT prompt_id, related_ids FROM prompt_related WHERE prompt_id = ANY($1::text[])',
    [ids],
  )
  for (const row of rows) map.set(row.prompt_id, row.related_ids)
  return map
}

export async function saveRelated(q: Queryable, promptId: string, relatedIds: string[], now: Date): Promise<void> {
  await q.query(
    `INSERT INTO prompt_related (prompt_id, related_ids, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (prompt_id) DO UPDATE SET related_ids = EXCLUDED.related_ids, updated_at = EXCLUDED.updated_at`,
    [promptId, relatedIds, now],
  )
}

/** Published prompts whose "More like this" list mentions any of `ids`. */
export async function promptsReferencing(q: Queryable, ids: string[]): Promise<string[]> {
  if (!ids.length) return []
  const { rows } = await q.query<{ prompt_id: string }>(
    `SELECT r.prompt_id FROM prompt_related r JOIN prompts p ON p.id = r.prompt_id
     WHERE r.related_ids && $1::text[] AND p.status = 'published'`,
    [ids],
  )
  return rows.map((r) => r.prompt_id)
}

export async function topPromptIds(q: Queryable, limit: number): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    `SELECT p.id FROM prompts p LEFT JOIN prompt_stats s ON s.prompt_id = p.id
     WHERE p.status = 'published'
     ORDER BY COALESCE(s.likes, 0) + 2 * COALESCE(s.copies, 0) DESC, p.published_at DESC
     LIMIT $1`,
    [limit],
  )
  return rows.map((r) => r.id)
}

/* ---------------------------------------------------------------- what exists */

export async function publishedPromptIds(q: Queryable): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(`SELECT id FROM prompts WHERE status = 'published' ORDER BY id`)
  return rows.map((r) => r.id)
}

export interface CreatorRow {
  id: string
  handle: string
  display_name: string
  bio: string
  links: string[]
  created_at: Date
  last_published: Date | null
}

/** Creators by ID, with when they last published (null if they have nothing published). */
export async function creatorsById(q: Queryable, ids: string[]): Promise<CreatorRow[]> {
  if (!ids.length) return []
  const { rows } = await q.query<CreatorRow>(
    `SELECT u.id, u.handle, u.display_name, u.bio, u.links, u.created_at,
            (SELECT max(p.published_at) FROM prompts p WHERE p.author_id = u.id AND p.status = 'published') AS last_published
     FROM users u WHERE u.id = ANY($1::uuid[])`,
    [ids],
  )
  return rows
}

export async function creatorIdsWithPublished(q: Queryable): Promise<string[]> {
  const { rows } = await q.query<{ author_id: string }>(
    `SELECT DISTINCT author_id FROM prompts WHERE status = 'published'`,
  )
  return rows.map((r) => r.author_id)
}

export async function authorOfPrompts(q: Queryable, promptIds: string[]): Promise<string[]> {
  if (!promptIds.length) return []
  const { rows } = await q.query<{ author_id: string }>(
    `SELECT DISTINCT author_id FROM prompts WHERE id = ANY($1::text[])`,
    [promptIds],
  )
  return rows.map((r) => r.author_id)
}

export async function sitemapEntries(q: Queryable): Promise<{
  prompts: Array<{ id: string; slug: string; published_at: Date }>
  creators: Array<{ handle: string; last_published: Date }>
}> {
  const prompts = await q.query<{ id: string; slug: string; published_at: Date }>(
    `SELECT id, slug, published_at FROM prompts WHERE status = 'published' ORDER BY published_at DESC, id`,
  )
  const creators = await q.query<{ handle: string; last_published: Date }>(
    `SELECT u.handle, max(p.published_at) AS last_published
     FROM users u JOIN prompts p ON p.author_id = u.id AND p.status = 'published'
     GROUP BY u.handle ORDER BY u.handle`,
  )
  return { prompts: prompts.rows, creators: creators.rows }
}

export async function pendingCount(q: Queryable): Promise<number> {
  const { rows } = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM prompts WHERE status = 'pending'`)
  return rows[0]?.n ?? 0
}

/* ---------------------------------------------------------------- published files */

export async function loadPublishedFiles(q: Queryable): Promise<Map<string, string>> {
  const { rows } = await q.query<{ key: string; hash: string }>('SELECT key, hash FROM published_files')
  return new Map(rows.map((r) => [r.key, r.hash]))
}

export async function recordPublishedFile(q: Queryable, key: string, hash: string, now: Date): Promise<void> {
  await q.query(
    `INSERT INTO published_files (key, hash, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET hash = EXCLUDED.hash, updated_at = EXCLUDED.updated_at`,
    [key, hash, now],
  )
}

export async function forgetPublishedFile(q: Queryable, key: string): Promise<void> {
  await q.query('DELETE FROM published_files WHERE key = $1', [key])
}

/* ---------------------------------------------------------------- clean-up */

export async function deleteSeenBefore(q: Queryable, day: string): Promise<number> {
  const { rowCount } = await q.query('DELETE FROM seen_today WHERE day < $1::date', [day])
  return rowCount
}

export async function deleteHourlyBefore(q: Queryable, before: Date): Promise<number> {
  const { rowCount } = await q.query('DELETE FROM prompt_stats_hourly WHERE hour < $1', [before])
  return rowCount
}
