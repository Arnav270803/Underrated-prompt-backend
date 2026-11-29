/**
 * A creator's own picture (docs/ARCHITECTURE.md §4.8). The browser crops it to a square, makes a 256 × 256 WebP (JPEG
 * where it can't make WebP) and sends it straight to the private bucket through a signed form that fixes the file's
 * name, type and biggest size. Then the server reads the file, checks it really is such a picture, and stores those
 * checked bytes under a new name, which nobody outside can write to: a form that is still valid can't swap the picture
 * afterwards. The publisher copies it to the site within a minute, without a review; the admin can take one down.
 *
 * Nothing in a request names a file: every key is built from the signed-in user's own ID. There is one picture per
 * creator, and the one before is deleted.
 */
import { AVATAR_LIMITS } from '../contract/limits'
import type { AvatarSlotResponse, Profile } from '../contract/schemas'
import { type AvatarProblem, avatarKey, avatarProblem, incomingAvatarKey, newAvatarFile } from '../core/avatar'
import { fail } from '../core/errors'
import { formatOfContentType, IMAGE_FORMATS, type ImageFormat } from '../core/image'
import { RATE_LIMITS, UPLOADS } from '../core/limits'
import { addMs, endOfUtcDay, HOUR, MINUTE, utcDay, utcHour } from '../core/time'
import { insertOutbox } from '../db/sql/publishing'
import { bumpCounter } from '../db/sql/rate'
import { countPublishedByAuthor, setUserAvatar, type UserRow } from '../db/sql/users'
import type { Queryable } from '../db/types'
import type { Logger } from '../log'
import type { Storage } from '../storage/types'
import { requireActiveCreator, requireProfile } from './accounts'
import type { Deps, Identity } from './types'
import { toOwnProfile } from './views'

const MISSING = 'Your picture didn’t arrive. Please try again.'
const PROBLEMS: Record<AvatarProblem, string> = {
  type: 'That isn’t a picture we can use. Try a JPG or PNG.',
  size: 'That picture is too large. Please try again.',
  shape: `Pictures must be exactly ${AVATAR_LIMITS.side} × ${AVATAR_LIMITS.side}. Please try again.`,
}

function formatOf(contentType: string): ImageFormat {
  const format = formatOfContentType(contentType)
  if (!format) throw fail.validation({ contentType: 'Pictures must be WebP or JPEG.' })
  return format
}

/**
 * Sets or clears a creator's picture, and has the publisher update what shows it (their page, and every card of theirs,
 * like a new display name). `takedown`: by the admin, so the CDN is to forget it at once. Returns the name of the picture
 * that isn't used any more.
 */
export async function changeAvatar(
  q: Queryable,
  userId: string,
  avatar: string | null,
  now: Date,
  options: { takedown?: boolean } = {},
): Promise<{ user: UserRow; before: string | null }> {
  const changed = await setUserAvatar(q, userId, avatar, now)
  if (avatar !== changed.before && (await countPublishedByAuthor(q, userId)) > 0) {
    await insertOutbox(q, 'author', userId, { oldHandle: changed.user.handle, cards: true, ...options })
  }
  return changed
}

/** Deletes a picture that isn't used any more from the private bucket. (Its public copy is the publisher's to delete.) */
export async function discardAvatar(
  { storage, log }: { storage: Storage; log: Logger },
  userId: string,
  file: string | null,
): Promise<void> {
  if (!file) return
  const key = avatarKey(userId, file)
  await storage.deletePrivate(key).catch((error) => log.warn('Could not delete an old picture', { key, error }))
}

export function createAvatarService(deps: Deps) {
  const { db, storage, clock, log } = deps

  /** `what`: forms handed out and pictures put to use are limited separately. */
  async function limit(what: 'form' | 'set', userId: string, now: Date) {
    const { hour, day } = RATE_LIMITS.avatarsPerUser
    await db.tx(async (q) => {
      const perHour = await bumpCounter(q, `av:${what}:h:${userId}:${utcHour(now)}`, addMs(now, 2 * HOUR))
      const perDay = await bumpCounter(q, `av:${what}:d:${userId}:${utcDay(now)}`, endOfUtcDay(now))
      if (perHour > hour || perDay > day) {
        throw fail.rateLimited('You’ve changed your picture a lot for now. Try again a bit later.')
      }
    })
  }

  return {
    /** A signed form for sending one picture to this creator's own place in the private bucket. */
    async createSlot(identity: Identity, contentType: string): Promise<AvatarSlotResponse> {
      const now = clock()
      const format = formatOf(contentType)
      const user = await requireActiveCreator(db, identity)
      await limit('form', user.id, now)
      const upload = await storage.presignUpload(incomingAvatarKey(user.id, format), {
        contentType: IMAGE_FORMATS[format].contentType,
        maxBytes: AVATAR_LIMITS.maxBytes,
        expiresSeconds: UPLOADS.slotMinutes * 60,
      })
      return {
        contentType: IMAGE_FORMATS[format].contentType as AvatarSlotResponse['contentType'],
        expiresAt: addMs(now, UPLOADS.slotMinutes * MINUTE).toISOString(),
        upload: { ...upload, maxBytes: AVATAR_LIMITS.maxBytes, maxSide: AVATAR_LIMITS.side },
      }
    },

    /** Checks the picture this creator just sent, and makes it theirs. */
    async set(identity: Identity, contentType: string): Promise<Profile> {
      const now = clock()
      const format = formatOf(contentType)
      const user = await requireActiveCreator(db, identity)
      await limit('set', user.id, now)

      const incoming = incomingAvatarKey(user.id, format)
      // One byte more than allowed is enough to see that it's too much.
      const sent = await storage.readPrivate(incoming, { start: 0, end: AVATAR_LIMITS.maxBytes })
      if (!sent) throw fail.validation({ avatar: MISSING })
      const problem = sent.size > AVATAR_LIMITS.maxBytes ? 'size' : avatarProblem(sent.bytes, format)
      if (problem) {
        await storage.deletePrivate(incoming)
        throw fail.validation({ avatar: PROBLEMS[problem] })
      }

      const file = newAvatarFile(format)
      await storage.putPrivate(avatarKey(user.id, file), sent.bytes, IMAGE_FORMATS[format].contentType)
      let changed: Awaited<ReturnType<typeof changeAvatar>>
      try {
        changed = await db.tx((q) => changeAvatar(q, user.id, file, now))
      } catch (error) {
        await discardAvatar(deps, user.id, file)
        throw error
      }
      await discardAvatar(deps, user.id, changed.before)
      await storage
        .deletePrivate(incoming)
        .catch((error) => log.warn('Could not delete an uploaded picture', { key: incoming, error }))
      return toOwnProfile(changed.user, storage)
    },

    /** Back to the generated mark. (Banned creators may: it only takes something down.) */
    async remove(identity: Identity): Promise<Profile> {
      const user = await requireProfile(db, identity)
      if (!user.avatar) return toOwnProfile(user, storage)
      const changed = await db.tx((q) => changeAvatar(q, user.id, null, clock()))
      await discardAvatar(deps, user.id, changed.before)
      return toOwnProfile(changed.user, storage)
    },
  }
}

export type AvatarService = ReturnType<typeof createAvatarService>
