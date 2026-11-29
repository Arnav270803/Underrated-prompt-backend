import type { PromptStatus } from '../../contract/catalog'
import type { InstallStep } from '../../contract/schemas'
import type { Queryable } from '../types'
import { type CreditColumns, creditColumns } from './credits'

export interface SkillRow extends CreditColumns {
  id: string
  author_id: string
  status: PromptStatus
  name: string
  slug: string
  type: string
  what_it_does: string
  body: string
  install: InstallStep[]
  requirements: string | null
  caveats: string[]
  language: string | null
  admin_choice: boolean
  import_key: string | null
  import_hash: string | null
  published_at: Date | null
  live_at: Date | null
}

export async function getSkill(q: Queryable, id: string): Promise<SkillRow | null> {
  const { rows } = await q.query<SkillRow>('SELECT * FROM skills WHERE id = $1', [id])
  return rows[0] ?? null
}

/** Everything needed to draw a live skill's card or page, with who posted it and its counters. */
export interface SkillCardRow extends CreditColumns {
  id: string
  author_id: string
  slug: string
  name: string
  type: string
  what_it_does: string
  body: string
  install: InstallStep[]
  requirements: string | null
  caveats: string[]
  language: string | null
  admin_choice: boolean
  published_at: Date
  handle: string
  display_name: string
  avatar_live: string | null
  impressions: number
  used: number
}

const SELECT = `
  SELECT k.id, k.author_id, k.slug, k.name, k.type, k.what_it_does, k.body, k.install, k.requirements, k.caveats,
         k.language, k.admin_choice, k.published_at, ${creditColumns('k')},
         u.handle, u.display_name, u.avatar_live,
         COALESCE(s.impressions, 0) AS impressions, COALESCE(s.used, 0) AS used
  FROM skills k
  JOIN users u ON u.id = k.author_id
  LEFT JOIN skill_stats s ON s.skill_id = k.id
  WHERE k.status = 'published'`

/**
 * Live skills, all of them or just `ids`, newest first. `live: false`: published ones the publisher hasn't put out yet
 * as well.
 */
export async function loadSkills(
  q: Queryable,
  ids?: string[],
  options: { live?: boolean } = {},
): Promise<SkillCardRow[]> {
  if (ids && !ids.length) return []
  const live = options.live === false ? '' : ' AND k.live_at IS NOT NULL'
  const { rows } = ids
    ? await q.query<SkillCardRow>(`${SELECT}${live} AND k.id = ANY($1::text[]) ORDER BY k.published_at DESC, k.id`, [
        ids,
      ])
    : await q.query<SkillCardRow>(`${SELECT}${live} ORDER BY k.published_at DESC, k.id`)
  return rows
}

/** Every live skill these creators posted, newest first, by creator. (None: they're not in the map.) */
export async function loadSkillsByAuthors(q: Queryable, authorIds: string[]): Promise<Map<string, SkillCardRow[]>> {
  const byAuthor = new Map<string, SkillCardRow[]>()
  if (!authorIds.length) return byAuthor
  const { rows } = await q.query<SkillCardRow>(
    `${SELECT} AND k.live_at IS NOT NULL AND k.author_id = ANY($1::uuid[]) ORDER BY k.published_at DESC, k.id`,
    [authorIds],
  )
  for (const row of rows) {
    const skills = byAuthor.get(row.author_id)
    if (skills) skills.push(row)
    else byAuthor.set(row.author_id, [row])
  }
  return byAuthor
}

/** Every live skill's counters. */
export async function allSkillStats(q: Queryable): Promise<Array<{ id: string; impressions: number; used: number }>> {
  const { rows } = await q.query<{ id: string; impressions: number; used: number }>(
    `SELECT k.id, COALESCE(s.impressions, 0) AS impressions, COALESCE(s.used, 0) AS used
     FROM skills k LEFT JOIN skill_stats s ON s.skill_id = k.id
     WHERE k.status = 'published' AND k.live_at IS NOT NULL
     ORDER BY k.id`,
  )
  return rows
}

export async function ensureSkillStatsRow(q: Queryable, skillId: string, now: Date): Promise<void> {
  await q.query(`INSERT INTO skill_stats (skill_id, updated_at) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [skillId, now])
}

/** The publisher marks a skill live once its page is out. */
export async function markSkillLive(q: Queryable, id: string, now: Date): Promise<boolean> {
  const { rowCount } = await q.query(
    `UPDATE skills SET live_at = $2 WHERE id = $1 AND status = 'published' AND live_at IS NULL`,
    [id, now],
  )
  return rowCount > 0
}

export async function removePublishedSkill(
  q: Queryable,
  id: string,
  by: 'author' | 'admin',
  reason: string,
  now: Date,
): Promise<boolean> {
  const { rowCount } = await q.query(
    `UPDATE skills SET status = 'removed', removed_by = $2, removed_reason = $3, removed_at = $4, updated_at = $4
     WHERE id = $1 AND status = 'published'`,
    [id, by, reason, now],
  )
  return rowCount > 0
}

export async function liveSkillIds(q: Queryable): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    `SELECT id FROM skills WHERE status = 'published' AND live_at IS NOT NULL ORDER BY id`,
  )
  return rows.map((r) => r.id)
}

export async function liveSkillIdsByAuthor(q: Queryable, authorId: string): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    `SELECT id FROM skills WHERE author_id = $1 AND status = 'published' AND live_at IS NOT NULL ORDER BY id`,
    [authorId],
  )
  return rows.map((r) => r.id)
}
