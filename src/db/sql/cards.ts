import type { ImageRole } from '../../contract/catalog'
import type { ImageFormat } from '../../core/image'
import type { Queryable } from '../types'
import { type CreditColumns, creditColumns } from './credits'

/** Everything needed to draw a published prompt's card or page, in one row. */
export interface CardRow extends CreditColumns {
  id: string
  author_id: string
  slug: string
  title: string
  type: string
  what_it_does: string
  body: string
  variables: string[]
  tools: string[]
  tags: string[]
  sample_output: string | null
  tips: string | null
  settings: string | null
  video_url: string | null
  admin_choice: boolean
  published_at: Date
  handle: string
  display_name: string
  /** The author's picture on the site (a file name), or null. */
  avatar_live: string | null
  images: Array<{ id: string; role: ImageRole; alt: string; width: number; height: number; format: ImageFormat }>
}

const SELECT = `
  SELECT p.id, p.author_id, p.slug, p.title, p.type, p.what_it_does, p.body, p.variables, p.tools, p.tags,
         p.sample_output, p.tips, p.settings, p.video_url, p.published_at, p.admin_choice, ${creditColumns('p')},
         u.handle, u.display_name, u.avatar_live,
         COALESCE((
           SELECT json_agg(json_build_object('id', i.id, 'role', i.role, 'alt', i.alt, 'format', i.format,
                                             'width', i.width, 'height', i.height) ORDER BY i.position)
           FROM prompt_images i WHERE i.prompt_id = p.id
         ), '[]'::json) AS images
  FROM prompts p
  JOIN users u ON u.id = p.author_id
  WHERE p.status = 'published'`

/**
 * Published cards, all of them or just `ids`. `live` (the default) leaves out prompts the publisher hasn't
 * put out yet, so public files never show a card whose images aren't there.
 */
export async function loadCards(q: Queryable, ids?: string[], options: { live?: boolean } = {}): Promise<CardRow[]> {
  if (ids && !ids.length) return []
  const live = options.live === false ? '' : ' AND p.live_at IS NOT NULL'
  const { rows } = ids
    ? await q.query<CardRow>(`${SELECT}${live} AND p.id = ANY($1::text[]) ORDER BY p.published_at DESC, p.id`, [ids])
    : await q.query<CardRow>(`${SELECT}${live} ORDER BY p.published_at DESC, p.id`)
  return rows
}

/** Every live card of these creators, newest first, by creator. (None: they're not in the map.) */
export async function loadCardsByAuthors(q: Queryable, authorIds: string[]): Promise<Map<string, CardRow[]>> {
  const byAuthor = new Map<string, CardRow[]>()
  if (!authorIds.length) return byAuthor
  const { rows } = await q.query<CardRow>(
    `${SELECT} AND p.live_at IS NOT NULL AND p.author_id = ANY($1::uuid[]) ORDER BY p.published_at DESC, p.id`,
    [authorIds],
  )
  for (const row of rows) {
    const cards = byAuthor.get(row.author_id)
    if (cards) cards.push(row)
    else byAuthor.set(row.author_id, [row])
  }
  return byAuthor
}
