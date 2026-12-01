/**
 * Minimal WebP and JPEG files for tests: every part where the format says, padded to a given size.
 * (Not decodable images; the backend only reads headers and the parts' lengths.)
 */
export function webpBytes(
  format: 'VP8' | 'VP8L' | 'VP8X',
  width: number,
  height: number,
  options: { animated?: boolean; size?: number; chunks?: Uint8Array[] } = {},
): Uint8Array {
  const extra = (options.chunks ?? []).reduce((sum, chunk) => sum + chunk.length, 0)
  const whole = Math.max(options.size ?? 64, 64) + extra
  const b = new Uint8Array(whole)
  const view = new DataView(b.buffer)
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) b[at + i] = text.charCodeAt(i)
  }
  ascii(0, 'RIFF')
  view.setUint32(4, whole - 8, true)
  ascii(8, 'WEBP')
  let at = 12
  if (format === 'VP8X') {
    ascii(at, 'VP8X')
    view.setUint32(at + 4, 10, true)
    b[20] = options.animated ? 0x02 : 0
    const w = width - 1
    const h = height - 1
    b[24] = w & 0xff
    b[25] = (w >> 8) & 0xff
    b[26] = (w >> 16) & 0xff
    b[27] = h & 0xff
    b[28] = (h >> 8) & 0xff
    b[29] = (h >> 16) & 0xff
    at = 30
  }
  for (const chunk of options.chunks ?? []) {
    b.set(chunk, at)
    at += chunk.length
  }
  // The picture takes up the rest.
  const data = at + 8
  view.setUint32(at + 4, whole - data, true)
  if (format === 'VP8L') {
    ascii(at, 'VP8L')
    const w = width - 1
    const h = height - 1
    b[data] = 0x2f
    b[data + 1] = w & 0xff
    b[data + 2] = ((w >> 8) & 0x3f) | ((h & 0x03) << 6)
    b[data + 3] = (h >> 2) & 0xff
    b[data + 4] = (h >> 10) & 0x0f
  } else {
    ascii(at, 'VP8 ')
    b[data + 3] = 0x9d
    b[data + 4] = 0x01
    b[data + 5] = 0x2a
    b[data + 6] = width & 0xff
    b[data + 7] = (width >> 8) & 0x3f
    b[data + 8] = height & 0xff
    b[data + 9] = (height >> 8) & 0x3f
  }
  return b
}

/** A WebP chunk (a name, a length, the data made even), to put into a file with `webpBytes(…, { chunks })`. */
export function webpChunk(name: string, text: string): Uint8Array {
  const data = new TextEncoder().encode(text)
  const chunk = new Uint8Array(8 + data.length + (data.length % 2))
  chunk.set(new TextEncoder().encode(name))
  new DataView(chunk.buffer).setUint32(4, data.length, true)
  chunk.set(data, 8)
  return chunk
}

/** A JPEG segment: a marker, a length, the data. */
export function jpegSegment(marker: number, text: string): number[] {
  const data = [...new TextEncoder().encode(text)]
  const length = data.length + 2
  return [0xff, marker, length >> 8, length & 0xff, ...data]
}

/** A minimal JPEG (SOI, a JFIF segment, a frame header, one scan, EOI), padded to a given size. Not decodable. */
export function jpegBytes(
  width: number,
  height: number,
  options: { size?: number; progressive?: boolean; segments?: number[][] } = {},
) {
  const header = [
    [0xff, 0xd8],
    [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00],
    ...(options.segments ?? []),
    [0xff, options.progressive ? 0xc2 : 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff],
    [0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01],
    [0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00],
  ].flat()
  const b = new Uint8Array(Math.max(options.size ?? 128, header.length + 2))
  b.set(header)
  b.set([0xff, 0xd9], b.length - 2)
  return b
}
