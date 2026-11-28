import { describe, expect, it } from 'vitest'
import { SORT_KEYS } from '../src/contract/catalog'
import { randomId } from '../src/core/ids'
import { readImageInfo, readJpegInfo } from '../src/core/image'
import { clientIp, ipHash, isTestClient, looksLikeBot } from '../src/core/ip'
import { heartbeatInterval } from '../src/core/limits'
import {
  popularityScore,
  type RankInput,
  sortIds,
  trendingScore,
  underratedOrder,
  windowOrder,
} from '../src/core/ranking'
import { readWebpInfo } from '../src/core/webp'
import { jpegBytes, webpBytes } from './helpers/images'

describe('ids', () => {
  it('uses only letters and digits, at the requested length', () => {
    for (let i = 0; i < 200; i++) expect(randomId(10)).toMatch(/^[0-9A-Za-z]{10}$/)
    expect(new Set(Array.from({ length: 500 }, () => randomId(10))).size).toBe(500)
  })
})

describe('client IP', () => {
  const headers = (h: Record<string, string>) => (name: string) => h[name]

  it('prefers CloudFront-Viewer-Address, IPv4 and IPv6', () => {
    expect(clientIp(headers({ 'cloudfront-viewer-address': '198.51.100.10:46532' }), '10.0.0.1', 1).ip).toBe(
      '198.51.100.10',
    )
    expect(clientIp(headers({ 'cloudfront-viewer-address': '2001:db8::1:443' }), undefined, 0).ip).toBe('2001:db8::1')
  })

  it('counts trusted hops from the right of X-Forwarded-For, ignoring what the visitor typed', () => {
    const h = headers({ 'x-forwarded-for': '6.6.6.6, 203.0.113.7' })
    expect(clientIp(h, '10.0.0.1', 1)).toEqual({ ip: '203.0.113.7', source: 'x-forwarded-for' })
    expect(clientIp(h, '10.0.0.1', 0)).toEqual({ ip: '10.0.0.1', source: 'socket' })
  })

  it('scrambles IPs with a key that changes every day', () => {
    const a = ipHash('203.0.113.7', 'secret', '2026-11-14')
    expect(a).toBe(ipHash('203.0.113.7', 'secret', '2026-11-14'))
    expect(a).not.toBe(ipHash('203.0.113.7', 'secret', '2026-11-15'))
    expect(a).not.toContain('203')
  })

  it('spots bots', () => {
    expect(looksLikeBot('Mozilla/5.0 (compatible; Googlebot/2.1)')).toBe(true)
    expect(looksLikeBot('Mozilla/5.0 (Windows NT 10.0) Chrome/140 HeadlessChrome')).toBe(true)
    expect(looksLikeBot(undefined)).toBe(true)
    expect(looksLikeBot('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140 Safari/537.36')).toBe(false)
  })

  it("counts people in Telegram's in-app browser, not Telegram's link-preview bot", () => {
    expect(
      looksLikeBot(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) ' +
          'Version/4.0 Chrome/128.0.6613.88 Mobile Safari/537.36 Telegram-Android/11.1.0 (Google Pixel 8; Android 14; SDK 34; HIGH)',
      ),
    ).toBe(false)
    expect(looksLikeBot('TelegramBot (like TwitterBot)')).toBe(true)
    expect(looksLikeBot('WhatsApp/2.24.18.80 A')).toBe(true)
  })

  it("recognizes the project's own smoke test, and nothing else", () => {
    expect(
      isTestClient('Mozilla/5.0 (underrated-smoke; smoke test) AppleWebKit/537.36 Chrome/142.0 Safari/537.36'),
    ).toBe(true)
    expect(isTestClient('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0 Safari/537.36')).toBe(false)
    expect(isTestClient(undefined)).toBe(false)
  })
})

describe('heartbeat pacing', () => {
  it('stretches from 60 s to 5 minutes as the audience grows', () => {
    expect(heartbeatInterval(0)).toBe(60)
    expect(heartbeatInterval(999)).toBe(60)
    expect(heartbeatInterval(1000)).toBe(120)
    expect(heartbeatInterval(3500)).toBe(240)
    expect(heartbeatInterval(1_000_000)).toBe(300)
  })
})

describe('webp header', () => {
  it('reads lossy, lossless and extended files', () => {
    expect(readWebpInfo(webpBytes('VP8', 1200, 800))).toMatchObject({ width: 1200, height: 800, format: 'VP8' })
    expect(readWebpInfo(webpBytes('VP8L', 640, 427))).toMatchObject({ width: 640, height: 427, format: 'VP8L' })
    expect(readWebpInfo(webpBytes('VP8X', 1600, 900))).toMatchObject({ width: 1600, height: 900, animated: false })
    expect(readWebpInfo(webpBytes('VP8X', 300, 300, { animated: true }))?.animated).toBe(true)
  })

  it('rejects anything that is not a WebP', () => {
    const png = new Uint8Array(64)
    png.set([0x89, 0x50, 0x4e, 0x47])
    expect(readWebpInfo(png)).toBeNull()
    expect(
      readWebpInfo(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'.padEnd(64))),
    ).toBeNull()
  })
})

describe('jpeg header', () => {
  it('reads baseline and progressive files, and tells formats apart', () => {
    expect(readJpegInfo(jpegBytes(1600, 1200))).toEqual({ width: 1600, height: 1200 })
    expect(readJpegInfo(jpegBytes(640, 480, { progressive: true }))).toEqual({ width: 640, height: 480 })
    expect(readImageInfo(jpegBytes(800, 600))).toMatchObject({ format: 'jpeg', width: 800, height: 600 })
    expect(readImageInfo(webpBytes('VP8', 800, 600))).toMatchObject({ format: 'webp', width: 800, height: 600 })
  })

  it('rejects truncated or fake JPEGs', () => {
    expect(readJpegInfo(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 4, 0, 0, 0, 0, 0, 0]))).toBeNull()
    expect(readJpegInfo(jpegBytes(800, 600).subarray(0, 24))).toBeNull()
    expect(readImageInfo(new TextEncoder().encode('GIF89a'.padEnd(64)))).toBeNull()
  })
})

