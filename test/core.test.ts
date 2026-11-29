import { describe, expect, it } from 'vitest'
import { SORT_KEYS, TREND_WINDOWS } from '../src/contract/catalog'
import { hash32 } from '../src/core/hash'
import { randomId } from '../src/core/ids'
import { readImageInfo, readJpegInfo } from '../src/core/image'
import { clientIp, ipHash, isTestClient, looksLikeBot } from '../src/core/ip'
import { heartbeatInterval } from '../src/core/limits'
import { points, popularityScore, type RankInput, sortIds, underratedOrder, windowOrder } from '../src/core/ranking'
import { readWebpInfo } from '../src/core/webp'
import { jpegBytes, webpBytes } from './helpers/images'

describe('ids', () => {
  it('uses only letters and digits, at the requested length', () => {
    for (let i = 0; i < 200; i++) expect(randomId(10)).toMatch(/^[0-9A-Za-z]{10}$/)
    expect(new Set(Array.from({ length: 500 }, () => randomId(10))).size).toBe(500)
  })
})

describe('hash32', () => {
  it('is FNV-1a, as a signed 32-bit number (a PostgreSQL integer)', () => {
    expect(hash32('')).toBe(0x811c9dc5 | 0)
    expect(hash32('a')).toBe(0xe40c292c | 0)
    expect(hash32('foobar')).toBe(0xbf9cf968 | 0)
    const hashes = Array.from({ length: 5000 }, () => hash32(randomId(10)))
    expect(hashes.every((h) => Number.isInteger(h) && h >= -(2 ** 31) && h < 2 ** 31)).toBe(true)
    // Random IDs almost never share one (a pair among 5,000 of them: 1 in 340).
    expect(new Set(hashes).size).toBeGreaterThan(4995)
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

  it('spots scripts, command-line tools and health checks, and no browser', () => {
    for (const agent of [
      'curl/8.15.0',
      'Wget/1.21.4',
      'python-requests/2.32.4',
      'Python/3.12 aiohttp/3.9.5',
      'Python-urllib/3.13',
      'node',
      'axios/1.13.2',
      'Go-http-client/2.0',
      'okhttp/4.12.0',
      'Apache-HttpClient/4.5.14 (Java/21.0.4)',
      'Java/21.0.4',
      'PostmanRuntime/7.49.1',
      'HTTPie/3.2.4',
      'k6/1.4.0 (https://k6.io/)',
      'ELB-HealthChecker/2.0',
      'Amazon-Route53-Health-Check-Service (ref 6f1d; report http://amzn.to/1vsZADi)',
      'Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)',
    ]) {
      expect(looksLikeBot(agent), agent).toBe(true)
    }
    for (const agent of [
      // Phones, tablets, desktops.
      'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15',
      'Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0',
      'Mozilla/5.0 (Linux; Android 15; SAMSUNG SM-S938B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36',
      'Opera/9.80 (Android; Opera Mini/36.2.2254/191.268; U; en) Presto/2.12.423 Version/12.16',
      // In-app browsers.
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 405.0.0.33.72 (iPhone17,1; iOS 18_6; en_US; en; scale=3.00; 1206x2622; 800000000)',
      'Mozilla/5.0 (Linux; Android 14; SM-A546E Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/142.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/535.0.0.45.71;]',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 LinkedInApp/9.31.5238',
    ]) {
      expect(looksLikeBot(agent), agent).toBe(false)
    }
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
  const input = (id: string, over: Partial<RankInput>): RankInput => ({
    id,
    type: 'image',
    adminChoice: false,
    publishedAt: new Date('2026-11-01T00:00:00Z'),
    likes: 0,
    copies: 0,
    used: 0,
    impressions: 0,
    recent: 0,
    day: 0,
    week: 0,
    month: 0,
    ...over,
  })

  it('points: an impression is worth 1, a use 50', () => {
    expect(points(0, 0)).toBe(0)
    expect(points(49, 0)).toBeLessThan(points(0, 1))
    expect(points(50, 0)).toBe(points(0, 1))
    expect(points(51, 0)).toBeGreaterThan(points(0, 1))
    expect(points(120, 3)).toBe(270)
  })

  it('trending: most points lately first; newer first on a tie, then by ID', () => {
    const list = [
      input('seen49', { recent: points(49, 0) }),
      input('used1', { recent: points(0, 1) }),
      input('seen51', { recent: points(51, 0) }),
      input('seen50', { recent: points(50, 0), publishedAt: new Date('2026-11-02T00:00:00Z') }), // ties with used1, newer
      input('quietB', {}),
      input('quietA', {}), // a full tie with quietB
      input('brandNew', { publishedAt: new Date('2026-11-14T11:59:00Z') }), // no points yet: first of those without
    ]
    const expected = ['seen51', 'seen50', 'used1', 'seen49', 'brandNew', 'quietA', 'quietB']
    expect(sortIds(list, 'trending')).toEqual(expected)
    expect(sortIds([...list].reverse(), 'trending')).toEqual(expected)
    // All-time totals, likes and copies don't matter here.
    expect(
      sortIds(
        [input('loved', { likes: 900, copies: 900, used: 900, recent: 1 }), input('now', { recent: 2 })],
        'trending',
      ),
    ).toEqual(['now', 'loved'])
  })

  it('the Trending page: points inside the window, all points for all time; same ties', () => {
    const list = [
      input('a', { day: 1, week: 100, month: 5, impressions: 49, used: 0 }),
      input('b', { day: 9, week: 10, month: 5, impressions: 0, used: 1 }),
      input('c', { day: 9, week: 10, month: 5, impressions: 50, publishedAt: new Date('2026-11-05T00:00:00Z') }),
    ]
    expect(windowOrder(list, 'day', 15)).toEqual(['c', 'b', 'a'])
    expect(windowOrder(list, 'week', 15)).toEqual(['a', 'c', 'b'])
    expect(windowOrder(list, 'month', 15)).toEqual(['c', 'a', 'b'])
    expect(windowOrder(list, 'all', 15)).toEqual(['c', 'b', 'a'])
    for (const window of TREND_WINDOWS) expect(windowOrder(list, window, 2)).toHaveLength(2)
  })

  it('orders the other sorts, with stable tie-breaks', () => {
    const list = [
      input('a', { likes: 10, copies: 1 }),
      input('b', { likes: 2, copies: 30 }),
      input('c', { likes: 50, copies: 0, publishedAt: new Date('2026-11-10T00:00:00Z') }),
    ]
    expect(sortIds(list, 'top')).toEqual(['c', 'a', 'b'])
    expect(sortIds(list, 'copied')).toEqual(['b', 'a', 'c'])
    expect(sortIds(list, 'new')).toEqual(['c', 'a', 'b'])
  })

  it('every sort keeps every prompt; only the order differs', () => {
    const list = [
      input('a', { impressions: 10_000, used: 900, likes: 900, copies: 300 }),
      input('b', { impressions: 3, likes: 1 }),
      input('c', {}),
      input('d', { used: 5_000, likes: 10 }),
    ]
    for (const sort of SORT_KEYS) expect([...sortIds(list, sort)].sort(), sort).toEqual(['a', 'b', 'c', 'd'])
  })

  it('popular: all-time points + 150 × likes, newer first on a tie; a copy, being a use, is not added again', () => {
    expect(popularityScore({ impressions: 10, used: 2, likes: 1 })).toBe(10 + 100 + 150)
    const list = [
      input('used3', { used: 3 }), // 150
      input('liked', { likes: 1, publishedAt: new Date('2026-11-02T00:00:00Z') }), // 150, newer: first of the two
      input('seen', { impressions: 151 }), // 151
      input('copied', { used: 1, copies: 1 }), // 50: the copy is that use
      input('opened', { used: 1, publishedAt: new Date('2026-11-02T00:00:00Z') }), // 50, newer
      input('old', { publishedAt: new Date('2026-10-01T00:00:00Z') }), // 0
      input('new', { publishedAt: new Date('2026-11-13T00:00:00Z') }), // 0, newer: before "old"
    ]
    expect(sortIds(list, 'popular')).toEqual(['seen', 'liked', 'used3', 'opened', 'copied', 'new', 'old'])
    // Recent activity doesn't matter here, only the totals (that's Trending's job).
    expect(sortIds([input('x', { used: 1, recent: 999 }), input('y', { used: 2 })], 'popular')).toEqual(['y', 'x'])
  })

  it('underrated: best rate among the less-seen half first, one lucky like is not enough; the rest follow', () => {
    const list = [
      input('popular', { impressions: 10_000, likes: 900, copies: 300 }),
      input('gem', { impressions: 100, likes: 40, copies: 30 }),
      input('lucky', { impressions: 1, likes: 1 }),
      input('meh', { impressions: 5_000, likes: 10 }),
      input('quiet', { impressions: 50, likes: 0 }),
    ]
    const order = underratedOrder(list)
    expect(order[0]).toBe('gem')
    expect(order.indexOf('gem')).toBeLessThan(order.indexOf('lucky'))
    // The much-seen prompts are still listed, after every less-seen one.
    expect(order).toHaveLength(5)
    expect(order.slice(3).sort()).toEqual(['meh', 'popular'])
  })

  it('underrated: whoever used a prompt saw it, even where impressions are missing (links, older history)', () => {
    const list = [
      input('linked', { impressions: 0, used: 5_000, likes: 10 }), // opened from links: much seen
      input('gem', { impressions: 100, used: 20, likes: 30 }),
      input('quiet', { impressions: 100, used: 1 }),
    ]
    expect(underratedOrder(list)).toEqual(['gem', 'quiet', 'linked'])
  })
})
