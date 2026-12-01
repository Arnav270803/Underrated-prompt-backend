/** Example images of prompts and of skills: two tables with the same columns. */
import type { ImageRole, ItemKind } from '../../contract/catalog'
import type { ImageFormat } from '../../core/image'
import type { Queryable } from '../types'

export interface ImageRow {
  id: string
  /** The prompt or skill it belongs to. */
  item_id: string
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
  /** The file it was made from, if it came from the command line. */
  source_hash: string | null
  published_at: Date | null
}

export interface NewImage {
  id: string
  itemId: string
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
  sourceHash?: string | null
  now: Date
}

const TABLES: Record<ItemKind, { table: string; item: string }> = {
  prompt: { table: 'prompt_images', item: 'prompt_id' },
  skill: { table: 'skill_images', item: 'skill_id' },
}

const COLUMNS = `id, position, role, alt, width, height, thumb_width, thumb_height, full_key, thumb_key, full_bytes,
  thumb_bytes, format, source_hash, published_at`

/** Every image of these prompts (or skills), on the site yet or not, by item and in their order. */
export async function imagesOf(q: Queryable, kind: ItemKind, itemIds: string[]): Promise<ImageRow[]> {
  if (!itemIds.length) return []
  const { table, item } = TABLES[kind]
  const { rows } = await q.query<ImageRow>(
    `SELECT ${item} AS item_id, ${COLUMNS} FROM ${table} WHERE ${item} = ANY($1::text[]) ORDER BY ${item}, position, id`,
    [itemIds],
  )
  return rows
}

/** An image as a card or a page shows it. */
export interface CardImage {
  id: string
  role: ImageRole
  alt: string
  width: number
  height: number
  format: ImageFormat
}

/**
 * The images of the row `alias.id`, as a JSON list for a card. Only those the publisher has copied out: nothing public
 * ever names a file that isn't there yet.
 */
export function cardImages(kind: ItemKind, alias: string): string {
  const { table, item } = TABLES[kind]
  return `COALESCE((
           SELECT json_agg(json_build_object('id', i.id, 'role', i.role, 'alt', i.alt, 'format', i.format,
                                             'width', i.width, 'height', i.height) ORDER BY i.position, i.id)
           FROM ${table} i WHERE i.${item} = ${alias}.id AND i.published_at IS NOT NULL
         ), '[]'::json)`
}

export async function insertImage(q: Queryable, kind: ItemKind, image: NewImage): Promise<void> {
  const { table, item } = TABLES[kind]
  await q.query(
    `INSERT INTO ${table} (id, ${item}, position, role, alt, width, height, thumb_width, thumb_height,
                           full_key, thumb_key, full_bytes, thumb_bytes, created_at, format, source_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [
      image.id,
      image.itemId,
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
      image.sourceHash ?? null,
    ],
  )
}

export async function updateImageMeta(
  q: Queryable,
  kind: ItemKind,
  id: string,
  itemId: string,
  meta: { position: number; role: ImageRole; alt: string },
): Promise<boolean> {
  const { table, item } = TABLES[kind]
  const { rowCount } = await q.query(
    `UPDATE ${table} SET position = $3, role = $4, alt = $5 WHERE id = $1 AND ${item} = $2`,
    [id, itemId, meta.position, meta.role, meta.alt],
  )
  return rowCount > 0
}

/** The private files of an image. */
export interface ImageKeys {
  full_key: string
  thumb_key: string
}

/** Deletes an item's images except `keepIds`; returns the storage keys to clean up. */
export async function deleteImagesExcept(
  q: Queryable,
  kind: ItemKind,
  itemId: string,
  keepIds: string[],
): Promise<ImageKeys[]> {
  const { table, item } = TABLES[kind]
  const { rows } = await q.query<ImageKeys>(
    `DELETE FROM ${table} WHERE ${item} = $1 AND NOT (id = ANY($2::text[])) RETURNING full_key, thumb_key`,
    [itemId, keepIds],
  )
  return rows
}

export async function markImagesPublished(q: Queryable, kind: ItemKind, ids: string[], now: Date): Promise<void> {
  if (!ids.length) return
  await q.query(`UPDATE ${TABLES[kind].table} SET published_at = $2 WHERE id = ANY($1::text[])`, [ids, now])
}

export async function deleteImageRows(q: Queryable, kind: ItemKind, ids: string[]): Promise<void> {
  if (!ids.length) return
  await q.query(`DELETE FROM ${TABLES[kind].table} WHERE id = ANY($1::text[])`, [ids])
}

export interface LiveImageRef {
  kind: ItemKind
  item_id: string
  id: string
  format: ImageFormat
  /** Copied out (so it is on cards and pages). */
  published: boolean
}

/** Every image of everything live: what should be on the site. */
export async function liveImageRefs(q: Queryable): Promise<LiveImageRef[]> {
  const { rows } = await q.query<LiveImageRef>(
    (['prompt', 'skill'] as const)
      .map((kind) => {
        const { table, item } = TABLES[kind]
        return `SELECT '${kind}' AS kind, i.${item} AS item_id, i.id, i.format, i.published_at IS NOT NULL AS published
                FROM ${table} i JOIN ${kind}s k ON k.id = i.${item}
                WHERE k.status = 'published' AND k.live_at IS NOT NULL`
      })
      .join(' UNION ALL '),
  )
  return rows
}

/* ---------------------------------------------------------------- for the command line */

export interface PublishedItem {
  kind: ItemKind
  id: string
  slug: string
  title: string
  type: string
  admin_choice: boolean
  /** How many images it has, on the site yet or not. */
  images: number
}

const PUBLISHED_ITEMS = (['prompt', 'skill'] as const)
  .map((kind) => {
    const { table, item } = TABLES[kind]
    return `SELECT '${kind}' AS kind, k.id, k.slug, k.${kind === 'prompt' ? 'title' : 'name'} AS title, k.type,
                   k.admin_choice, (SELECT count(*)::int FROM ${table} i WHERE i.${item} = k.id) AS images
            FROM ${kind}s k WHERE k.status = 'published'`
  })
  .join(' UNION ALL ')

/** Everything published: prompts, then skills, by title. */
export async function publishedItems(q: Queryable): Promise<PublishedItem[]> {
  const { rows } = await q.query<PublishedItem>(`${PUBLISHED_ITEMS} ORDER BY kind, title, id`)
  return rows
}

/** The published prompt or skill with this ID. */
export async function findPublishedItem(q: Queryable, id: string): Promise<PublishedItem | null> {
  const { rows } = await q.query<PublishedItem>(`SELECT * FROM (${PUBLISHED_ITEMS}) AS k WHERE k.id = $1`, [id])
  return rows[0] ?? null
}
