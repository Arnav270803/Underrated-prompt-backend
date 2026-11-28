/** Turns database rows into the shapes the API returns and the publisher writes. */
import type { PromptType } from '../contract/catalog'
import { FILE_PATHS } from '../contract/files'
import type { Card, Profile, PromptDetail, PublicImage, Stats, Submission } from '../contract/schemas'
import { IMAGE_FORMATS, type ImageFormat } from '../core/image'
import { UPLOADS } from '../core/limits'
import { toIso } from '../core/time'
import type { CardRow } from '../db/sql/cards'
import type { ImageRow } from '../db/sql/images'
import type { PromptRow } from '../db/sql/prompts'
import type { UserRow } from '../db/sql/users'
import type { Storage } from '../storage/types'

const optional = (value: string | null | undefined) => (value ? value : undefined)

/** A prompt nobody has seen, used, liked or copied yet. */
export const NO_STATS: Stats = { likes: 0, copies: 0, impressions: 0, used: 0 }

export function toProfile(user: Pick<UserRow, 'handle' | 'display_name' | 'bio' | 'links' | 'created_at'>): Profile {
  return {
    handle: user.handle,
    displayName: user.display_name,
    bio: user.bio,
    links: user.links,
    joinedAt: toIso(user.created_at),
  }
}

export function publicImageUrls(storage: Storage, promptId: string, imageId: string, format: ImageFormat) {
  const extension = IMAGE_FORMATS[format].extension as 'webp' | 'jpg'
  return {
    url: storage.publicUrl(FILE_PATHS.image(promptId, imageId, 'full', extension)),
    thumbUrl: storage.publicUrl(FILE_PATHS.image(promptId, imageId, 'thumb', extension)),
  }
}

export function toCard(row: CardRow, storage: Storage): Card {
  const images: PublicImage[] = row.images.map((image) => ({
    id: image.id,
    ...publicImageUrls(storage, row.id, image.id, image.format),
    width: image.width,
    height: image.height,
    role: image.role,
    alt: image.alt,
  }))
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    type: row.type as PromptType,
    whatItDoes: row.what_it_does,
    body: row.body,
    variables: row.variables,
    tools: row.tools,
    tags: row.tags,
    images,
    sampleOutput: optional(row.sample_output),
    author: { handle: row.handle, displayName: row.display_name },
    publishedAt: toIso(row.published_at),
  }
}

export function toDetail(row: CardRow, storage: Storage): PromptDetail {
  return {
    ...toCard(row, storage),
    tips: optional(row.tips),
    settings: optional(row.settings),
    videoUrl: optional(row.video_url),
  }
}

/**
 * A creator's own prompt (any status). Images that aren't public yet are shown through short-lived
 * private links.
 */
export async function toSubmission(
  prompt: PromptRow,
  author: Pick<UserRow, 'handle' | 'display_name'>,
  images: ImageRow[],
  stats: Stats,
  storage: Storage,
): Promise<Submission> {
  const isPublic = prompt.status === 'published'
  const mapped = await Promise.all(
    images.map(async (image) => {
      const urls =
        isPublic && image.published_at
          ? publicImageUrls(storage, prompt.id, image.id, image.format)
          : {
              url: await storage.presignGet(image.full_key, UPLOADS.privateLinkSeconds),
              thumbUrl: await storage.presignGet(image.thumb_key, UPLOADS.privateLinkSeconds),
            }
      return { id: image.id, ...urls, width: image.width, height: image.height, role: image.role, alt: image.alt }
    }),
  )
  return {
    id: prompt.id,
    slug: prompt.slug,
    title: prompt.title,
    type: prompt.type as PromptType,
    whatItDoes: prompt.what_it_does,
    body: prompt.body,
    variables: prompt.variables,
    tools: prompt.tools,
    tags: prompt.tags,
    images: mapped,
    sampleOutput: optional(prompt.sample_output),
    tips: optional(prompt.tips),
    settings: optional(prompt.settings),
    videoUrl: optional(prompt.video_url),
    author: { handle: author.handle, displayName: author.display_name },
    status: prompt.status,
    rejectReason: prompt.reject_reason,
    removedReason: prompt.removed_reason,
    createdAt: toIso(prompt.created_at),
    updatedAt: toIso(prompt.updated_at),
    publishedAt: prompt.published_at ? toIso(prompt.published_at) : null,
    stats,
  }
}
