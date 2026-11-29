import type { PromptType } from '../../contract/catalog'
import type { ImageFormat } from '../../core/image'
import { heartbeatInterval, PRESENCE, PUBLISHER, RANKING } from '../../core/limits'
import type { RankInput } from '../../core/ranking'
import type { RelatedItem } from '../../core/related'
import { utcDay } from '../../core/time'
import type { Db, Queryable } from '../types'

/* ---------------------------------------------------------------- counting */

/**
 * Adds up what is waiting, oldest first (tally rows, and batches of impressions and uses), into the counters and the
 * hourly and daily tables, and deletes it, all in one statement. Exactly the rows that were deleted get counted, even
 * while new ones keep arriving. The events are summed once, per prompt and hour; days and totals come from those sums.
 * The limits keep each run short after an outage; the next runs count the rest. Returns how many events were counted.
 * Skills' impressions and uses wait in the same batches; they only have all-time sums.
 *
 * (It leaves `site_stats` alone: a new visitor's own transaction adds it to the total.)
 */
export async function countTallies(
  q: Queryable,
  now: Date,
  limits: { tallies: number; batches: number } = { tallies: PUBLISHER.tallyBatch, batches: PUBLISHER.tallyBatches },
): Promise<{ tallies: number; prompts: number }> {
  const { rows } = await q.query<{ tallies: number; prompts: number }>(
    `WITH moved AS (
       DELETE FROM tallies WHERE id IN (SELECT id FROM tallies ORDER BY id LIMIT $2)
       RETURNING prompt_id, kind, delta, created_at
     ),
     moved_batches AS (
       DELETE FROM tally_batches WHERE id IN (SELECT id FROM tally_batches ORDER BY id LIMIT $3)
       RETURNING prompt_ids, kind, created_at
     ),
     -- What older code may still write while a deploy is on: a 'view' (before migration 0004) was a use; a 'visitor'
     -- (before 0006) has no prompt, and goes uncounted here: that browser is counted when it next checks in.
     events AS (
       SELECT prompt_id, CASE kind WHEN 'view' THEN 'used' ELSE kind END AS kind, delta::int AS delta, created_at
       FROM moved WHERE prompt_id IS NOT NULL
       UNION ALL
       SELECT b.prompt_id, m.kind, 1, m.created_at FROM moved_batches m CROSS JOIN LATERAL unnest(m.prompt_ids) AS b(prompt_id)
     ),
     by_hour AS (
       SELECT e.prompt_id, date_trunc('hour', e.created_at) AS hour,
              COALESCE(sum(e.delta) FILTER (WHERE e.kind = 'like'), 0) AS likes,
              COALESCE(sum(e.delta) FILTER (WHERE e.kind = 'copy'), 0) AS copies,
              COALESCE(sum(e.delta) FILTER (WHERE e.kind = 'impression'), 0) AS impressions,
              COALESCE(sum(e.delta) FILTER (WHERE e.kind = 'used'), 0) AS used
       FROM events e JOIN prompts p ON p.id = e.prompt_id
       GROUP BY 1, 2
     ),
     hourly AS (
       INSERT INTO prompt_stats_hourly (prompt_id, hour, likes, copies, impressions, used)
       SELECT prompt_id, hour, likes, copies, impressions, used FROM by_hour
       ON CONFLICT (prompt_id, hour) DO UPDATE SET
         likes = prompt_stats_hourly.likes + EXCLUDED.likes,
         copies = prompt_stats_hourly.copies + EXCLUDED.copies,
         impressions = prompt_stats_hourly.impressions + EXCLUDED.impressions,
         used = prompt_stats_hourly.used + EXCLUDED.used
     ),
     daily AS (
       INSERT INTO prompt_stats_daily (prompt_id, day, likes, copies, impressions, used)
       SELECT prompt_id, (hour AT TIME ZONE 'UTC')::date, sum(likes), sum(copies), sum(impressions), sum(used)
       FROM by_hour GROUP BY 1, 2
       ON CONFLICT (prompt_id, day) DO UPDATE SET
         likes = prompt_stats_daily.likes + EXCLUDED.likes,
         copies = prompt_stats_daily.copies + EXCLUDED.copies,
         impressions = prompt_stats_daily.impressions + EXCLUDED.impressions,
         used = prompt_stats_daily.used + EXCLUDED.used
     ),
     skill_totals AS (
       INSERT INTO skill_stats (skill_id, impressions, used, updated_at)
       SELECT k.id, COALESCE(sum(e.delta) FILTER (WHERE e.kind = 'impression'), 0),
              COALESCE(sum(e.delta) FILTER (WHERE e.kind = 'used'), 0), $1
       FROM events e JOIN skills k ON k.id = e.prompt_id
       GROUP BY k.id
       ON CONFLICT (skill_id) DO UPDATE SET
         impressions = skill_stats.impressions + EXCLUDED.impressions,
         used = skill_stats.used + EXCLUDED.used,
         updated_at = EXCLUDED.updated_at
     ),
     totals AS (
       INSERT INTO prompt_stats (prompt_id, likes, copies, impressions, used, updated_at)
       SELECT prompt_id, sum(likes), sum(copies), sum(impressions), sum(used), $1 FROM by_hour GROUP BY 1
       ON CONFLICT (prompt_id) DO UPDATE SET
         likes = GREATEST(prompt_stats.likes + EXCLUDED.likes, 0),
         copies = GREATEST(prompt_stats.copies + EXCLUDED.copies, 0),
         impressions = prompt_stats.impressions + EXCLUDED.impressions,
         used = prompt_stats.used + EXCLUDED.used,
         updated_at = EXCLUDED.updated_at
       RETURNING 1
     )
     SELECT ((SELECT count(*) FROM moved) + (SELECT COALESCE(sum(cardinality(prompt_ids)), 0) FROM moved_batches))::int
              AS tallies,
            (SELECT count(*) FROM totals)::int AS prompts`,
    [now, limits.tallies, limits.batches],
  )
  return rows[0] ?? { tallies: 0, prompts: 0 }
}

