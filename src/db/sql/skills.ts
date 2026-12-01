import type { PromptStatus } from '../../contract/catalog'
import type { InstallStep } from '../../contract/schemas'
import type { Queryable } from '../types'
import { type CreditColumns, creditColumns } from './credits'
import { type CardImage, cardImages } from './images'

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
  reject_reason: string | null
  removed_by: 'author' | 'admin' | null
  removed_reason: string | null
  created_at: Date
  updated_at: Date
  published_at: Date | null
  live_at: Date | null
}

/** What whoever posts it writes. */
export interface SkillContent {
  name: string
  slug: string
  type: string
  whatItDoes: string
  body: string
  install: InstallStep[]
  requirements: string | null
  caveats: string[]
  language: string | null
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
  /** Those on the site. */
  images: CardImage[]
  impressions: number
  used: number
}

const SELECT = `
  SELECT k.id, k.author_id, k.slug, k.name, k.type, k.what_it_does, k.body, k.install, k.requirements, k.caveats,
         k.language, k.admin_choice, k.published_at, ${creditColumns('k')},
         u.handle, u.display_name, u.avatar_live, ${cardImages('skill', 'k')} AS images,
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

/** The counters of these skills (those that have any), by skill ID. */
export async function statsOfSkills(
  q: Queryable,
  ids: string[],
): Promise<Map<string, { impressions: number; used: number }>> {
  if (!ids.length) return new Map()
  const { rows } = await q.query<{ skill_id: string; impressions: number; used: number }>(
    'SELECT skill_id, impressions, used FROM skill_stats WHERE skill_id = ANY($1::text[])',
    [ids],
  )
  return new Map(rows.map(({ skill_id, ...stats }) => [skill_id, stats]))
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

/* ---------------------------------------------------------------- what creators share */

/** Waiting for review (the status's default). */
export async function insertSkill(
  q: Queryable,
  skill: SkillContent & { id: string; authorId: string; now: Date },
): Promise<void> {
  await q.query(
    `INSERT INTO skills (id, author_id, name, slug, type, what_it_does, body, install, requirements, caveats, language,
                         created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $12)`,
    [
      skill.id,
      skill.authorId,
      skill.name,
      skill.slug,
      skill.type,
      skill.whatItDoes,
      skill.body,
      JSON.stringify(skill.install),
      skill.requirements,
      skill.caveats,
      skill.language,
      skill.now,
    ],
  )
}

/** A creator's edit: only while pending or rejected, and it goes back to review. */
export async function updateSkillContent(q: Queryable, id: string, content: SkillContent, now: Date): Promise<boolean> {
  const { rowCount } = await q.query(
    `UPDATE skills
     SET name = $2, slug = $3, type = $4, what_it_does = $5, body = $6, install = $7::jsonb, requirements = $8,
         caveats = $9, language = $10, status = 'pending', reject_reason = NULL, updated_at = $11
     WHERE id = $1 AND status IN ('pending', 'rejected')`,
    [
      id,
      content.name,
      content.slug,
      content.type,
      content.whatItDoes,
      content.body,
      JSON.stringify(content.install),
      content.requirements,
      content.caveats,
      content.language,
      now,
    ],
  )
  return rowCount > 0
}

/** One that isn't published. */
export async function deleteSkill(q: Queryable, id: string): Promise<boolean> {
  const { rowCount } = await q.query(`DELETE FROM skills WHERE id = $1 AND status IN ('pending', 'rejected')`, [id])
  return rowCount > 0
}

/** The creator's own list (skills they deleted themselves are hidden). */
export async function listSkillsByAuthor(q: Queryable, authorId: string): Promise<SkillRow[]> {
  const { rows } = await q.query<SkillRow>(
    `SELECT * FROM skills
     WHERE author_id = $1 AND removed_by IS DISTINCT FROM 'author'
     ORDER BY updated_at DESC, id`,
    [authorId],
  )
  return rows
}

/** Two skills are "the same" if their texts match after lower-casing and collapsing whitespace, as for prompts. */
const comparable = (value: string) => `btrim(regexp_replace(lower(${value}), '\\s+', ' ', 'g'))`

/** One with this text that is waiting or published. (Few are ever shared, so this needs no index.) */
export async function findLiveSkillByText(
  q: Queryable,
  body: string,
  exceptId = '',
): Promise<{ id: string; name: string } | null> {
  const { rows } = await q.query<{ id: string; name: string }>(
    `SELECT id, name FROM skills
     WHERE status IN ('pending', 'published') AND id <> $2 AND ${comparable('body')} = ${comparable('$1::text')}
     LIMIT 1`,
    [body, exceptId],
  )
  return rows[0] ?? null
}

/** The review queue, oldest first. */
export async function pendingSkills(q: Queryable, limit: number): Promise<SkillRow[]> {
  const { rows } = await q.query<SkillRow>(
    `SELECT * FROM skills WHERE status = 'pending' ORDER BY updated_at, id LIMIT $1`,
    [limit],
  )
  return rows
}

export async function approveSkill(q: Queryable, id: string, now: Date): Promise<boolean> {
  const { rowCount } = await q.query(
    `UPDATE skills SET status = 'published', published_at = $2, updated_at = $2 WHERE id = $1 AND status = 'pending'`,
    [id, now],
  )
  return rowCount > 0
}

export async function rejectSkill(q: Queryable, id: string, reason: string | null, now: Date): Promise<boolean> {
  const { rowCount } = await q.query(
    `UPDATE skills SET status = 'rejected', reject_reason = $2, updated_at = $3 WHERE id = $1 AND status = 'pending'`,
    [id, reason, now],
  )
  return rowCount > 0
}

/* ---------------------------------------------------------------- what is live */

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
