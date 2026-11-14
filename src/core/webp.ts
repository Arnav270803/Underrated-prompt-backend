/**
 * Reads a WebP file's dimensions from its first 30 bytes, without decoding it.
 * Used to check that uploads really are still WebP images of an allowed size.
 */
export interface WebpInfo {
  width: number
  height: number
  format: 'VP8' | 'VP8L' | 'VP8X'
  animated: boolean
}

const ascii = (bytes: Uint8Array, start: number, length: number) =>
  String.fromCharCode(...bytes.subarray(start, start + length))

const u24 = (b: Uint8Array, at: number) => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8) | ((b[at + 2] ?? 0) << 16)

export const WEBP_HEADER_BYTES = 30

export function readWebpInfo(bytes: Uint8Array): WebpInfo | null {
  if (bytes.length < WEBP_HEADER_BYTES) return null
  if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') return null
  const chunk = ascii(bytes, 12, 4)

  if (chunk === 'VP8 ') {
    // Lossy: frame tag (3 bytes), start code 9d 01 2a, then 14-bit width and height.
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null
    const width = ((bytes[26] ?? 0) | ((bytes[27] ?? 0) << 8)) & 0x3fff
    const height = ((bytes[28] ?? 0) | ((bytes[29] ?? 0) << 8)) & 0x3fff
    return width && height ? { width, height, format: 'VP8', animated: false } : null
  }

  if (chunk === 'VP8L') {
    // Lossless: signature 0x2f, then width-1 and height-1 as 14-bit numbers.
    if (bytes[20] !== 0x2f) return null
    const b1 = bytes[21] ?? 0
    const b2 = bytes[22] ?? 0
    const b3 = bytes[23] ?? 0
    const b4 = bytes[24] ?? 0
    const width = 1 + (((b2 & 0x3f) << 8) | b1)
    const height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6))
    return { width, height, format: 'VP8L', animated: false }
  }

  if (chunk === 'VP8X') {
    // Extended: flags byte, 3 reserved bytes, then canvas width-1 and height-1 as 24-bit numbers.
    const animated = ((bytes[20] ?? 0) & 0x02) !== 0
    return { width: 1 + u24(bytes, 24), height: 1 + u24(bytes, 27), format: 'VP8X', animated }
  }

  return null
}
