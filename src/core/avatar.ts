/**
 * Creators' pictures: where their files live, and which files are accepted. No I/O.
 *
 *   private bucket   uploads/<user ID>/avatar/incoming.webp     what the browser sends (overwritten by the next try)
 *                    uploads/<user ID>/avatar/<name>.webp       the picture in use, once checked
 *   public bucket    img/avatars/<folder>/<name>.webp           its copy on the site, made by the publisher
 *
 * Every private key is built from the signed-in user's own ID, so nobody can name anyone else's file. There is one
 * picture per creator: a new one gets a new name (files are cached for a year), and the one before is deleted.
 */
import { AVATAR_LIMITS } from '../contract/limits'
import { sha256Hex } from './hash'
import { randomId } from './ids'
import { IMAGE_FORMATS, type ImageFormat, readImageInfo } from './image'

const prefix = (userId: string) => `uploads/${userId}/avatar`

/** Where the browser puts a new picture. One place per creator and format: an abandoned upload is simply replaced. */
export const incomingAvatarKey = (userId: string, format: ImageFormat) =>
  `${prefix(userId)}/incoming.${IMAGE_FORMATS[format].extension}`

/** Where a checked picture is kept. */
export const avatarKey = (userId: string, file: string) => `${prefix(userId)}/${file}`

/** A name for a new picture: "k7Qp2xRm4T.webp". */
export const newAvatarFile = (format: ImageFormat) => `${randomId(10)}.${IMAGE_FORMATS[format].extension}`

export const avatarFormat = (file: string): ImageFormat => (file.endsWith('.jpg') ? 'jpeg' : 'webp')

/**
 * A creator's folder on the public side. It never changes, and it's a one-way hash, so public files give away nothing
 * about the internal user ID.
 */
export const avatarFolder = (userId: string) => sha256Hex(`avatar:${userId}`).slice(0, 16)

export type AvatarProblem = 'type' | 'size' | 'shape'

/**
 * Whether these bytes are a picture of the kind that was announced: a still WebP or JPEG, whole (nothing cut off or
 * added at the end), within the size limit, exactly 256 × 256. Null: it's fine.
 */
export function avatarProblem(bytes: Uint8Array, expected: ImageFormat): AvatarProblem | null {
  if (bytes.length > AVATAR_LIMITS.maxBytes) return 'size'
  const info = readImageInfo(bytes)
  if (!info || info.animated || info.format !== expected || !isWhole(bytes, info.format)) return 'type'
  if (info.width !== AVATAR_LIMITS.side || info.height !== AVATAR_LIMITS.side) return 'shape'
  return null
}

/** WebP: its header says how long the file is. JPEG: ends with the end-of-image marker. */
function isWhole(bytes: Uint8Array, format: ImageFormat): boolean {
  if (format === 'jpeg') return bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true) + 8 === bytes.length
}
