/**
 * Image uploads. The browser makes two files (card size and full size), WebP where it can and JPEG where it
 * can't (Safari), and sends them straight to the private bucket through a slot that fixes the file name,
 * type and maximum size. When they are put to use (images.ts), the server reads both files and checks they really are
 * images of that type and an allowed size: what they're called, or what was announced, doesn't count.
 */
import { IMAGE_LIMITS } from '../contract/limits'
import type { UploadSlotResponse } from '../contract/schemas'
import { fail } from '../core/errors'
import { newUploadId } from '../core/ids'
import { formatOfContentType, IMAGE_FORMATS, type ImageFormat } from '../core/image'
import { type CheckedFile, checkImageFile, type ImageProblem, type ImageSize, sameShape } from '../core/item-images'
import { RATE_LIMITS, UPLOADS } from '../core/limits'
import { addMs, endOfUtcDay, HOUR, MINUTE, utcDay, utcHour } from '../core/time'
import { bumpCounter } from '../db/sql/rate'
import { getUploads, insertUpload, type UploadRow } from '../db/sql/uploads'
import type { Storage } from '../storage/types'
import { requireActiveCreator, requireAdmin } from './accounts'
import { ensureOfficialAccount } from './official'
import type { Deps, Identity } from './types'

/** An upload that may be put to use: its two files, as they may be stored. */
export interface VerifiedUpload {
  upload: UploadRow
  format: ImageFormat
  full: CheckedFile
  thumb: CheckedFile
}

const AGAIN = 'Remove it and add it again.'
const PROBLEMS: Record<ImageProblem | 'missing', string> = {
  missing: `One of the images didn’t arrive. ${AGAIN}`,
  type: 'One of the images isn’t a picture we can use. Try a JPG, PNG or WebP.',
  size: `One of the images is too large. ${AGAIN}`,
  shape: `One of the images didn’t upload properly. ${AGAIN}`,
}
const refuse = (problem: keyof typeof PROBLEMS) => fail.validation({ images: PROBLEMS[problem] })

/** The format a slot was issued for, from its file name. */
function formatOfKey(key: string): ImageFormat | null {
  if (key.endsWith('.webp')) return 'webp'
  if (key.endsWith('.jpg')) return 'jpeg'
  return null
}

async function readUpload(storage: Storage, key: string, expected: ImageFormat, size: ImageSize): Promise<CheckedFile> {
  const { maxBytes } = IMAGE_LIMITS[size]
  // One byte more than allowed is enough to see that it's too much.
  const sent = await storage.readPrivate(key, { start: 0, end: maxBytes })
  if (!sent) throw refuse('missing')
  if (sent.size > maxBytes) throw refuse('size')
  const checked = checkImageFile(sent.bytes, expected, size)
  if (typeof checked === 'string') throw refuse(checked)
  return checked
}

/** Checks the uploads are this account's, recent, unused, and contain valid images. */
export async function verifyUploads(
  deps: Pick<Deps, 'db' | 'storage' | 'clock'>,
  ownerId: string,
  uploadIds: string[],
): Promise<Map<string, VerifiedUpload>> {
  const verified = new Map<string, VerifiedUpload>()
  if (!uploadIds.length) return verified
  if (new Set(uploadIds).size !== uploadIds.length) throw fail.validation({ images: 'The same image was added twice.' })

  const rows = await getUploads(deps.db, uploadIds)
  const oldest = addMs(deps.clock(), -UPLOADS.unattachedHours * HOUR)
  for (const id of uploadIds) {
    const upload = rows.find((r) => r.id === id)
    if (!upload || upload.user_id !== ownerId || upload.status !== 'issued' || upload.created_at < oldest) {
      throw refuse('shape')
    }
    const format = formatOfKey(upload.full_key)
    if (!format) throw refuse('shape')
    const [full, thumb] = await Promise.all([
      readUpload(deps.storage, upload.full_key, format, 'full'),
      readUpload(deps.storage, upload.thumb_key, format, 'thumb'),
    ])
    if (!sameShape(full, thumb)) throw refuse('shape')
    verified.set(id, { upload, format, full, thumb })
  }
  return verified
}

/** The two files of one image, as they come from the command line. */
export interface UploadFiles {
  contentType: string
  full: Uint8Array
  thumb: Uint8Array
}