describe('ranking', () => {
  const now = new Date('2026-11-14T12:00:00Z')
  const input = (id: string, over: Partial<RankInput>): RankInput => ({
    id,
    type: 'image',
    publishedAt: new Date('2026-11-01T00:00:00Z'),
    likes: 0,
    copies: 0,
    views: 0,
    recent: 0,
    day: 0,
    week: 0,
    month: 0,
    ...over,
  })

  it('gives brand-new prompts a boost that fades', () => {
    const fresh = input('a', { publishedAt: new Date('2026-11-14T11:00:00Z') })
    const old = input('b', {})
    expect(trendingScore(fresh, now)).toBeGreaterThan(20)
    expect(trendingScore(old, now)).toBeLessThan(0.001)
  })

  it('orders each sort, with stable tie-breaks', () => {
    const list = [
      input('a', { likes: 10, copies: 1, recent: 5 }),
      input('b', { likes: 2, copies: 30, recent: 50 }),
      input('c', { likes: 50, copies: 0, recent: 1, publishedAt: new Date('2026-11-10T00:00:00Z') }),
    ]
    expect(sortIds(list, 'top', now)).toEqual(['c', 'a', 'b'])
    expect(sortIds(list, 'copied', now)).toEqual(['b', 'a', 'c'])
    expect(sortIds(list, 'trending', now)[0]).toBe('b')
    expect(sortIds(list, 'new', now)[0]).toBe('c')
    // Popular: views + 3 × likes + 6 × copies → a 36, b 186, c 150.
    expect(sortIds(list, 'popular', now)).toEqual(['b', 'c', 'a'])
  })

  it('every sort keeps every prompt; only the order differs', () => {
    const list = [
      input('a', { views: 10_000, likes: 900, copies: 300 }),
      input('b', { views: 3, likes: 1 }),
      input('c', { views: 0 }),
      input('d', { views: 5_000, likes: 10 }),
    ]
    for (const sort of SORT_KEYS) expect([...sortIds(list, sort, now)].sort(), sort).toEqual(['a', 'b', 'c', 'd'])
  })

  it('popular: views + 3 × likes + 6 × copies, all time; newer first on a tie', () => {
    expect(popularityScore({ views: 10, likes: 2, copies: 1 })).toBe(10 + 6 + 6)
    const list = [
      input('viewed', { views: 6 }), // 6
      input('liked', { likes: 2 }), // 6, newer than "viewed": first of the two
      input('copied', { copies: 1, views: 1 }), // 7
      input('old', { publishedAt: new Date('2026-10-01T00:00:00Z') }), // 0
      input('new', { publishedAt: new Date('2026-11-13T00:00:00Z') }), // 0, newer: before "old"
    ]
    list[1]!.publishedAt = new Date('2026-11-02T00:00:00Z')
    expect(sortIds(list, 'popular', now)).toEqual(['copied', 'liked', 'viewed', 'new', 'old'])
    // Recent activity doesn't matter here, only the totals (that's Trending's job).
    expect(sortIds([input('x', { views: 1, recent: 999 }), input('y', { views: 2 })], 'popular', now)).toEqual([
      'y',
      'x',
    ])
  })

  it('underrated: best rate among below-median views first, one lucky like is not enough; the rest follow', () => {
    const list = [
      input('popular', { views: 10_000, likes: 900, copies: 300 }),
      input('gem', { views: 100, likes: 40, copies: 30 }),
      input('lucky', { views: 1, likes: 1 }),
      input('meh', { views: 5_000, likes: 10 }),
      input('quiet', { views: 50, likes: 0 }),
    ]
    const order = underratedOrder(list)
    expect(order[0]).toBe('gem')
    expect(order.indexOf('gem')).toBeLessThan(order.indexOf('lucky'))
    // The much-seen prompts are still listed, after every less-seen one.
    expect(order).toHaveLength(5)
    expect(order.slice(3).sort()).toEqual(['meh', 'popular'])
  })

  it('trending windows use what happened inside the window', () => {
    const list = [input('a', { day: 1, week: 100 }), input('b', { day: 9, week: 10 })]
    expect(windowOrder(list, 'day', 15)).toEqual(['b', 'a'])
    expect(windowOrder(list, 'week', 15)).toEqual(['a', 'b'])
  })
})
