import type { PromptType } from '../../contract/catalog'
import type { ImageFormat } from '../../core/image'
import { heartbeatInterval, PRESENCE, RANKING } from '../../core/limits'
import type { RankInput } from '../../core/ranking'
import type { RelatedItem } from '../../core/related'
import { utcDay } from '../../core/time'
import type { Queryable } from '../types'

/* ---------------------------------------------------------------- counting */

/**
 * Adds up waiting tallies (oldest first, at most `limit`) into the counters, the hourly and daily tables
 * and the visitor total, and deletes them, all in one statement. Exactly the rows that were deleted get
 * counted, even while new likes keep arriving. The limit keeps each run short after an outage; the rest is
 * counted by the next runs.
 */
export async function countTallies(
  q: Queryable,
  now: Date,
  limit = 250_000,
): Promise<{ tallies: number; prompts: number }> {
  const { rows } = await q.query<{ tallies: number; prompts: number }>(
    `WITH moved AS (
       DELETE FROM tallies WHERE id IN (SELECT id FROM tallies ORDER BY id LIMIT $2)
       RETURNING prompt_id, kind, delta, created_at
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
    [now, limit],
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

/**
 * Re-derives like counters from the likes table (the source of truth), minus like tallies still waiting to
 * be counted (those are added by the next runs). Run it in a repeatable-read transaction, so both tables are
 * read at the same moment.
 */
export async function reconcileLikes(q: Queryable): Promise<number> {
  const { rowCount } = await q.query(
    `WITH truth AS (
       SELECT s.prompt_id, COALESCE(l.n, 0) - COALESCE(t.pending, 0) AS likes
       FROM prompt_stats s
       LEFT JOIN (SELECT prompt_id, count(*)::int AS n FROM likes WHERE counted GROUP BY prompt_id) l
         ON l.prompt_id = s.prompt_id
       LEFT JOIN (SELECT prompt_id, sum(delta)::int AS pending FROM tallies WHERE kind = 'like' GROUP BY prompt_id) t
         ON t.prompt_id = s.prompt_id
     )
     UPDATE prompt_stats ps SET likes = truth.likes
     FROM truth
     WHERE ps.prompt_id = truth.prompt_id AND ps.likes <> truth.likes`,
  )
  return rowCount
}

/**
 * Re-derives the Visitors total from the `visitors` table (the source of truth: one row per browser, `counted`
 * once it counts), minus visitor tallies still waiting to be added. Run it in the same repeatable-read
 * transaction as the counting, like `reconcileLikes`. Returns whether the total had drifted.
 */
export async function reconcileVisitors(q: Queryable): Promise<boolean> {
  const { rowCount } = await q.query(
    `WITH truth AS (
       SELECT GREATEST(
                (SELECT count(*) FROM visitors WHERE counted)
                - (SELECT COALESCE(sum(delta), 0) FROM tallies WHERE kind = 'visitor' AND delta > 0),
                0) AS visitors
     )
     UPDATE site_stats SET visitors = truth.visitors
     FROM truth
     WHERE site_stats.id = 1 AND site_stats.visitors <> truth.visitors`,
  )
  return rowCount > 0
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

/**
 * Deletes exactly the events that were processed. (Not "everything up to the last ID": an event can commit
 * after one with a higher ID, and it must not be lost.)
 */
export async function deleteOutboxEvents(q: Queryable, ids: string[]): Promise<void> {
  if (!ids.length) return
  await q.query('DELETE FROM outbox WHERE id = ANY($1::bigint[])', [ids])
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
     WHERE p.status = 'published' AND p.live_at IS NOT NULL`,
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
     WHERE p.status = 'published' AND p.live_at IS NOT NULL
     ORDER BY p.id`,
  )
  return rows
}

/* ---------------------------------------------------------------- related prompts */

/** What "More like this" is computed from: every live prompt's type, tags and counts. */
export async function relatedCorpus(q: Queryable): Promise<RelatedItem[]> {
  const { rows } = await q.query<{
    id: string
    type: string
    tags: string[]
    published_at: Date
    likes: number
    copies: number
  }>(
    `SELECT p.id, p.type, p.tags, p.published_at, COALESCE(s.likes, 0) AS likes, COALESCE(s.copies, 0) AS copies
     FROM prompts p LEFT JOIN prompt_stats s ON s.prompt_id = p.id
     WHERE p.status = 'published' AND p.live_at IS NOT NULL`,
  )
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    tags: r.tags,
    publishedAt: r.published_at.getTime(),
    likes: r.likes,
    copies: r.copies,
  }))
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
     WHERE r.related_ids && $1::text[] AND p.status = 'published' AND p.live_at IS NOT NULL`,
    [ids],
  )
  return rows.map((r) => r.prompt_id)
}

/* ---------------------------------------------------------------- what exists */

