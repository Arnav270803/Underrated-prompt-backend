/**
 * Example images of prompts and skills: where their files live, and which files are accepted. No I/O.
 *
 *   private bucket   uploads/<user ID>/<upload ID>/full.webp      what the browser sends (and thumb.webp beside it)
 *                    uploads/items/<item ID>/<image ID>.webp      the checked file (and <image ID>-t.webp)
 *   public bucket    img/<item ID>/<image ID>.webp                its copy on the site, made by the publisher
 *
 * The upload form only ever writes to the first place. The checked file is written by the server under a new name that
 * no form can reach, so a form that is still valid can't swap an image after it was checked, or approved.
 */
import { IMAGE_LIMITS } from '../contract/limits'
import { cleanImage } from './clean'
import { IMAGE_FORMATS, type ImageFormat, readImageInfo } from './image'

export type ImageSize = 'full' | 'thumb'

/** Where a checked file is kept. */
export const itemImageKey = (itemId: string, imageId: string, size: ImageSize, format: ImageFormat) =>
  `uploads/items/${itemId}/${imageId}${size === 'thumb' ? '-t' : ''}.${IMAGE_FORMATS[format].extension}`

/** A file as it may be stored. */
export interface CheckedFile {
  bytes: Uint8Array
  width: number
  height: number
}

export type ImageProblem = 'type' | 'size' | 'shape'

/**
 * Whether these bytes are an image of the kind that was announced (what they are, not what they're called): a still WebP
 * or JPEG, whole, no larger than allowed. What isn't part of the picture is left out.
 */
export function checkImageFile(bytes: Uint8Array, expected: ImageFormat, size: ImageSize): CheckedFile | ImageProblem {
  const limits = IMAGE_LIMITS[size]
  if (bytes.length > limits.maxBytes) return 'size'
  const info = readImageInfo(bytes)
  if (!info || info.animated || info.format !== expected) return 'type'
  if (Math.max(info.width, info.height) > limits.maxSide) return 'size'
  const clean = cleanImage(bytes, expected)
  return clean ? { bytes: clean, width: info.width, height: info.height } : 'type'
}

/** The card-size file must be the same picture, smaller: the same shape within 5%. */
export function sameShape(full: CheckedFile, thumb: CheckedFile): boolean {
  const ratio = full.width / full.height
  return Math.abs(thumb.width / thumb.height - ratio) / ratio <= 0.05
}
