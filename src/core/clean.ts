/**
 * A picture file taken apart and put together again without what isn't the picture: EXIF (where it was taken, and with
 * what), XMP, IPTC, comments, small copies of itself, and anything behind its end. What the app uploads has none of it
 * (the browser draws every picture anew); this is for files that were sent some other way. Nothing is decoded.
 *
 * It also is the closest look at a file: every part has to be where the format says, up to the end. Null: it isn't a
 * whole, still picture of that kind.
 */
import type { ImageFormat } from './image'
import { readWebpInfo, WEBP_HEADER_BYTES } from './webp'

export function cleanImage(bytes: Uint8Array, format: ImageFormat): Uint8Array | null {
  return format === 'webp' ? cleanWebp(bytes) : cleanJpeg(bytes)
}

const ascii = (bytes: Uint8Array, start: number, length: number) =>
  String.fromCharCode(...bytes.subarray(start, start + length))

function join(parts: Uint8Array[]): Uint8Array {
  const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    whole.set(part, at)
    at += part.length
  }
  return whole
}

/* ---------------------------------------------------------------- WebP */

/** The picture, its transparency and its colours. Everything else (EXIF, XMP, whatever a program added) goes. */
const WEBP_KEPT: ReadonlySet<string> = new Set(['VP8X', 'ICCP', 'ALPH', 'VP8 ', 'VP8L'])
/** VP8X says in its first byte what there is: bits for EXIF and XMP. */
const WEBP_HAS_EXIF = 0x08
const WEBP_HAS_XMP = 0x04

type Size = { width: number; height: number } | null

/** What the file says its size is, and what the picture in it does. */
const sameSize = (file: Size, picture: Size) =>
  file !== null && picture !== null && file.width === picture.width && file.height === picture.height

/** "RIFF", how long the rest is, "WEBP"; then chunks: a name, a length, and that many bytes (made even). */
function cleanWebp(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 20 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // Cut off, or something added behind it.
  if (view.getUint32(4, true) + 8 !== bytes.length) return null

  const header = bytes.slice(0, 12)
  const kept: Uint8Array[] = []
  let pictures = 0
  for (let at = 12; at < bytes.length; ) {
    if (at + 8 > bytes.length) return null
    const name = ascii(bytes, at, 4)
    const size = view.getUint32(at + 4, true)
    const end = at + 8 + size
    if (end > bytes.length) return null
    if (name === 'ANIM' || name === 'ANMF') return null
    if (WEBP_KEPT.has(name)) {
      const chunk = bytes.slice(at, end)
      if (name === 'VP8X' && size > 0) chunk[8] = chunk[8]! & ~(WEBP_HAS_EXIF | WEBP_HAS_XMP)
      kept.push(chunk)
      if (size % 2) kept.push(new Uint8Array(1))
      if (name === 'VP8 ' || name === 'VP8L') {
        pictures++
        if (!sameSize(readWebpInfo(bytes), readWebpInfo(join([header, chunk.subarray(0, WEBP_HEADER_BYTES)]))))
          return null
      }
    }
    at = end + (size % 2)
  }
  if (pictures !== 1) return null

  const clean = join([header, ...kept])
  new DataView(clean.buffer).setUint32(4, clean.length - 8, true)
  return clean
}

/* ---------------------------------------------------------------- JPEG */

const SOI = 0xd8
const EOI = 0xd9
const SOS = 0xda
const COMMENT = 0xfe

/**
 * Of the application segments (APP0–APP15) only those a picture looks different without: JFIF, its colour profile, and
 * Adobe's word on how its colours are written. Comments go as well.
 */
function keepsSegment(marker: number, data: Uint8Array): boolean {
  if (marker === COMMENT) return false
  if (marker < 0xe0 || marker > 0xef) return true
  const named = (name: string) => ascii(data, 0, name.length) === name
  if (marker === 0xe0) return named('JFIF\0')
  if (marker === 0xe2) return named('ICC_PROFILE\0')
  return marker === 0xee && named('Adobe')
}

/** Inside the picture's data: 0xFF is either a byte of it (followed by 0), or a restart marker. */
const belongsToData = (marker: number) => marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)

/** Segments (a marker, a length, data); after a "start of scan" segment the picture's data, up to the next marker. */
function cleanJpeg(bytes: Uint8Array): Uint8Array | null {
  if (bytes[0] !== 0xff || bytes[1] !== SOI) return null
  const kept: Uint8Array[] = [bytes.subarray(0, 2)]
  let scans = 0
  let at = 2
  while (at + 1 < bytes.length) {
    if (bytes[at] !== 0xff) return null
    const marker = bytes[at + 1]!
    if (marker === 0xff) {
      at++ // fill byte
      continue
    }
    if (marker === EOI) {
      // Whatever is behind it isn't the picture (phones put a second one there).
      return scans ? join([...kept, Uint8Array.of(0xff, EOI)]) : null
    }
    if (marker === 0x01 || belongsToData(marker) || marker === SOI) return null
    if (at + 4 > bytes.length) return null
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!
    let end = at + 2 + length
    if (length < 2 || end > bytes.length) return null
    if (keepsSegment(marker, bytes.subarray(at + 4, end))) kept.push(bytes.subarray(at, end))
    if (marker === SOS) {
      scans++
      const start = end
      while (end + 1 < bytes.length && !(bytes[end] === 0xff && !belongsToData(bytes[end + 1]!))) end++
      kept.push(bytes.subarray(start, end))
    }
    at = end
  }
  return null // cut off
}
