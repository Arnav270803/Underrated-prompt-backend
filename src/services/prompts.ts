/**
 * A creator's own prompts: submit, edit while waiting or rejected, withdraw or delete, and "my submissions".
 */

import type { MySubmissionsResponse, PromptInput, Submission } from '../contract/schemas'
import { extractVariables, normalizeForDuplicateCheck, slugify } from '../contract/text'
import { fail, isUniqueViolation } from '../core/errors'
import { sha256Hex } from '../core/hash'
import { newImageId, newPromptId } from '../core/ids'
import { RATE_LIMITS } from '../core/limits'
import { endOfUtcDay, utcDay } from '../core/time'
import { deleteImagesExcept, imagesForPrompts, insertImage, updateImageMeta } from '../db/sql/images'
import {
  countPendingByAuthor,
  deletePrompt,
  findLiveByHash,
  getPrompt,
  insertPrompt,
  listPromptsByAuthor,
  type PromptContent,
  removePublishedPrompt,
  updatePromptContent,
} from '../db/sql/prompts'
import { insertOutbox } from '../db/sql/publishing'
import { bumpCounter } from '../db/sql/rate'
import { markUploadsAttached } from '../db/sql/uploads'
import type { Queryable } from '../db/types'
import { requireActiveCreator, requireProfile } from './accounts'
import type { Deps, Identity } from './types'
import { type VerifiedUpload, verifyUploads } from './uploads'
import { toSubmission } from './views'

const DUPLICATE = 'This exact prompt is already on the site.'

export function contentHash(body: string): string {
  return sha256Hex(normalizeForDuplicateCheck(body))
}

function toContent(input: PromptInput): PromptContent {
  return {
    title: input.title,
    slug: slugify(input.title),
    type: input.type,
    whatItDoes: input.whatItDoes,
    body: input.body,
    variables: extractVariables(input.body),
    tools: input.tools,
    tags: input.tags,
    videoUrl: input.videoUrl || null,
    sampleOutput: input.sampleOutput || null,
    tips: input.tips || null,
    settings: input.settings || null,
    contentHash: contentHash(input.body),
  }
}

async function attachImages(
  q: Queryable,
  promptId: string,
  userId: string,
  images: PromptInput['images'],
  verified: Map<string, VerifiedUpload>,
  now: Date,
) {
  const uploadIds = images.flatMap((i) => (i.uploadId ? [i.uploadId] : []))
  const claimed = await markUploadsAttached(q, uploadIds, userId)
  if (claimed.length !== uploadIds.length) throw fail.validation({ images: 'An image was already used. Add it again.' })

  for (const [position, image] of images.entries()) {
    if (image.imageId) {
      const ok = await updateImageMeta(q, image.imageId, promptId, { position, role: image.role, alt: image.alt })
      if (!ok) throw fail.validation({ images: 'One of the images no longer exists. Add it again.' })
      continue
    }
    const found = verified.get(image.uploadId!)!
    await insertImage(q, {
      id: newImageId(),
      promptId,
      position,
      role: image.role,
      alt: image.alt,
      width: found.width,
      height: found.height,
      thumbWidth: found.thumbWidth,
      thumbHeight: found.thumbHeight,
      fullKey: found.upload.full_key,
      thumbKey: found.upload.thumb_key,
      fullBytes: found.fullBytes,
      thumbBytes: found.thumbBytes,
      format: found.format,
      now,
    })
  }
}

