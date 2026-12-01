/**
 * A creator's own prompts: submit, edit while waiting or rejected, withdraw or delete, and "my submissions".
 */

import type { MySubmissionsResponse, PromptInput, Submission } from '../contract/schemas'
import { extractVariables, normalizeForDuplicateCheck, slugify } from '../contract/text'
import { fail, isUniqueViolation } from '../core/errors'
import { sha256Hex } from '../core/hash'
import { newPromptId } from '../core/ids'
import { RATE_LIMITS } from '../core/limits'
import { endOfUtcDay, utcDay } from '../core/time'
import { imagesOf } from '../db/sql/images'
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
import { insertOutbox, statsOfPrompts } from '../db/sql/publishing'
import { bumpCounter } from '../db/sql/rate'
import type { Queryable } from '../db/types'
import { requireActiveCreator, requireProfile } from './accounts'
import { deleteFiles, filesOf, withImages } from './images'
import type { Deps, Identity } from './types'
import { NO_STATS, toSubmission } from './views'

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

/**
 * Refuses more than a creator may have waiting for review, prompts and skills together. `exceptId`: not counting the one
 * that is being sent back to it.
 */
export async function checkWaiting(q: Queryable, userId: string, exceptId?: string): Promise<void> {
  const { prompts, skills } = await countPendingByAuthor(q, userId, exceptId)
  const waiting = prompts + skills
  if (waiting < RATE_LIMITS.submissionsPerUser.pending) return
  const what = skills === 0 ? 'prompts' : prompts === 0 ? 'skills' : 'prompts and skills'
  throw fail.rateLimited(`You already have ${waiting} ${what} waiting for review. Please wait until they're reviewed.`)
}

/** Counts one more submission today, and refuses it over the limit (for prompts and skills together). */
export async function countSubmission(q: Queryable, userId: string, now: Date, what: string): Promise<void> {
  const { day } = RATE_LIMITS.submissionsPerUser
  const today = await bumpCounter(q, `sub:d:${userId}:${utcDay(now)}`, endOfUtcDay(now))
  if (today > day) throw fail.rateLimited(`You can share up to ${day} ${what} a day. Try again tomorrow.`)
}

export function createPromptService(deps: Deps) {
  const { db, storage, clock } = deps

  async function duplicateError(hash: string) {
    const existing = await findLiveByHash(db, hash)
    const message = existing ? `${DUPLICATE.slice(0, -1)}: “${existing.title}”.` : DUPLICATE
    return fail.conflict(message, { body: message })
  }

  async function view(promptId: string, author: { handle: string; display_name: string }): Promise<Submission> {
    const prompt = await getPrompt(db, promptId)
    if (!prompt) throw fail.notFound()
    const images = await imagesOf(db, 'prompt', [promptId])
    const stats = await statsOfPrompts(db, [promptId])
    return toSubmission(prompt, author, images, stats.get(promptId) ?? NO_STATS, storage)
  }

  return {
    async submit(identity: Identity, input: PromptInput): Promise<Submission> {
      const now = clock()
      const user = await requireActiveCreator(db, identity)
      const { images } = input
      if (images.some((i) => i.imageId)) throw fail.validation({ images: 'Add new images as uploads.' })
      await checkWaiting(db, user.id)
      const content = toContent(input)
      const id = newPromptId()
      try {
        await withImages(deps, { kind: 'prompt', itemId: id, ownerId: user.id, images }, async (q, attach) => {
          await countSubmission(q, user.id, now, 'prompts')
          await insertPrompt(q, { ...content, id, authorId: user.id, status: 'pending', now })
          await attach()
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
      if (existing.status === 'rejected') await checkWaiting(db, user.id, id)
      const { images } = input
      const content = toContent(input)
      try {
        await withImages(deps, { kind: 'prompt', itemId: id, ownerId: user.id, images }, async (q, attach) => {
          if (!(await updatePromptContent(q, id, content, now)))
            throw fail.conflict('Published prompts can’t be edited.')
          await attach()
        })
      } catch (error) {
        if (isUniqueViolation(error)) throw await duplicateError(content.contentHash)
        throw error
      }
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

      const images = await imagesOf(db, 'prompt', [id])
      await deletePrompt(db, id)
      await deleteFiles(deps, filesOf(images))
      return { ok: true }
    },

    async listMine(identity: Identity): Promise<MySubmissionsResponse> {
      const user = await requireProfile(db, identity)
      const prompts = await listPromptsByAuthor(db, user.id)
      const ids = prompts.map((p) => p.id)
      const images = await imagesOf(db, 'prompt', ids)
      const stats = await statsOfPrompts(db, ids)
      const items = await Promise.all(
        prompts.map((p) =>
          toSubmission(
            p,
            user,
            images.filter((i) => i.item_id === p.id),
            stats.get(p.id) ?? NO_STATS,
            storage,
          ),
        ),
      )
      return { items }
    },
  }
}

export type PromptService = ReturnType<typeof createPromptService>
