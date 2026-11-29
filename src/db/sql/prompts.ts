import type { PromptStatus } from '../../contract/catalog'
import type { Queryable } from '../types'
import type { CreditColumns } from './credits'

export interface PromptRow extends CreditColumns {
  id: string
  author_id: string
  status: PromptStatus
  title: string
  slug: string
  type: string
  what_it_does: string
  body: string
  variables: string[]
  tools: string[]
  tags: string[]
  video_url: string | null
  sample_output: string | null
  tips: string | null
  settings: string | null
  content_hash: string
  admin_choice: boolean
  import_key: string | null
  import_hash: string | null
  reject_reason: string | null
  removed_by: 'author' | 'admin' | null
  removed_reason: string | null
  created_at: Date
  updated_at: Date
  submitted_at: Date
  published_at: Date | null
  live_at: Date | null
  removed_at: Date | null
}

/** The fields a creator writes. */
export interface PromptContent {
  title: string
  slug: string
  type: string
  whatItDoes: string
  body: string
  variables: string[]
  tools: string[]
  tags: string[]
  videoUrl: string | null
  sampleOutput: string | null
  tips: string | null
  settings: string | null
  contentHash: string
}

export async function getPrompt(q: Queryable, id: string): Promise<PromptRow | null> {
  const { rows } = await q.query<PromptRow>('SELECT * FROM prompts WHERE id = $1', [id])
  return rows[0] ?? null
}

export async function getPromptStatus(q: Queryable, id: string): Promise<PromptStatus | null> {
  const { rows } = await q.query<{ status: PromptStatus }>('SELECT status FROM prompts WHERE id = $1', [id])
  return rows[0]?.status ?? null
}

export async function insertPrompt(
  q: Queryable,
  prompt: PromptContent & { id: string; authorId: string; status: PromptStatus; now: Date; publishedAt?: Date | null },
): Promise<void> {
  await q.query(
    `INSERT INTO prompts (id, author_id, status, title, slug, type, what_it_does, body, variables, tools, tags,
                          video_url, sample_output, tips, settings, content_hash,
                          created_at, updated_at, submitted_at, published_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $17, $17, $18)`,
    [
      prompt.id,
      prompt.authorId,
      prompt.status,
      prompt.title,
      prompt.slug,
      prompt.type,
      prompt.whatItDoes,
      prompt.body,
      prompt.variables,
      prompt.tools,
      prompt.tags,
      prompt.videoUrl,
      prompt.sampleOutput,
      prompt.tips,
      prompt.settings,
      prompt.contentHash,
      prompt.now,
      prompt.publishedAt ?? null,
    ],
  )
}

/** A creator's edit: only while pending or rejected, and it goes back to review. */
export async function updatePromptContent(
  q: Queryable,
  id: string,
  content: PromptContent,
  now: Date,
): Promise<boolean> {
  const { rowCount } = await q.query(
    `UPDATE prompts
     SET title = $2, slug = $3, type = $4, what_it_does = $5, body = $6, variables = $7, tools = $8, tags = $9,
         video_url = $10, sample_output = $11, tips = $12, settings = $13, content_hash = $14,
         status = 'pending', reject_reason = NULL, submitted_at = $15, updated_at = $15
     WHERE id = $1 AND status IN ('pending', 'rejected')`,
    [
      id,
      content.title,
      content.slug,
      content.type,
      content.whatItDoes,
      content.body,
      content.variables,
      content.tools,
      content.tags,
      content.videoUrl,
      content.sampleOutput,
      content.tips,
      content.settings,
      content.contentHash,
      now,
    ],
  )
  return rowCount > 0
}

export async function deletePrompt(q: Queryable, id: string): Promise<boolean> {
  const { rowCount } = await q.query('DELETE FROM prompts WHERE id = $1', [id])
  return rowCount > 0
}