export function createPromptService(deps: Deps) {
  const { db, storage, clock, log } = deps

  async function duplicateError(hash: string) {
    const existing = await findLiveByHash(db, hash)
    const message = existing ? `${DUPLICATE.slice(0, -1)}: “${existing.title}”.` : DUPLICATE
    return fail.conflict(message, { body: message })
  }

  async function view(promptId: string, author: { handle: string; display_name: string }): Promise<Submission> {
    const prompt = await getPrompt(db, promptId)
    if (!prompt) throw fail.notFound()
    const images = await imagesForPrompts(db, [promptId])
    const { rows } = await db.query<{ likes: number; copies: number; views: number }>(
      'SELECT likes, copies, views FROM prompt_stats WHERE prompt_id = $1',
      [promptId],
    )
    return toSubmission(prompt, author, images, rows[0] ?? { likes: 0, copies: 0, views: 0 }, storage)
  }

  async function deleteFiles(keys: Array<{ full_key: string; thumb_key: string }>) {
    await Promise.all(
      keys
        .flatMap((k) => [k.full_key, k.thumb_key])
        .map((key) =>
          storage.deletePrivate(key).catch((error) => log.warn('Could not delete an image file', { key, error })),
        ),
    )
  }

  return {
    async submit(identity: Identity, input: PromptInput): Promise<Submission> {
      const now = clock()
      const user = await requireActiveCreator(db, identity)
      if (input.images.some((i) => i.imageId)) throw fail.validation({ images: 'Add new images as uploads.' })
      const pending = await countPendingByAuthor(db, user.id)
      if (pending >= RATE_LIMITS.submissionsPerUser.pending) {
        throw fail.rateLimited(
          `You already have ${pending} prompts waiting for review. Please wait until they're reviewed.`,
        )
      }
      const verified = await verifyUploads(
        deps,
        user.id,
        input.images.map((i) => i.uploadId!),
      )
      const content = toContent(input)
      const id = newPromptId()
      try {
        await db.tx(async (q) => {
          const today = await bumpCounter(q, `sub:d:${user.id}:${utcDay(now)}`, endOfUtcDay(now))
          if (today > RATE_LIMITS.submissionsPerUser.day) {
            throw fail.rateLimited(
              `You can share up to ${RATE_LIMITS.submissionsPerUser.day} prompts a day. Try again tomorrow.`,
            )
          }
          await insertPrompt(q, { ...content, id, authorId: user.id, status: 'pending', now })
          await attachImages(q, id, user.id, input.images, verified, now)
        })
      } catch (error) {
        if (isUniqueViolation(error)) throw await duplicateError(content.contentHash)
        throw error
      }
      return view(id, user)
    },

    async update(identity: Identity, id: string, input: PromptInput): Promise<Submission> {
      const now = clock()
      const user = await requireActiveCreator(db, identity)
      const existing = await getPrompt(db, id)
      if (!existing || existing.author_id !== user.id || existing.removed_by === 'author') throw fail.notFound()
      if (existing.status !== 'pending' && existing.status !== 'rejected') {
        throw fail.conflict('Published prompts can’t be edited.')
      }
      if (existing.status === 'rejected') {
        const pending = await countPendingByAuthor(db, user.id, id)
        if (pending >= RATE_LIMITS.submissionsPerUser.pending) {
          throw fail.rateLimited(`You already have ${pending} prompts waiting for review.`)
        }
      }
      const current = await imagesForPrompts(db, [id])
      const keep = input.images.flatMap((i) => (i.imageId ? [i.imageId] : []))
      if (keep.some((imageId) => !current.some((c) => c.id === imageId))) {
        throw fail.validation({ images: 'One of the images no longer exists. Add it again.' })
      }
      const verified = await verifyUploads(
        deps,
        user.id,
        input.images.flatMap((i) => (i.uploadId ? [i.uploadId] : [])),
      )
      const content = toContent(input)
      let removedFiles: Array<{ full_key: string; thumb_key: string }> = []
      try {
        await db.tx(async (q) => {
          if (!(await updatePromptContent(q, id, content, now)))
            throw fail.conflict('Published prompts can’t be edited.')
          removedFiles = await deleteImagesExcept(q, id, keep)
          await attachImages(q, id, user.id, input.images, verified, now)
        })
      } catch (error) {
        if (isUniqueViolation(error)) throw await duplicateError(content.contentHash)
        throw error
      }
      await deleteFiles(removedFiles)
      return view(id, user)
    },

    /** Waiting or rejected: deleted for good. Published: taken down (kept for the record) and unpublished. */
    async remove(identity: Identity, id: string): Promise<{ ok: true }> {
      const now = clock()
      const user = await requireProfile(db, identity)
      const existing = await getPrompt(db, id)
      if (!existing || existing.author_id !== user.id || existing.status === 'removed') throw fail.notFound()

      if (existing.status === 'published') {
        await db.tx(async (q) => {
          if (!(await removePublishedPrompt(q, id, 'author', 'Deleted by the author', now))) throw fail.notFound()
          await insertOutbox(q, 'unpublish', id)
        })
        return { ok: true }
      }

      const images = await imagesForPrompts(db, [id])
      await deletePrompt(db, id)
      await deleteFiles(images)
      return { ok: true }
    },

    async listMine(identity: Identity): Promise<MySubmissionsResponse> {
      const user = await requireProfile(db, identity)
      const prompts = await listPromptsByAuthor(db, user.id)
      const ids = prompts.map((p) => p.id)
      const images = await imagesForPrompts(db, ids)
      const { rows: stats } = await db.query<{ prompt_id: string; likes: number; copies: number; views: number }>(
        'SELECT prompt_id, likes, copies, views FROM prompt_stats WHERE prompt_id = ANY($1::text[])',
        [ids],
      )
      const items = await Promise.all(
        prompts.map((p) => {
          const s = stats.find((row) => row.prompt_id === p.id)
          return toSubmission(
            p,
            user,
            images.filter((i) => i.prompt_id === p.id),
            { likes: s?.likes ?? 0, copies: s?.copies ?? 0, views: s?.views ?? 0 },
            storage,
          )
        }),
      )
      return { items }
    },
  }
}

export type PromptService = ReturnType<typeof createPromptService>
