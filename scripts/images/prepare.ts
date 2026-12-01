/**
 * What the browser does with a picked image, for files on this machine: the two sizes, as WebP, the right way up, without
 * what else the file carries (EXIF and its location, comments). What a file is, is what's in it: its name doesn't count.
 */
import { readFile } from 'node:fs/promises'
import sharp from 'sharp'
import { IMAGE_LIMITS } from '../../src/contract/limits'
import { sha256Hex } from '../../src/core/hash'

/** As sharp names them. ("heif" is AVIF, or HEIC: that one it can't read.) */
const FORMATS: ReadonlySet<string> = new Set(['jpeg', 'png', 'webp', 'heif'])
const MAX_INPUT_BYTES = 25 * 1024 * 1024
/** Best first. Text in a screenshot needs the good ones; a photo rarely gets past the first. */
const QUALITIES = [86, 80, 72, 64, 56, 48]

export interface Prepared {
  contentType: 'image/webp'
  full: Buffer
  thumb: Buffer
}

async function read(bytes: Buffer) {
  try {
    return await sharp(bytes).metadata()
  } catch {
    return null
  }
}

/**
 * Checks that a file is a still image of a kind we take, or throws what is wrong with it. Returns its SHA-256: the same
 * file is never added to the same item twice.
 */
export async function hashOfImage(path: string): Promise<string> {
  const bytes = await readFile(path).catch(() => {
    throw new Error('not found')
  })
  if (bytes.length > MAX_INPUT_BYTES) throw new Error('over 25 MB')
  const meta = await read(bytes)
  if (!meta?.format || !FORMATS.has(meta.format) || !meta.width || !meta.height) {
    throw new Error('not a JPEG, PNG, WebP or AVIF image')
  }
  if ((meta.pages ?? 1) > 1) throw new Error('animated (only still images)')
  return sha256Hex(bytes)
}

async function shrink(bytes: Buffer, { maxSide, maxBytes }: { maxSide: number; maxBytes: number }): Promise<Buffer> {
  const image = sharp(bytes, { failOn: 'error' })
    .autoOrient()
    .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
  for (const quality of QUALITIES) {
    const made = await image.clone().webp({ quality, smartSubsample: true, effort: 5 }).toBuffer()
    if (made.length <= maxBytes) return made
  }
  throw new Error(`can’t be made smaller than ${Math.round(maxBytes / 1000)} KB`)
}

/** Both sizes of a file. */
export async function prepare(path: string): Promise<Prepared> {
  const bytes = await readFile(path)
  return {
    contentType: 'image/webp',
    full: await shrink(bytes, IMAGE_LIMITS.full),
    thumb: await shrink(bytes, IMAGE_LIMITS.thumb),
  }
}
