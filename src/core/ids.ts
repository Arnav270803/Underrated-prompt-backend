import { randomBytes } from 'node:crypto'

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
// 62 × 4 = 248: bytes at or above this are skipped so every character is equally likely.
const LIMIT = 248

/** Random ID from letters and digits only (no "-"), so `/p/<slug>-<id>` always splits cleanly. */
export function randomId(length: number): string {
  let id = ''
  while (id.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte >= LIMIT) continue
      id += ALPHABET[byte % ALPHABET.length]
      if (id.length === length) break
    }
  }
  return id
}

export const newPromptId = () => randomId(10)
export const newImageId = () => randomId(10)
export const newUploadId = () => randomId(16)
export const newRequestId = () => randomId(12)
