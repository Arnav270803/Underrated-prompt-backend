import { RESERVED_HANDLES } from '../contract/catalog'
import {
  type HandleResponse,
  handleSchema,
  type MeResponse,
  type Profile,
  type ProfileInput,
} from '../contract/schemas'
import { fail, isUniqueViolation } from '../core/errors'
import { RATE_LIMITS } from '../core/limits'
import { addMs, DAY } from '../core/time'
import { insertOutbox } from '../db/sql/publishing'
import { countPublishedByAuthor, findUserByHandle, findUserBySub, insertUser, updateUserProfile } from '../db/sql/users'
import { requireProfile } from './accounts'
import type { Deps, Identity } from './types'
import { toOwnProfile } from './views'

const TAKEN = 'That handle is taken. Try another one.'
const RESERVED = 'That handle is reserved. Try another one.'

export function createProfileService({ db, storage, clock }: Deps) {
  return {
    async me(identity: Identity): Promise<MeResponse> {
      const user = await findUserBySub(db, identity.sub)
      const profile = user ? await toOwnProfile(user, storage) : null
      return { profile, isAdmin: identity.isAdmin, banned: Boolean(user?.banned_at) }
    },

    async checkHandle(identity: Identity, raw: string): Promise<HandleResponse> {
      const parsed = handleSchema.safeParse(raw)
      if (!parsed.success) return { handle: raw.trim().toLowerCase(), available: false }
      const handle = parsed.data
      if (RESERVED_HANDLES.has(handle)) return { handle, available: false }
      const owner = await findUserByHandle(db, handle)
      return { handle, available: !owner || owner.cognito_sub === identity.sub }
    },

    async create(identity: Identity, input: ProfileInput): Promise<Profile> {
      if (RESERVED_HANDLES.has(input.handle)) throw fail.validation({ handle: RESERVED })
      if (await findUserBySub(db, identity.sub)) throw fail.conflict('You already have a profile.')
      try {
        const user = await insertUser(db, {
          sub: identity.sub,
          email: identity.email,
          handle: input.handle,
          displayName: input.displayName,
          bio: input.bio,
          links: input.links,
          now: clock(),
        })
        return await toOwnProfile(user, storage)
      } catch (error) {
        if (!isUniqueViolation(error)) throw error
        if (await findUserBySub(db, identity.sub)) throw fail.conflict('You already have a profile.')
        throw fail.conflict(TAKEN, { handle: TAKEN })
      }
    },

    /**
     * Edits the profile. A new handle is allowed once every 14 days. If the public name changes and the
     * creator has published prompts, the publisher rewrites their pages.
     */
    async update(identity: Identity, input: ProfileInput): Promise<Profile> {
      const now = clock()
      try {
        return await db.tx(async (q) => {
          const user = await requireProfile(q, identity)
          const handleChanged = input.handle !== user.handle
          if (handleChanged) {
            if (RESERVED_HANDLES.has(input.handle)) throw fail.validation({ handle: RESERVED })
            const nextAllowed = user.handle_changed_at
              ? addMs(user.handle_changed_at, RATE_LIMITS.handleChangeDays * DAY)
              : null
            if (nextAllowed && nextAllowed > now) {
              throw fail.validation({
                handle: `You can change your handle again on ${nextAllowed.toISOString().slice(0, 10)}.`,
              })
            }
          }
          const updated = await updateUserProfile(q, user.id, {
            handle: input.handle,
            displayName: input.displayName,
            bio: input.bio,
            links: input.links,
            handleChangedAt: handleChanged ? now : user.handle_changed_at,
            now,
          })
          // Cards show the handle and name, so those changes rewrite every page with this creator's cards;
          // a new bio or links only rewrites their profile page.
          const cards = handleChanged || input.displayName !== user.display_name
          const changed = cards || input.bio !== user.bio || input.links.join('\n') !== user.links.join('\n')
          if (changed && (await countPublishedByAuthor(q, user.id)) > 0) {
            await insertOutbox(q, 'author', user.id, { oldHandle: user.handle, cards })
          }
          return toOwnProfile(updated, storage)
        })
      } catch (error) {
        if (isUniqueViolation(error)) throw fail.conflict(TAKEN, { handle: TAKEN })
        throw error
      }
    },
  }
}

export type ProfileService = ReturnType<typeof createProfileService>