function formatOf(contentType: string): ImageFormat {
  const format = formatOfContentType(contentType)
  if (!format) throw fail.validation({ contentType: 'Images must be WebP or JPEG.' })
  return format
}

export function createUploadService({ db, storage, clock }: Deps) {
  /** A place for the two files of one image. What isn't put to use within a day is deleted again. */
  async function newPlace(ownerId: string, format: ImageFormat, now: Date) {
    const id = newUploadId()
    const { contentType, extension } = IMAGE_FORMATS[format]
    const base = `uploads/${ownerId}/${id}`
    const fullKey = `${base}/full.${extension}`
    const thumbKey = `${base}/thumb.${extension}`
    const expiresAt = addMs(now, UPLOADS.slotMinutes * MINUTE)
    await insertUpload(db, { id, userId: ownerId, fullKey, thumbKey, now, expiresAt })
    return { id, contentType, fullKey, thumbKey, expiresAt }
  }

  /** The same, and the forms that write there and nowhere else. */
  async function issue(ownerId: string, format: ImageFormat, now: Date): Promise<UploadSlotResponse> {
    const { id, contentType, fullKey, thumbKey, expiresAt } = await newPlace(ownerId, format, now)
    const expiresSeconds = UPLOADS.slotMinutes * 60
    const [full, thumb] = await Promise.all([
      storage.presignUpload(fullKey, { contentType, maxBytes: IMAGE_LIMITS.full.maxBytes, expiresSeconds }),
      storage.presignUpload(thumbKey, { contentType, maxBytes: IMAGE_LIMITS.thumb.maxBytes, expiresSeconds }),
    ])
    return {
      uploadId: id,
      expiresAt: expiresAt.toISOString(),
      contentType: contentType as UploadSlotResponse['contentType'],
      full: { ...full, maxBytes: IMAGE_LIMITS.full.maxBytes, maxSide: IMAGE_LIMITS.full.maxSide },
      thumb: { ...thumb, maxBytes: IMAGE_LIMITS.thumb.maxBytes, maxSide: IMAGE_LIMITS.thumb.maxSide },
    }
  }

  return {
    async createSlot(identity: Identity, contentType: string = IMAGE_LIMITS.contentType): Promise<UploadSlotResponse> {
      const now = clock()
      const format = formatOf(contentType)
      const user = await requireActiveCreator(db, identity)
      await db.tx(async (q) => {
        const perHour = await bumpCounter(q, `up:h:${user.id}:${utcHour(now)}`, addMs(now, 2 * HOUR))
        const perDay = await bumpCounter(q, `up:d:${user.id}:${utcDay(now)}`, endOfUtcDay(now))
        if (perHour > RATE_LIMITS.uploadsPerUser.hour || perDay > RATE_LIMITS.uploadsPerUser.day) {
          throw fail.rateLimited('That’s a lot of images for now. Try again a bit later.')
        }
      })
      return issue(user.id, format, now)
    },

    /**
     * Admin: a slot for an image of something that is published already, whoever posted it. It belongs to the site's own
     * account, so an admin needs no profile, and creators' limits don't apply.
     */
    async createAdminSlot(
      identity: Identity,
      contentType: string = IMAGE_LIMITS.contentType,
    ): Promise<UploadSlotResponse> {
      requireAdmin(identity)
      const now = clock()
      const format = formatOf(contentType)
      const account = await db.tx((q) => ensureOfficialAccount(q, now))
      return issue(account.id, format, now)
    },

    /** The command line: an upload of the site's own account, with its files. Returns its ID. */
    async putAdminUpload({ contentType, full, thumb }: UploadFiles): Promise<string> {
      const now = clock()
      const format = formatOf(contentType)
      const checked = { full: checkImageFile(full, format, 'full'), thumb: checkImageFile(thumb, format, 'thumb') }
      if (typeof checked.full === 'string') throw refuse(checked.full)
      if (typeof checked.thumb === 'string') throw refuse(checked.thumb)
      if (!sameShape(checked.full, checked.thumb)) throw refuse('shape')
      const account = await db.tx((q) => ensureOfficialAccount(q, now))
      const place = await newPlace(account.id, format, now)
      await Promise.all([
        storage.putPrivate(place.fullKey, checked.full.bytes, place.contentType),
        storage.putPrivate(place.thumbKey, checked.thumb.bytes, place.contentType),
      ])
      return place.id
    },
  }
}

export type UploadService = ReturnType<typeof createUploadService>
