/**
 * Image uploads. The browser makes two WebP files (card size and full size) and sends them straight to
 * the private bucket through a slot that fixes the file name, type and maximum size. When a prompt is
 * submitted, the server checks both files really are WebP images of an allowed size before using them.
 */
import { IMAGE_LIMITS } from '../contract/limits'
import type { UploadSlotResponse } from '../contract/schemas'
import { fail } from '../core/errors'
import { newUploadId } from '../core/ids'
import { RATE_LIMITS, UPLOADS } from '../core/limits'
import { addMs, endOfUtcDay, HOUR, MINUTE, utcDay, utcHour } from '../core/time'
import { readWebpInfo, WEBP_HEADER_BYTES } from '../core/webp'
import { bumpCounter } from '../db/sql/rate'
import { getUploads, insertUpload, type UploadRow } from '../db/sql/uploads'
import type { Storage } from '../storage/types'
import { requireActiveCreator } from './accounts'
import type { Deps, Identity } from './types'

export interface VerifiedUpload {
  upload: UploadRow
  width: number
  height: number
  thumbWidth: number
  thumbHeight: number
  fullBytes: number
  thumbBytes: number
}

const IMAGE_PROBLEM = 'One of the images didn’t upload properly. Remove it and add it again.'

async function inspect(storage: Storage, key: string, limits: { maxSide: number; maxBytes: number }) {
  const head = await storage.readPrivate(key, { start: 0, end: WEBP_HEADER_BYTES - 1 })
  if (!head) return null
  const info = readWebpInfo(head.bytes)
  if (!info || info.animated) return null
  if (Math.max(info.width, info.height) > limits.maxSide || head.size > limits.maxBytes) return null
  return { width: info.width, height: info.height, bytes: head.size }
}

/** Checks the uploads belong to this creator, are recent, unused, and contain valid images. */
export async function verifyUploads(
  deps: Pick<Deps, 'db' | 'storage' | 'clock'>,
  userId: string,
  uploadIds: string[],
): Promise<Map<string, VerifiedUpload>> {
  const verified = new Map<string, VerifiedUpload>()
  if (!uploadIds.length) return verified
  if (new Set(uploadIds).size !== uploadIds.length) throw fail.validation({ images: 'The same image was added twice.' })

  const rows = await getUploads(deps.db, uploadIds)
  const oldest = addMs(deps.clock(), -UPLOADS.unattachedHours * HOUR)
  for (const id of uploadIds) {
    const upload = rows.find((r) => r.id === id)
    if (!upload || upload.user_id !== userId || upload.status !== 'issued' || upload.created_at < oldest) {
      throw fail.validation({ images: IMAGE_PROBLEM })
    }
    const [full, thumb] = await Promise.all([
      inspect(deps.storage, upload.full_key, IMAGE_LIMITS.full),
      inspect(deps.storage, upload.thumb_key, IMAGE_LIMITS.thumb),
    ])
    if (!full || !thumb) throw fail.validation({ images: IMAGE_PROBLEM })
    // The thumbnail must be the same picture, smaller: same shape within 5%.
    const ratio = full.width / full.height
    if (Math.abs(thumb.width / thumb.height - ratio) / ratio > 0.05) throw fail.validation({ images: IMAGE_PROBLEM })
    verified.set(id, {
      upload,
      width: full.width,
      height: full.height,
      thumbWidth: thumb.width,
      thumbHeight: thumb.height,
      fullBytes: full.bytes,
      thumbBytes: thumb.bytes,
    })
  }
  return verified
}

export function createUploadService({ db, storage, clock }: Deps) {
  return {
    async createSlot(identity: Identity): Promise<UploadSlotResponse> {
      const now = clock()
      const user = await requireActiveCreator(db, identity)
      await db.tx(async (q) => {
        const perHour = await bumpCounter(q, `up:h:${user.id}:${utcHour(now)}`, addMs(now, 2 * HOUR))
        const perDay = await bumpCounter(q, `up:d:${user.id}:${utcDay(now)}`, endOfUtcDay(now))
        if (perHour > RATE_LIMITS.uploadsPerUser.hour || perDay > RATE_LIMITS.uploadsPerUser.day) {
          throw fail.rateLimited('That’s a lot of images for now. Try again a bit later.')
        }
      })

      const id = newUploadId()
      const base = `uploads/${user.id}/${id}`
      const fullKey = `${base}/full.webp`
      const thumbKey = `${base}/thumb.webp`
      const expiresAt = addMs(now, UPLOADS.slotMinutes * MINUTE)
      await insertUpload(db, { id, userId: user.id, fullKey, thumbKey, now, expiresAt })

      const expiresSeconds = UPLOADS.slotMinutes * 60
      const contentType = IMAGE_LIMITS.contentType
      const [full, thumb] = await Promise.all([
        storage.presignUpload(fullKey, { contentType, maxBytes: IMAGE_LIMITS.full.maxBytes, expiresSeconds }),
        storage.presignUpload(thumbKey, { contentType, maxBytes: IMAGE_LIMITS.thumb.maxBytes, expiresSeconds }),
      ])
      return {
        uploadId: id,
        expiresAt: expiresAt.toISOString(),
        contentType,
        full: { ...full, maxBytes: IMAGE_LIMITS.full.maxBytes, maxSide: IMAGE_LIMITS.full.maxSide },
        thumb: { ...thumb, maxBytes: IMAGE_LIMITS.thumb.maxBytes, maxSide: IMAGE_LIMITS.thumb.maxSide },
      }
    },
  }
}

export type UploadService = ReturnType<typeof createUploadService>
