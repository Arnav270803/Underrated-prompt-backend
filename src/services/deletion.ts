/**
 * Deleting a prompt or a skill for good (docs/ARCHITECTURE.md §4.12): by whoever posted it, or by an admin, whatever state
 * it is in. In one transaction its row goes with everything that hangs on it, a line stays that says the ID is used up, and
 * the publisher gets its event, with what it can't look up any more. Then its private files are deleted.
 *
 * (Taking something down, with a reason its creator sees, is the admin's other way: moderation.ts and curation.ts. That
 * keeps the row.)
 */
import type { ItemKind } from '../contract/catalog'
import { fail, isDeadlock } from '../core/errors'
import { deleteItem, lockItem, recordDeletion } from '../db/sql/deletion'
import { imagesOf } from '../db/sql/images'
import { logAdminAction } from '../db/sql/moderation'
import { insertOutbox } from '../db/sql/publishing'
import { findUserBySub } from '../db/sql/users'
import { deleteFiles, filesOf } from './images'
import type { Deps, Identity } from './types'

/** Tries in all, when the publisher happens to be adding up the item's counters at that very moment. */
const TRIES = 3

export function createDeletionService(deps: Deps) {
  const { db, clock, log } = deps

  /** Returns the private files nothing needs any more. */
  function deleteRow(identity: Identity, kind: ItemKind, id: string): Promise<string[]> {
    const now = clock()
    return db.tx(async (q) => {
      const item = await lockItem(q, kind, id)
      if (!item) throw fail.notFound(`That ${kind} was not found.`)
      const user = await findUserBySub(q, identity.sub)
      const own = user?.id === item.author_id
      if (!own && !identity.isAdmin) throw fail.forbidden(`Only whoever posted a ${kind} can delete it.`)

      const files = filesOf(await imagesOf(q, kind, [id]))
      await deleteItem(q, kind, id)
      await recordDeletion(q, { id, kind, by: own ? 'author' : 'admin', importKey: item.import_key, now })
      // Waiting, or turned down: it was never on the site.
      const onSite = item.status === 'published' || item.status === 'removed'
      if (onSite || files.length) {
        const event = { author: item.author_id, files, public: onSite }
        await insertOutbox(q, kind === 'prompt' ? 'unpublish' : 'unskill', id, event)
      }
      if (!own) {
        await logAdminAction(q, {
          actorSub: identity.sub,
          action: 'delete',
          targetType: kind,
          targetId: id,
          detail: { title: item.title, by: item.handle, status: item.status },
          now,
        })
      }
      return files
    })
  }

  return {
    async remove(identity: Identity, kind: ItemKind, id: string): Promise<{ ok: true }> {
      for (let attempt = 1; ; attempt++) {
        try {
          const files = await deleteRow(identity, kind, id)
          // (Should storage fail just now: the publisher tries again.)
          await deleteFiles(deps, files)
          return { ok: true }
        } catch (error) {
          if (attempt === TRIES || !isDeadlock(error)) throw error
          log.warn('A deletion met a publisher run; trying again', { kind, id })
        }
      }
    },
  }
}

export type DeletionService = ReturnType<typeof createDeletionService>
