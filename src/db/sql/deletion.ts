/** Deleting a prompt or a skill for good. What is left of it is a line in `deleted_items` (migration 0009). */
import type { ItemKind, PromptStatus } from '../../contract/catalog'
import type { Queryable } from '../types'

export interface DeletableItem {
  author_id: string
  status: PromptStatus
  title: string
  handle: string
  import_key: string | null
}

const TABLES: Record<ItemKind, { table: string; title: string }> = {
  prompt: { table: 'prompts', title: 'title' },
  skill: { table: 'skills', title: 'name' },
}

/** Whatever state it is in. Its row is locked until the transaction ends, so an approval or an edit waits (or went first). */
export async function lockItem(q: Queryable, kind: ItemKind, id: string): Promise<DeletableItem | null> {
  const { table, title } = TABLES[kind]
  const { rows } = await q.query<DeletableItem>(
    `SELECT k.author_id, k.status, k.${title} AS title, u.handle, k.import_key
     FROM ${table} k JOIN users u ON u.id = k.author_id
     WHERE k.id = $1
     FOR UPDATE OF k`,
    [id],
  )
  return rows[0] ?? null
}

/**
 * Deletes its row. What refers to it goes along (ON DELETE CASCADE): its images' rows, its likes, every counter of it, its
 * reports, its "More like this". So do the marks and tallies that name it without a foreign key; batches and the compact
 * sets in `counted_today` only hold IDs, which nothing counts any more, and are emptied every minute and every day.
 */
export async function deleteItem(q: Queryable, kind: ItemKind, id: string): Promise<boolean> {
  const { rowCount } = await q.query(`DELETE FROM ${TABLES[kind].table} WHERE id = $1`, [id])
  if (kind === 'prompt') {
    await q.query('DELETE FROM tallies WHERE prompt_id = $1', [id])
    await q.query('DELETE FROM seen_today WHERE prompt_id = $1', [id])
  }
  return rowCount > 0
}

export async function recordDeletion(
  q: Queryable,
  item: { id: string; kind: ItemKind; by: 'author' | 'admin'; importKey: string | null; now: Date },
): Promise<void> {
  await q.query(
    `INSERT INTO deleted_items (id, kind, deleted_by, import_key, deleted_at) VALUES ($1, $2, $3, $4, $5)`,
    [item.id, item.kind, item.by, item.importKey, item.now],
  )
}

/** The ID of what the import made for this key, if it was deleted. */
export async function findDeletedImport(q: Queryable, kind: ItemKind, key: string): Promise<string | null> {
  const { rows } = await q.query<{ id: string }>(
    `SELECT id FROM deleted_items WHERE kind = $1 AND import_key = $2 ORDER BY deleted_at DESC LIMIT 1`,
    [kind, key],
  )
  return rows[0]?.id ?? null
}
