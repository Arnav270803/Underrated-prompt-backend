/**
 * Minimal WebP headers for tests: enough bytes for the header parser, padded to a given size.
 * (Not decodable images; the backend only reads headers.)
 */
export function webpBytes(
  format: 'VP8' | 'VP8L' | 'VP8X',
  width: number,
  height: number,
  options: { animated?: boolean; size?: number } = {},
): Uint8Array {
  const size = Math.max(options.size ?? 64, 64)
  const b = new Uint8Array(size)
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) b[at + i] = text.charCodeAt(i)
  }
  ascii(0, 'RIFF')
  new DataView(b.buffer).setUint32(4, size - 8, true)
  ascii(8, 'WEBP')
  if (format === 'VP8') {
    ascii(12, 'VP8 ')
    b[23] = 0x9d
    b[24] = 0x01
    b[25] = 0x2a
    b[26] = width & 0xff
    b[27] = (width >> 8) & 0x3f
    b[28] = height & 0xff
    b[29] = (height >> 8) & 0x3f
  } else if (format === 'VP8L') {
    ascii(12, 'VP8L')
    const w = width - 1
    const h = height - 1
    b[20] = 0x2f
    b[21] = w & 0xff
    b[22] = ((w >> 8) & 0x3f) | ((h & 0x03) << 6)
    b[23] = (h >> 2) & 0xff
    b[24] = (h >> 10) & 0x0f
  } else {
    ascii(12, 'VP8X')
    b[20] = options.animated ? 0x02 : 0
    const w = width - 1
    const h = height - 1
    b[24] = w & 0xff
    b[25] = (w >> 8) & 0xff
    b[26] = (w >> 16) & 0xff
    b[27] = h & 0xff
    b[28] = (h >> 8) & 0xff
    b[29] = (h >> 16) & 0xff
  }
  return b
}
