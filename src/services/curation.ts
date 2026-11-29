/**
 * Admin: which prompts and skills are an Admin choice, who they are credited to, and taking a skill down. (Prompts are
 * taken down in moderation.ts.) Every action is written to admin_log, and the publisher does the rest on its next run.
 */
import type { CurationInput, CurationResponse } from '../contract/schemas'
import { fail } from '../core/errors'
import { loadCards } from '../db/sql/cards'
import { curatedIds, setCuration } from '../db/sql/curation'
import { logAdminAction } from '../db/sql/moderation'
import { insertOutbox } from '../db/sql/publishing'
import { getSkill, loadSkills, removePublishedSkill } from '../db/sql/skills'
import { requireAdmin } from './accounts'
import type { Deps, Identity } from './types'
import { toCurationItem } from './views'

/** Of each kind. */
const SHOWN = 300

export function createCurationService({ db, storage, clock }: Deps) {
  return {
    async list(identity: Identity, search = ''): Promise<CurationResponse> {
      requireAdmin(identity)
      // Every published one, including those the publisher hasn't put out yet.
      const options = { live: false }
      const prompts = await loadCards(db, await curatedIds(db, 'prompts', search, SHOWN), options)
      const skills = await loadSkills(db, await curatedIds(db, 'skills', search, SHOWN), options)
      const items = [
        ...prompts.map((row) => toCurationItem('prompt', row, storage)),
        ...skills.map((row) => toCurationItem('skill', row, storage)),
      ]
      // (Stable: prompts first on ties.)
      return {
        items: items.sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : a.publishedAt > b.publishedAt ? -1 : 0)),
      }
    },

    async update(
      identity: Identity,
      kind: 'prompt' | 'skill',
      id: string,
      input: CurationInput,
    ): Promise<{ ok: true }> {
      requireAdmin(identity)
      const now = clock()
      await db.tx(async (q) => {
        const table = kind === 'prompt' ? 'prompts' : 'skills'
        if (!(await setCuration(q, table, id, input, now))) throw fail.notFound(`That ${kind} isn’t published.`)
        await insertOutbox(q, kind === 'prompt' ? 'publish' : 'skill', id)
        await logAdminAction(q, {
          actorSub: identity.sub,
          action: 'curate',
          targetType: kind,
          targetId: id,
          detail: {
            ...(input.adminChoice !== undefined && { adminChoice: input.adminChoice }),
            ...(input.credit !== undefined && { credit: input.credit?.authors.map((author) => author.name) ?? null }),
          },
          now,
        })
      })
      return { ok: true }
    },

    async removeSkill(identity: Identity, id: string, reason: string): Promise<{ ok: true }> {
      requireAdmin(identity)
      const now = clock()
      await db.tx(async (q) => {
        if (!(await removePublishedSkill(q, id, 'admin', reason, now))) {
          throw (await getSkill(q, id))
            ? fail.conflict('Only published skills can be removed.')
            : fail.notFound('That skill was not found.')
        }
        await insertOutbox(q, 'unskill', id)
        await logAdminAction(q, {
          actorSub: identity.sub,
          action: 'remove',
          targetType: 'skill',
          targetId: id,
          detail: { reason },
          now,
        })
      })
      return { ok: true }
    },
  }
}

export type CurationService = ReturnType<typeof createCurationService>
