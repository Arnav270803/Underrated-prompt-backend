/** Turns database rows into the shapes the API returns and the publisher writes. */
import type { PromptType } from '../contract/catalog'
import type { CreatorItem } from '../contract/creator'
import { FILE_PATHS } from '../contract/files'
import type {
  Card,
  CurationItem,
  Profile,
  PromptDetail,
  PublicImage,
  SkillCard,
  SkillDetail,
  SkillStats,
  SkillSubmission,
  Stats,
  Submission,
} from '../contract/schemas'
import { avatarFolder, avatarKey } from '../core/avatar'
import { IMAGE_FORMATS, type ImageFormat } from '../core/image'
import { UPLOADS } from '../core/limits'
import { toIso } from '../core/time'
import type { CardRow } from '../db/sql/cards'
import { type CreditColumns, creditDetailOf } from '../db/sql/credits'
import type { CardImage, ImageRow } from '../db/sql/images'
import type { PromptRow } from '../db/sql/prompts'
import type { SkillCardRow, SkillRow } from '../db/sql/skills'
import type { UserRow } from '../db/sql/users'
import type { Storage } from '../storage/types'

const optional = (value: string | null | undefined) => (value ? value : undefined)

/** A prompt nobody has seen, used, liked or copied yet... */
export const NO_STATS: Stats = { likes: 0, copies: 0, impressions: 0, used: 0 }
/** ...and a skill. */
export const NO_SKILL_STATS: SkillStats = { impressions: 0, used: 0 }

/** Where a creator's picture is on the site. */
function publicAvatarUrl(storage: Storage, userId: string, file: string): string {
  return storage.publicUrl(FILE_PATHS.avatar(avatarFolder(userId), file))
}

/** What everyone sees of a creator: their picture once the publisher has put it out. */
export function toProfile(
  user: Pick<UserRow, 'id' | 'handle' | 'display_name' | 'bio' | 'links' | 'created_at' | 'avatar_live'>,
  storage: Storage,
): Profile {
  return {
    handle: user.handle,
    displayName: user.display_name,
    bio: user.bio,
    links: user.links,
    joinedAt: toIso(user.created_at),
    avatarUrl: user.avatar_live ? publicAvatarUrl(storage, user.id, user.avatar_live) : null,
  }
}

/** A creator's own profile: the picture they chose, at once. Until it's out, through a short-lived private link. */
export async function toOwnProfile(user: UserRow, storage: Storage): Promise<Profile> {
  const profile = toProfile(user, storage)
  if (user.avatar === user.avatar_live) return profile
  const avatarUrl = user.avatar
    ? await storage.presignGet(avatarKey(user.id, user.avatar), UPLOADS.privateLinkSeconds)
    : null
  return { ...profile, avatarUrl }
}

/** Where an item's image is on the public side. */
export function publicImageKeys(itemId: string, image: { id: string; format: ImageFormat }) {
  const extension = IMAGE_FORMATS[image.format].extension as 'webp' | 'jpg'
  return {
    full: FILE_PATHS.image(itemId, image.id, 'full', extension),
    thumb: FILE_PATHS.image(itemId, image.id, 'thumb', extension),
  }
}

function toPublicImage(itemId: string, image: CardImage, storage: Storage): PublicImage {
  const keys = publicImageKeys(itemId, image)
  return {
    id: image.id,
    url: storage.publicUrl(keys.full),
    thumbUrl: storage.publicUrl(keys.thumb),
    width: image.width,
    height: image.height,
    role: image.role,
    alt: image.alt,
  }
}

/** Every image of an item. Those that aren't on the site (yet) are shown through short-lived private links. */
export function toImages(images: ImageRow[], storage: Storage, itemPublished: boolean): Promise<PublicImage[]> {
  return Promise.all(
    images.map(async (image) => {
      const shown = toPublicImage(image.item_id, image, storage)
      if (itemPublished && image.published_at) return shown
      return {
        ...shown,
        url: await storage.presignGet(image.full_key, UPLOADS.privateLinkSeconds),
        thumbUrl: await storage.presignGet(image.thumb_key, UPLOADS.privateLinkSeconds),
      }
    }),
  )
}

/** Who posted it, on a card. */
function toAuthor(
  row: { author_id: string; handle: string; display_name: string; avatar_live: string | null },
  storage: Storage,
): Card['author'] {
  return {
    handle: row.handle,
    displayName: row.display_name,
    avatarUrl: row.avatar_live ? publicAvatarUrl(storage, row.author_id, row.avatar_live) : undefined,
  }
}

/** The part of a credit a card shows. */
function toCardCredit(row: CreditColumns): Card['credit'] {
  const credit = creditDetailOf(row)
  return credit && { authors: credit.authors, sourceUrl: credit.sourceUrl, license: credit.license }
}

