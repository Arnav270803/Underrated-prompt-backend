/**
 * Admin actions: the review queue (with the originality check), approve, reject, remove, reports, creators' pictures,
 * bans.
 * Every action is written to admin_log.
 */
import type { AvatarsResponse, QueueAuthor, QueueResponse, ReportsResponse } from '../contract/schemas'
import { fail } from '../core/errors'
import { RANKING } from '../core/limits'
import { toIso } from '../core/time'
import { loadCards } from '../db/sql/cards'
import { imagesOf } from '../db/sql/images'
import { logAdminAction, openReports, resolveReport, resolveReportsForPrompt } from '../db/sql/moderation'
import {
  approvePrompt,
  getPrompt,
  pendingQueue,
  rejectPrompt,
  removePublishedPrompt,
  similarPublished,
} from '../db/sql/prompts'
import { ensureStatsRow, insertOutbox } from '../db/sql/publishing'
import { approveSkill, ensureSkillStatsRow, pendingSkills, rejectSkill } from '../db/sql/skills'
import { countPublishedByAuthor, findUserByHandle, setUserBan, usersWithAvatar } from '../db/sql/users'
import { requireAdmin } from './accounts'
import { changeAvatar, discardAvatar } from './avatars'
import type { Deps, Identity } from './types'
import { NO_SKILL_STATS, NO_STATS, toCard, toOwnProfile, toSkillSubmission, toSubmission } from './views'

const QUEUE_SIZE = 50
const AVATARS_SHOWN = 100