/** The creator's own list (prompts they deleted themselves are hidden). */
export async function listPromptsByAuthor(q: Queryable, authorId: string): Promise<PromptRow[]> {
  const { rows } = await q.query<PromptRow>(
    `SELECT * FROM prompts
     WHERE author_id = $1 AND removed_by IS DISTINCT FROM 'author'
     ORDER BY updated_at DESC`,
    [authorId],
  )
  return rows
}

export async function countPendingByAuthor(q: Queryable, authorId: string, exceptId?: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM prompts WHERE author_id = $1 AND status = 'pending' AND id <> $2`,
    [authorId, exceptId ?? ''],
  )
  return rows[0]?.n ?? 0
}

export async function findLiveByHash(q: Queryable, hash: string): Promise<{ id: string; title: string } | null> {
  const { rows } = await q.query<{ id: string; title: string }>(
    `SELECT id, title FROM prompts WHERE content_hash = $1 AND status IN ('pending', 'published') LIMIT 1`,
    [hash],
  )
  return rows[0] ?? null
}

/* ---------------------------------------------------------------- moderation transitions */

export async function approvePrompt(q: Queryable, id: string, now: Date): Promise<{ author_id: string } | null> {
  const { rows } = await q.query<{ author_id: string }>(
    `UPDATE prompts SET status = 'published', published_at = $2, updated_at = $2
     WHERE id = $1 AND status = 'pending'
     RETURNING author_id`,
    [id, now],
  )
  return rows[0] ?? null
}

export async function rejectPrompt(q: Queryable, id: string, reason: string | null, now: Date): Promise<boolean> {
  const { rowCount } = await q.query(
    `UPDATE prompts SET status = 'rejected', reject_reason = $2, updated_at = $3
     WHERE id = $1 AND status = 'pending'`,
    [id, reason, now],
  )
  return rowCount > 0
}

export async function removePublishedPrompt(
  q: Queryable,
  id: string,
  by: 'author' | 'admin',
  reason: string,
  now: Date,
): Promise<{ author_id: string } | null> {
  const { rows } = await q.query<{ author_id: string }>(
    `UPDATE prompts SET status = 'removed', removed_by = $2, removed_reason = $3, removed_at = $4, updated_at = $4
     WHERE id = $1 AND status = 'published'
     RETURNING author_id`,
    [id, by, reason, now],
  )
  return rows[0] ?? null
}

export async function pendingQueue(q: Queryable, limit: number): Promise<PromptRow[]> {
  const { rows } = await q.query<PromptRow>(
    `SELECT * FROM prompts WHERE status = 'pending' ORDER BY submitted_at, id LIMIT $1`,
    [limit],
  )
  return rows
}

/** Published prompts most similar to `body` (trigram similarity, uses the GIN index). */
export async function similarPublished(
  q: Queryable,
  body: string,
  options: { threshold: number; limit: number; excludeId?: string },
): Promise<Array<{ id: string; similarity: number }>> {
  await q.query(`SELECT set_config('pg_trgm.similarity_threshold', $1, true)`, [String(options.threshold)])
  const { rows } = await q.query<{ id: string; similarity: number }>(
    `SELECT id, similarity(body, $1)::float8 AS similarity
     FROM prompts
     WHERE status = 'published' AND body % $1 AND id <> $3
     ORDER BY similarity DESC, id
     LIMIT $2`,
    [body, options.limit, options.excludeId ?? ''],
  )
  return rows
}

/** The publisher marks a prompt live once its images and page are out. */
export async function markPromptLive(q: Queryable, id: string, now: Date): Promise<boolean> {
  const { rowCount } = await q.query(
    `UPDATE prompts SET live_at = $2 WHERE id = $1 AND status = 'published' AND live_at IS NULL`,
    [id, now],
  )
  return rowCount > 0
}

export async function countByAuthorAndStatus(q: Queryable, authorId: string, status: PromptStatus): Promise<number> {
  const { rows } = await q.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM prompts WHERE author_id = $1 AND status = $2`,
    [authorId, status],
  )
  return rows[0]?.n ?? 0
}