const adminChoice = (row: { admin_choice: boolean }) => (row.admin_choice ? (true as const) : undefined)

export function toCard(row: CardRow, storage: Storage): Card {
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
    images: row.images.map((image) => toPublicImage(row.id, image, storage)),
    sampleOutput: optional(row.sample_output),
    author: toAuthor(row, storage),
    credit: toCardCredit(row),
    adminChoice: adminChoice(row),
    publishedAt: toIso(row.published_at),
  }
}

export function toSkillCard(row: SkillCardRow, storage: Storage): SkillCard {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    type: row.type as PromptType,
    whatItDoes: row.what_it_does,
    images: row.images.length ? row.images.map((image) => toPublicImage(row.id, image, storage)) : undefined,
    command: row.install.find((step) => step.command)?.command,
    language: optional(row.language),
    author: toAuthor(row, storage),
    credit: toCardCredit(row),
    adminChoice: adminChoice(row),
    publishedAt: toIso(row.published_at),
  }
}

export function toSkillDetail(row: SkillCardRow, storage: Storage): SkillDetail {
  return {
    ...toSkillCard(row, storage),
    body: row.body,
    install: row.install.map(({ label, command, text }) => ({ label, command, text })),
    requirements: optional(row.requirements),
    caveats: row.caveats,
    credit: creditDetailOf(row),
  }
}

/** A prompt or a skill, as the admin's list of them shows it. */
export function toCurationItem(
  kind: CurationItem['kind'],
  row: CardRow | SkillCardRow,
  storage: Storage,
): CurationItem {
  return {
    kind,
    id: row.id,
    slug: row.slug,
    title: 'name' in row ? row.name : row.title,
    type: row.type as PromptType,
    images: row.images.map((image) => toPublicImage(row.id, image, storage)),
    author: toAuthor(row, storage),
    adminChoice: row.admin_choice,
    credit: creditDetailOf(row) ?? null,
    publishedAt: toIso(row.published_at),
  }
}

/** What a creator's pass needs to know about one of their prompts (src/contract/creator.ts). */
export function toCreatorItem(row: CardRow, stats: Stats | undefined): CreatorItem {
  return {
    type: row.type as PromptType,
    variables: row.variables,
    showsResult: Boolean(row.sample_output) || row.images.some((image) => image.role === 'result'),
    credited: Boolean(creditDetailOf(row)),
    stats: stats ?? NO_STATS,
  }
}

export function toDetail(row: CardRow, storage: Storage): PromptDetail {
  return {
    ...toCard(row, storage),
    tips: optional(row.tips),
    settings: optional(row.settings),
    videoUrl: optional(row.video_url),
    credit: creditDetailOf(row),
  }
}

/** A creator's own prompt (any status). */
export async function toSubmission(
  prompt: PromptRow,
  author: Pick<UserRow, 'handle' | 'display_name'>,
  images: ImageRow[],
  stats: Stats,
  storage: Storage,
): Promise<Submission> {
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
    images: await toImages(images, storage, prompt.status === 'published'),
    sampleOutput: optional(prompt.sample_output),
    tips: optional(prompt.tips),
    settings: optional(prompt.settings),
    videoUrl: optional(prompt.video_url),
    author: { handle: author.handle, displayName: author.display_name },
    credit: creditDetailOf(prompt),
    adminChoice: adminChoice(prompt),
    status: prompt.status,
    rejectReason: prompt.reject_reason,
    removedReason: prompt.removed_reason,
    createdAt: toIso(prompt.created_at),
    updatedAt: toIso(prompt.updated_at),
    publishedAt: prompt.published_at ? toIso(prompt.published_at) : null,
    stats,
  }
}

/** A creator's own skill (any status). */
export async function toSkillSubmission(
  skill: SkillRow,
  author: Pick<UserRow, 'handle' | 'display_name'>,
  images: ImageRow[],
  stats: SkillStats,
  storage: Storage,
): Promise<SkillSubmission> {
  return {
    id: skill.id,
    slug: skill.slug,
    name: skill.name,
    type: skill.type as PromptType,
    whatItDoes: skill.what_it_does,
    images: images.length ? await toImages(images, storage, skill.status === 'published') : undefined,
    command: skill.install.find((step) => step.command)?.command,
    language: optional(skill.language),
    body: skill.body,
    install: skill.install,
    requirements: optional(skill.requirements),
    caveats: skill.caveats,
    author: { handle: author.handle, displayName: author.display_name },
    credit: creditDetailOf(skill),
    adminChoice: adminChoice(skill),
    status: skill.status,
    rejectReason: skill.reject_reason,
    removedReason: skill.removed_reason,
    createdAt: toIso(skill.created_at),
    updatedAt: toIso(skill.updated_at),
    publishedAt: skill.published_at ? toIso(skill.published_at) : null,
    stats,
  }
}
