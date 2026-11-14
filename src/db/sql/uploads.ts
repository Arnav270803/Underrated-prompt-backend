import type { Queryable } from '../types'

export interface UploadRow {
  id: string
  user_id: string
  full_key: string
  thumb_key: string
  status: 'issued' | 'attached' | 'deleted'
  created_at: Date
  expires_at: Date
}

export async function insertUpload(
  q: Queryable,
  upload: { id: string; userId: string; fullKey: string; thumbKey: string; now: Date; expiresAt: Date },
): Promise<void> {
  await q.query(
    `INSERT INTO uploads (id, user_id, full_key, thumb_key, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)`,
    [upload.id, upload.userId, upload.fullKey, upload.thumbKey, upload.now, upload.expiresAt],
  )
}

export async function getUploads(q: Queryable, ids: string[]): Promise<UploadRow[]> {
  if (!ids.length) return []
  const { rows } = await q.query<UploadRow>('SELECT * FROM uploads WHERE id = ANY($1::text[])', [ids])
  return rows
}

/** Claims uploads for a prompt. Returns the IDs actually claimed (already-used ones are left out). */
export async function markUploadsAttached(q: Queryable, ids: string[], userId: string): Promise<string[]> {
  if (!ids.length) return []
  const { rows } = await q.query<{ id: string }>(
    `UPDATE uploads SET status = 'attached'
     WHERE id = ANY($1::text[]) AND user_id = $2 AND status = 'issued'
     RETURNING id`,
    [ids, userId],
  )
  return rows.map((r) => r.id)
}

export async function unattachedUploadsBefore(q: Queryable, before: Date, limit: number): Promise<UploadRow[]> {
  const { rows } = await q.query<UploadRow>(
    `SELECT * FROM uploads WHERE status = 'issued' AND created_at < $1 ORDER BY created_at LIMIT $2`,
    [before, limit],
  )
  return rows
}

export async function markUploadsDeleted(q: Queryable, ids: string[]): Promise<void> {
  if (!ids.length) return
  await q.query(`UPDATE uploads SET status = 'deleted' WHERE id = ANY($1::text[])`, [ids])
}