export async function publishedPromptIds(q: Queryable): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    `SELECT id FROM prompts WHERE status = 'published' AND live_at IS NOT NULL ORDER BY id`,
  )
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
            (SELECT max(p.published_at) FROM prompts p
             WHERE p.author_id = u.id AND p.status = 'published' AND p.live_at IS NOT NULL) AS last_published
     FROM users u WHERE u.id = ANY($1::uuid[])`,
    [ids],
  )
  return rows
}

export async function creatorIdsWithPublished(q: Queryable): Promise<string[]> {
  const { rows } = await q.query<{ author_id: string }>(
    `SELECT DISTINCT author_id FROM prompts WHERE status = 'published' AND live_at IS NOT NULL`,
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
    `SELECT id, slug, published_at FROM prompts
     WHERE status = 'published' AND live_at IS NOT NULL ORDER BY published_at DESC, id`,
  )
  const creators = await q.query<{ handle: string; last_published: Date }>(
    `SELECT u.handle, max(p.published_at) AS last_published
     FROM users u JOIN prompts p ON p.author_id = u.id AND p.status = 'published' AND p.live_at IS NOT NULL
     GROUP BY u.handle ORDER BY u.handle`,
  )
  return { prompts: prompts.rows, creators: creators.rows }
}

export interface InventoryRow {
  id: string
  type: string
  status: string
  /** Out on the site (the publisher has put it in the lists). */
  live: boolean
  published_at: Date | null
}

/** For the operator: every prompt's ID, type and status, and whether it's live. Nothing private. */
export async function promptInventory(q: Queryable): Promise<InventoryRow[]> {
  const { rows } = await q.query<InventoryRow>(
    `SELECT id, type, status, live_at IS NOT NULL AS live, published_at FROM prompts
     ORDER BY status, published_at DESC NULLS LAST, id`,
  )
  return rows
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

export async function recordPublishedFiles(
  q: Queryable,
  entries: Array<{ key: string; hash: string }>,
  now: Date,
): Promise<void> {
  if (!entries.length) return
  await q.query(
    `INSERT INTO published_files (key, hash, updated_at)
     SELECT k, h, $3 FROM unnest($1::text[], $2::text[]) AS t(k, h)
     ON CONFLICT (key) DO UPDATE SET hash = EXCLUDED.hash, updated_at = EXCLUDED.updated_at`,
    [entries.map((e) => e.key), entries.map((e) => e.hash), now],
  )
}

export async function forgetPublishedFiles(q: Queryable, keys: string[]): Promise<void> {
  if (!keys.length) return
  await q.query('DELETE FROM published_files WHERE key = ANY($1::text[])', [keys])
}

/* ---------------------------------------------------------------- publisher bookkeeping */

/** The next batch of published prompt IDs after `cursor`, for the weekly rebuild. */
export async function publishedIdsAfter(q: Queryable, cursor: string, limit: number): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    `SELECT id FROM prompts WHERE status = 'published' AND live_at IS NOT NULL AND id > $1 ORDER BY id LIMIT $2`,
    [cursor, limit],
  )
  return rows.map((r) => r.id)
}

/** Every public image that should exist: images of published prompts that were copied out. */
export async function publishedImageRefs(
  q: Queryable,
): Promise<Array<{ prompt_id: string; id: string; format: ImageFormat }>> {
  const { rows } = await q.query<{ prompt_id: string; id: string; format: ImageFormat }>(
    `SELECT i.prompt_id, i.id, i.format FROM prompt_images i JOIN prompts p ON p.id = i.prompt_id
     WHERE p.status = 'published' AND p.live_at IS NOT NULL AND i.published_at IS NOT NULL`,
  )
  return rows
}

export async function deleteImageRows(q: Queryable, ids: string[]): Promise<void> {
  if (!ids.length) return
  await q.query('DELETE FROM prompt_images WHERE id = ANY($1::text[])', [ids])
}

export async function publishedIdsByAuthor(q: Queryable, authorId: string): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    `SELECT id FROM prompts WHERE author_id = $1 AND status = 'published' AND live_at IS NOT NULL ORDER BY id`,
    [authorId],
  )
  return rows.map((r) => r.id)
}

/* ---------------------------------------------------------------- clean-up */

/**
 * Upload slots never attached to a prompt, older than `before`: marked deleted first (so a submission can no
 * longer claim them), then their files can go. Returns the files to delete.
 */
export async function retireStaleUploads(
  q: Queryable,
  before: Date,
  limit: number,
): Promise<Array<{ full_key: string; thumb_key: string }>> {
  const { rows } = await q.query<{ full_key: string; thumb_key: string }>(
    `UPDATE uploads SET status = 'deleted'
     WHERE id IN (SELECT id FROM uploads WHERE status = 'issued' AND created_at < $1 ORDER BY created_at LIMIT $2)
       AND status = 'issued'
     RETURNING full_key, thumb_key`,
    [before, limit],
  )
  return rows
}

export async function deleteSeenBefore(q: Queryable, day: string): Promise<number> {
  const { rowCount } = await q.query('DELETE FROM seen_today WHERE day < $1::date', [day])
  return rowCount
}

export async function deleteHourlyBefore(q: Queryable, before: Date): Promise<number> {
  const { rowCount } = await q.query('DELETE FROM prompt_stats_hourly WHERE hour < $1', [before])
  return rowCount
}