/**
 * Live = browsers with a heartbeat inside (2 × interval + grace). Also re-paces heartbeats. `visitors` is the all-time
 * total of unique visitors, for the same file: nothing here changes it.
 */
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
     RETURNING unique_visitors AS visitors, live, heartbeat_seconds`,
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
 * Checks the Visitors total against the `visitors` table (the source of truth: one row per browser, with `counted_at`
 * once it is in the total), and corrects it. They change in one transaction, so it only finds something after the
 * table was edited by hand (a data reset). Returns whether the total had drifted.
 *
 * A transaction of its own: new visitors wait for the total's row before they commit, so while it is locked the rows
 * and the total stay as they are, and nobody is missed or counted twice.
 */
export async function reconcileVisitors(db: Db): Promise<boolean> {
  return db.tx(async (q) => {
    await q.query('SELECT 1 FROM site_stats WHERE id = 1 FOR UPDATE')
    const { rowCount } = await q.query(
      `UPDATE site_stats SET unique_visitors = truth.n
       FROM (SELECT count(*) AS n FROM visitors WHERE counted_at IS NOT NULL) AS truth
       WHERE site_stats.id = 1 AND site_stats.unique_visitors <> truth.n`,
    )
    return rowCount > 0
  })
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
  kind: 'publish' | 'unpublish' | 'author' | 'skill' | 'unskill'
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

/** What the lists are ordered by. Points are impressions + 50 × used (core/ranking.ts), here per time window. */
export async function rankInputs(q: Queryable, now: Date): Promise<RankInput[]> {
  const { rows } = await q.query<{
    id: string
    type: PromptType
    admin_choice: boolean
    published_at: Date
    likes: number
    copies: number
    used: number
    impressions: number
    recent: number
    day: number
    week: number
    month: number
  }>(
    `SELECT p.id, p.type, p.admin_choice, p.published_at,
            COALESCE(s.likes, 0) AS likes, COALESCE(s.copies, 0) AS copies,
            COALESCE(s.used, 0) AS used, COALESCE(s.impressions, 0) AS impressions,
            COALESCE(d.recent, 0)::float8 AS recent,
            COALESCE(h.day, 0)::float8 AS day,
            COALESCE(d.week, 0)::float8 AS week,
            COALESCE(d.month, 0)::float8 AS month
     FROM prompts p
     LEFT JOIN prompt_stats s ON s.prompt_id = p.id
     LEFT JOIN (
       SELECT prompt_id,
              sum((impressions + $3::bigint * used) * power($4::float8, ($1::date - day)))
                FILTER (WHERE day > $1::date - $5::int) AS recent,
              sum(impressions + $3::bigint * used) FILTER (WHERE day > $1::date - 7) AS week,
              sum(impressions + $3::bigint * used) AS month
       FROM prompt_stats_daily
       WHERE day > $1::date - 30
       GROUP BY prompt_id
     ) d ON d.prompt_id = p.id
     LEFT JOIN (
       SELECT prompt_id, sum(impressions + $3::bigint * used) AS day
       FROM prompt_stats_hourly
       WHERE hour > $2::timestamptz - interval '24 hours'
       GROUP BY prompt_id
     ) h ON h.prompt_id = p.id
     WHERE p.status = 'published' AND p.live_at IS NOT NULL`,
    [utcDay(now), now, RANKING.usedWeight, RANKING.trendingDayDecay, RANKING.trendingDays],
  )
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    adminChoice: r.admin_choice,
    publishedAt: r.published_at,
    likes: r.likes,
    copies: r.copies,
    used: r.used,
    impressions: r.impressions,
    // Rounded, so two prompts with the same points tie (the newer one goes first), whatever order they were added up in.
    recent: Math.round(r.recent * 1e6) / 1e6,
    day: r.day,
    week: r.week,
    month: r.month,
  }))
}

export interface PromptStatsRow {
  likes: number
  copies: number
  impressions: number
  used: number
}

export async function allPromptStats(q: Queryable): Promise<Array<PromptStatsRow & { id: string }>> {
  const { rows } = await q.query<PromptStatsRow & { id: string }>(
    `SELECT p.id, COALESCE(s.likes, 0) AS likes, COALESCE(s.copies, 0) AS copies,
            COALESCE(s.impressions, 0) AS impressions, COALESCE(s.used, 0) AS used
     FROM prompts p LEFT JOIN prompt_stats s ON s.prompt_id = p.id
     WHERE p.status = 'published' AND p.live_at IS NOT NULL
     ORDER BY p.id`,
  )
  return rows
}

/** The counters of these prompts (those that have any), by prompt ID. */
export async function statsOfPrompts(q: Queryable, ids: string[]): Promise<Map<string, PromptStatsRow>> {
  if (!ids.length) return new Map()
  const { rows } = await q.query<PromptStatsRow & { prompt_id: string }>(
    'SELECT prompt_id, likes, copies, impressions, used FROM prompt_stats WHERE prompt_id = ANY($1::text[])',
    [ids],
  )
  return new Map(rows.map(({ prompt_id, ...stats }) => [prompt_id, stats]))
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

/** Everything on the site, by whom: prompts and skills (as `i`). */
const LIVE_ITEMS = `(
  SELECT author_id, published_at FROM prompts WHERE status = 'published' AND live_at IS NOT NULL
  UNION ALL
  SELECT author_id, published_at FROM skills WHERE status = 'published' AND live_at IS NOT NULL
) AS i`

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
  /** The picture they chose, and the one on the site: a file name, or null. */
  avatar: string | null
  avatar_live: string | null
  last_published: Date | null
}

/** Creators by ID, with when they last published (null if they have nothing published). */
export async function creatorsById(q: Queryable, ids: string[]): Promise<CreatorRow[]> {
  if (!ids.length) return []
  const { rows } = await q.query<CreatorRow>(
    `SELECT u.id, u.handle, u.display_name, u.bio, u.links, u.created_at, u.avatar, u.avatar_live,
            (SELECT max(i.published_at) FROM ${LIVE_ITEMS} WHERE i.author_id = u.id) AS last_published
     FROM users u WHERE u.id = ANY($1::uuid[])`,
    [ids],
  )
  return rows
}

export async function creatorIdsWithPublished(q: Queryable): Promise<string[]> {
  const { rows } = await q.query<{ author_id: string }>(`SELECT DISTINCT i.author_id FROM ${LIVE_ITEMS}`)
  return rows.map((r) => r.author_id)
}

/** Creators with a live prompt whose counters have changed since `since`: their totals may have, too. */
export async function creatorIdsWithNewStats(q: Queryable, since: Date): Promise<string[]> {
  const { rows } = await q.query<{ author_id: string }>(
    `SELECT DISTINCT p.author_id FROM prompt_stats s JOIN prompts p ON p.id = s.prompt_id
     WHERE s.updated_at >= $1 AND p.status = 'published' AND p.live_at IS NOT NULL`,
    [since],
  )
  return rows.map((r) => r.author_id)
}

/** Every picture that should be on the site: those of creators with something live. */
export async function publishedAvatarRefs(q: Queryable): Promise<Array<{ id: string; avatar_live: string }>> {
  const { rows } = await q.query<{ id: string; avatar_live: string }>(
    `SELECT u.id, u.avatar_live FROM users u
     WHERE u.avatar_live IS NOT NULL AND EXISTS (SELECT 1 FROM ${LIVE_ITEMS} WHERE i.author_id = u.id)`,
  )
  return rows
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
  skills: Array<{ id: string; slug: string; published_at: Date }>
  creators: Array<{ handle: string; last_published: Date }>
}> {
  const prompts = await q.query<{ id: string; slug: string; published_at: Date }>(
    `SELECT id, slug, published_at FROM prompts
     WHERE status = 'published' AND live_at IS NOT NULL ORDER BY published_at DESC, id`,
  )
  const skills = await q.query<{ id: string; slug: string; published_at: Date }>(
    `SELECT id, slug, published_at FROM skills
     WHERE status = 'published' AND live_at IS NOT NULL ORDER BY published_at DESC, id`,
  )
  const creators = await q.query<{ handle: string; last_published: Date }>(
    `SELECT u.handle, max(i.published_at) AS last_published FROM users u JOIN ${LIVE_ITEMS} ON i.author_id = u.id
     GROUP BY u.handle ORDER BY u.handle`,
  )
  return { prompts: prompts.rows, skills: skills.rows, creators: creators.rows }
}

export interface InventoryRow {
  id: string
  type: string
  status: string
  /** Out on the site (the publisher has put it in the lists). */
  live: boolean
  admin_choice: boolean
  published_at: Date | null
}

const inventory = async (q: Queryable, table: 'prompts' | 'skills') =>
  (
    await q.query<InventoryRow>(
      `SELECT id, type, status, live_at IS NOT NULL AS live, admin_choice, published_at FROM ${table}
       ORDER BY status, published_at DESC NULLS LAST, id`,
    )
  ).rows

/** For the operator: every prompt's ID, type and status, and whether it's live. Nothing private. */
export const promptInventory = (q: Queryable): Promise<InventoryRow[]> => inventory(q, 'prompts')

/** The same for skills. */
export const skillInventory = (q: Queryable): Promise<InventoryRow[]> => inventory(q, 'skills')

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

/** "Already counted" marks of earlier days: impressions and uses, and copies. Returns how many rows went. */
export async function deleteSeenBefore(q: Queryable, day: string): Promise<number> {
  const counted = await q.query('DELETE FROM counted_today WHERE day < $1::date', [day])
  const copies = await q.query('DELETE FROM seen_today WHERE day < $1::date', [day])
  return counted.rowCount + copies.rowCount
}

export async function deleteHourlyBefore(q: Queryable, before: Date): Promise<number> {
  const { rowCount } = await q.query('DELETE FROM prompt_stats_hourly WHERE hour < $1', [before])
  return rowCount
}
