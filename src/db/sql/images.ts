import type { ImageRole } from '../../contract/catalog'
import type { ImageFormat } from '../../core/image'
import type { Queryable } from '../types'

export interface ImageRow {
  id: string
  prompt_id: string
  position: number
  role: ImageRole
  alt: string
  width: number
  height: number
  thumb_width: number
  thumb_height: number
  full_key: string
  thumb_key: string
  full_bytes: number
  thumb_bytes: number
  format: ImageFormat
  published_at: Date | null
}

export interface NewImage {
  id: string
  promptId: string
  position: number
  role: ImageRole
  alt: string
  width: number
  height: number
  thumbWidth: number
  thumbHeight: number
  fullKey: string
  thumbKey: string
  fullBytes: number
  thumbBytes: number
  format: ImageFormat
  now: Date
}

export async function imagesForPrompts(q: Queryable, promptIds: string[]): Promise<ImageRow[]> {
  if (!promptIds.length) return []
  const { rows } = await q.query<ImageRow>(
    `SELECT * FROM prompt_images WHERE prompt_id = ANY($1::text[]) ORDER BY prompt_id, position`,
    [promptIds],
  )
  return rows
}

export async function insertImage(q: Queryable, image: NewImage): Promise<void> {
  await q.query(
    `INSERT INTO prompt_images (id, prompt_id, position, role, alt, width, height, thumb_width, thumb_height,
                                full_key, thumb_key, full_bytes, thumb_bytes, created_at, format)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      image.id,
      image.promptId,
      image.position,
      image.role,
      image.alt,
      image.width,
      image.height,
      image.thumbWidth,
      image.thumbHeight,
      image.fullKey,
      image.thumbKey,
      image.fullBytes,
      image.thumbBytes,
      image.now,
      image.format,
    ],
  )
}

export async function updateImageMeta(
  q: Queryable,
  id: string,
  promptId: string,
  meta: { position: number; role: ImageRole; alt: string },
): Promise<boolean> {
  const { rowCount } = await q.query(
    `UPDATE prompt_images SET position = $3, role = $4, alt = $5 WHERE id = $1 AND prompt_id = $2`,
    [id, promptId, meta.position, meta.role, meta.alt],
  )
  return rowCount > 0
}

/** Deletes a prompt's images except `keepIds`; returns the storage keys to clean up. */
export async function deleteImagesExcept(
  q: Queryable,
  promptId: string,
  keepIds: string[],
): Promise<Array<{ full_key: string; thumb_key: string }>> {
  const { rows } = await q.query<{ full_key: string; thumb_key: string }>(
    `DELETE FROM prompt_images WHERE prompt_id = $1 AND NOT (id = ANY($2::text[])) RETURNING full_key, thumb_key`,
    [promptId, keepIds],
  )
  return rows
}

export async function markImagesPublished(q: Queryable, ids: string[], now: Date): Promise<void> {
  if (!ids.length) return
  await q.query(`UPDATE prompt_images SET published_at = $2 WHERE id = ANY($1::text[])`, [ids, now])
}
