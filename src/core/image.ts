/**
 * What kind of image a file is, and its size, read from its first bytes without decoding it.
 * Uploads must be WebP, or JPEG for browsers that can't make WebP (Safari can only make JPEG and PNG).
 */
import { readWebpInfo } from './webp'

export type ImageFormat = 'webp' | 'jpeg'

export interface ImageInfo {
  format: ImageFormat
  width: number
  height: number
  animated: boolean
}

/** Enough bytes to find a JPEG's frame header behind its metadata. */
export const IMAGE_HEADER_BYTES = 64 * 1024

export const IMAGE_FORMATS: Record<ImageFormat, { contentType: string; extension: string }> = {
  webp: { contentType: 'image/webp', extension: 'webp' },
  jpeg: { contentType: 'image/jpeg', extension: 'jpg' },
}

export function formatOfContentType(contentType: string): ImageFormat | null {
  if (contentType === 'image/webp') return 'webp'
  if (contentType === 'image/jpeg') return 'jpeg'
  return null
}

/** JPEG: the SOI marker, then segments until a start-of-frame segment, which holds height and width. */
export function readJpegInfo(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let at = 2
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return null
    const marker = bytes[at + 1]!
    if (marker === 0xff) {
      at++ // fill byte
      continue
    }
    // Markers without a length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2
      continue
    }
    // Image data or the end before any frame header: not a usable JPEG.
    if (marker === 0xda || marker === 0xd9) return null
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!
    if (length < 2) return null
    // SOF0–SOF15, except DHT (c4), JPG (c8) and DAC (cc), which share the range.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = (bytes[at + 5]! << 8) | bytes[at + 6]!
      const width = (bytes[at + 7]! << 8) | bytes[at + 8]!
      return width && height ? { width, height } : null
    }
    at += 2 + length
  }
  return null
}

export function readImageInfo(bytes: Uint8Array): ImageInfo | null {
  const webp = readWebpInfo(bytes)
  if (webp) return { format: 'webp', width: webp.width, height: webp.height, animated: webp.animated }
  const jpeg = readJpegInfo(bytes)
  if (jpeg) return { format: 'jpeg', ...jpeg, animated: false }
  return null
}