export function createModerationService({ db, storage, clock, log }: Deps) {
  /** Who shared something that is waiting. */
  async function authorOf(userId: string): Promise<QueueAuthor> {
    const { rows } = await db.query<{ handle: string; display_name: string; banned: boolean }>(
      `SELECT handle, display_name, (banned_at IS NOT NULL) AS banned FROM users WHERE id = $1`,
      [userId],
    )
    const { handle, display_name, banned } = rows[0] ?? { handle: 'unknown', display_name: 'Unknown', banned: false }
    return { handle, displayName: display_name, banned, approvedCount: await countPublishedByAuthor(db, userId) }
  }

  return {
    async queue(identity: Identity): Promise<QueueResponse> {
      requireAdmin(identity)
      const pending = await pendingQueue(db, QUEUE_SIZE)
      const items = await Promise.all(
        pending.map(async (prompt) => {
          const author = await authorOf(prompt.author_id)
          const similar = await db.tx((q) =>
            similarPublished(q, prompt.body, {
              threshold: RANKING.similarityThreshold,
              limit: 3,
              excludeId: prompt.id,
            }),
          )
          // Every published prompt counts here, including ones the publisher hasn't put out yet.
          const cards = await loadCards(
            db,
            similar.map((s) => s.id),
            { live: false },
          )
          const submission = await toSubmission(
            prompt,
            { handle: author.handle, display_name: author.displayName },
            await imagesOf(db, 'prompt', [prompt.id]),
            NO_STATS,
            storage,
          )
          return {
            submission,
            author,
            similar: similar.flatMap((s) => {
              const card = cards.find((c) => c.id === s.id)
              return card ? [{ prompt: toCard(card, storage), similarity: Math.min(1, s.similarity) }] : []
            }),
          }
        }),
      )
      const skills = await Promise.all(
        (await pendingSkills(db, QUEUE_SIZE)).map(async (skill) => {
          const author = await authorOf(skill.author_id)
          const submission = await toSkillSubmission(
            skill,
            { handle: author.handle, display_name: author.displayName },
            await imagesOf(db, 'skill', [skill.id]),
            NO_SKILL_STATS,
            storage,
          )
          return { submission, author }
        }),
      )
      return { items, skills }
    },

    /** Two admins (or two tabs) approving at once publish it only once. */
    async approve(identity: Identity, id: string): Promise<{ ok: true }> {
      requireAdmin(identity)
      const now = clock()
      await db.tx(async (q) => {
        const approved = await approvePrompt(q, id, now)
        if (!approved) throw fail.conflict('That prompt is no longer waiting for review.')
        await ensureStatsRow(q, id, now)
        await insertOutbox(q, 'publish', id)
        await logAdminAction(q, { actorSub: identity.sub, action: 'approve', targetType: 'prompt', targetId: id, now })
      })
      return { ok: true }
    },

    /** The reason is optional; without one the creator just sees "Not approved". It never goes public. */
    async reject(identity: Identity, id: string, reason = ''): Promise<{ ok: true }> {
      requireAdmin(identity)
      const now = clock()
      const note = reason.trim() || null
      await db.tx(async (q) => {
        if (!(await rejectPrompt(q, id, note, now))) throw fail.conflict('That prompt is no longer waiting for review.')
        await logAdminAction(q, {
          actorSub: identity.sub,
          action: 'reject',
          targetType: 'prompt',
          targetId: id,
          detail: note ? { reason: note } : {},
          now,
        })
      })
      return { ok: true }
    },

    /** The same for a skill... */
    async approveSkill(identity: Identity, id: string): Promise<{ ok: true }> {
      requireAdmin(identity)
      const now = clock()
      await db.tx(async (q) => {
        if (!(await approveSkill(q, id, now))) throw fail.conflict('That skill is no longer waiting for review.')
        await ensureSkillStatsRow(q, id, now)
        await insertOutbox(q, 'skill', id)
        await logAdminAction(q, { actorSub: identity.sub, action: 'approve', targetType: 'skill', targetId: id, now })
      })
      return { ok: true }
    },

    /** ...and, with an optional reason. */
    async rejectSkill(identity: Identity, id: string, reason = ''): Promise<{ ok: true }> {
      requireAdmin(identity)
      const now = clock()
      const note = reason.trim() || null
      await db.tx(async (q) => {
        if (!(await rejectSkill(q, id, note, now))) throw fail.conflict('That skill is no longer waiting for review.')
        await logAdminAction(q, {
          actorSub: identity.sub,
          action: 'reject',
          targetType: 'skill',
          targetId: id,
          detail: note ? { reason: note } : {},
          now,
        })
      })
      return { ok: true }
    },

    async remove(identity: Identity, id: string, reason: string): Promise<{ ok: true }> {
      requireAdmin(identity)
      const now = clock()
      await db.tx(async (q) => {
        const removed = await removePublishedPrompt(q, id, 'admin', reason, now)
        if (!removed) {
          const exists = await getPrompt(q, id)
          throw exists ? fail.conflict('Only published prompts can be removed.') : fail.notFound()
        }
        await insertOutbox(q, 'unpublish', id)
        await resolveReportsForPrompt(q, id, now)
        await logAdminAction(q, {
          actorSub: identity.sub,
          action: 'remove',
          targetType: 'prompt',
          targetId: id,
          detail: { reason },
          now,
        })
      })
      return { ok: true }
    },

    async reports(identity: Identity): Promise<ReportsResponse> {
      requireAdmin(identity)
      const rows = await openReports(db, 100)
      return {
        items: rows.map((r) => ({
          id: r.id,
          reason: r.reason,
          note: r.note,
          createdAt: toIso(r.created_at),
          openReportsOnPrompt: r.open_on_prompt,
          prompt: {
            id: r.prompt_id,
            slug: r.slug,
            title: r.title,
            status: r.status,
            author: { handle: r.handle, displayName: r.display_name, banned: r.banned },
          },
        })),
      }
    },

    async resolveReport(identity: Identity, id: string, action: 'dismiss' | 'actioned'): Promise<{ ok: true }> {
      requireAdmin(identity)
      const now = clock()
      await db.tx(async (q) => {
        if (!(await resolveReport(q, id, action === 'dismiss' ? 'dismissed' : 'actioned', now))) {
          throw fail.notFound('That report is already handled.')
        }
        await logAdminAction(q, {
          actorSub: identity.sub,
          action: `report-${action}`,
          targetType: 'report',
          targetId: id,
          now,
        })
      })
      return { ok: true }
    },

    /** Creators' pictures, newest first: they go up without a review, so this is where the admin sees them. */
    async avatars(identity: Identity): Promise<AvatarsResponse> {
      requireAdmin(identity)
      const users = await usersWithAvatar(db, AVATARS_SHOWN)
      return {
        items: await Promise.all(
          users.map(async (user) => ({
            handle: user.handle,
            displayName: user.display_name,
            // As the creator sees it: the picture they chose, on the site yet or not.
            avatarUrl: (await toOwnProfile(user, storage)).avatarUrl!,
            changedAt: toIso(user.avatar_at!),
            banned: Boolean(user.banned_at),
          })),
        ),
      }
    },

    /** Takes a creator's picture down; their pass goes back to the generated mark. They can choose another one. */
    async removeAvatar(identity: Identity, handle: string): Promise<{ ok: true }> {
      requireAdmin(identity)
      const now = clock()
      const removed = await db.tx(async (q) => {
        const user = await findUserByHandle(q, handle)
        if (!user) throw fail.notFound('No creator with that handle.')
        if (!user.avatar) throw fail.conflict('That creator has no picture.')
        const { before } = await changeAvatar(q, user.id, null, now, { takedown: true })
        await logAdminAction(q, {
          actorSub: identity.sub,
          action: 'remove-avatar',
          targetType: 'user',
          targetId: user.handle,
          detail: { avatar: before },
          now,
        })
        return { userId: user.id, before }
      })
      await discardAvatar({ storage, log }, removed.userId, removed.before)
      return { ok: true }
    },

    async setBan(identity: Identity, handle: string, banned: boolean, reason = ''): Promise<{ ok: true }> {
      requireAdmin(identity)
      const now = clock()
      await db.tx(async (q) => {
        const user = await setUserBan(q, handle, banned ? { at: now, reason } : null)
        if (!user) throw fail.notFound('No creator with that handle.')
        await logAdminAction(q, {
          actorSub: identity.sub,
          action: banned ? 'ban' : 'unban',
          targetType: 'user',
          targetId: user.handle,
          detail: { reason },
          now,
        })
      })
      return { ok: true }
    },
  }
}

export type ModerationService = ReturnType<typeof createModerationService>
