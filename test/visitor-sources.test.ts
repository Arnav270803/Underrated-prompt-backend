/** Visitor sources and returning visitors (migration 0010, docs: src/contract/sources.ts). */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { cleanSource, visitorSourcesResponse } from '../src/contract/sources'
import { DAY, HOUR, istDay } from '../src/core/time'
import { createTestApp, type TestApp } from './helpers/app'

let t: TestApp
let admin: string
let ipCount = 0

beforeAll(async () => {
  t = await createTestApp()
  admin = await t.admin()
})
afterAll(async () => {
  await t.close()
})
beforeEach(async () => {
  await t.db.query('DELETE FROM visitor_days')
  await t.db.query('DELETE FROM presence')
  await t.db.query('DELETE FROM rate_counters')
})

/** A browser's heartbeat. `source` is only sent with the first one of an IST day. */
const ping = (visitor: string, source?: string, extra: Record<string, unknown> = {}) =>
  t.request('POST', '/api/presence', { visitor, ip: `198.51.100.${++ipCount % 250}`, body: { source, ...extra } })

const report = async () => {
  const res = await t.request('GET', '/api/admin/visitor-sources', { token: admin })
  expect(res.status).toBe(200)
  return visitorSourcesResponse.parse(res.json)
}
const rows = async () =>
  (
    await t.db.query<{ visitor_id: string; day: string; source: string }>(
      "SELECT visitor_id, to_char(day, 'YYYY-MM-DD') AS day, source FROM visitor_days ORDER BY day, source",
    )
  ).rows

/** Moves the test clock to the next IST day (and past a heartbeat's minimum spacing). */
const nextDay = () => t.advance(DAY)

describe('cleanSource', () => {
  it('lowercases, keeps a-z 0-9 _ -, and stops at 32 characters', () => {
    expect(cleanSource('TAAFT')).toBe('taaft')
    expect(cleanSource(' Beta List!<script> ')).toBe('betalistscript')
    expect(cleanSource('a_b-c')).toBe('a_b-c')
    expect(cleanSource('x'.repeat(100))).toBe('x'.repeat(32))
    for (const none of ['', '!!!', '   ', null, undefined, 5]) expect(cleanSource(none)).toBeNull()
  })
})

describe('recording', () => {
  it('writes one row per browser per day, the first source winning that day', async () => {
    const v = randomUUID()
    expect((await ping(v, 'taaft')).status).toBe(200)
    await ping(v, 'taaft')
    await ping(v, 'betalist')
    await ping(v)
    expect(await rows()).toEqual([{ visitor_id: v, day: istDay(t.now()), source: 'taaft' }])
  })

  it('writes nothing without a source (the app sends it once a day), and on leaving', async () => {
    const v = randomUUID()
    await ping(v)
    await ping(v, 'x', { leaving: true })
    expect(await rows()).toEqual([])
  })

  it('cleans the source, and says direct when nothing is left', async () => {
    await ping(randomUUID(), 'Product Hunt!')
    await ping(randomUUID(), '!!!')
    await ping(randomUUID(), '')
    expect((await rows()).map((r) => r.source).sort()).toEqual(['direct', 'direct', 'producthunt'])
  })

  it('does not write for temporary (ID-less) browsers, bots, or the smoke test', async () => {
    await ping(randomUUID(), 'x', { temporary: true })
    const bot = await t.request('POST', '/api/presence', {
      visitor: randomUUID(),
      body: { source: 'x' },
      headers: { 'user-agent': 'Googlebot/2.1' },
    })
    expect(bot.status).toBe(200)
    expect(await rows()).toEqual([])
  })

  it('records a new row on a later day, without changing the Visitors total', async () => {
    const v = randomUUID()
    await ping(v, 'x')
    const before = (await t.db.query<{ n: number }>('SELECT unique_visitors AS n FROM site_stats')).rows[0]!.n
    nextDay()
    await ping(v, 'x')
    expect((await rows()).map((r) => r.day)).toEqual([istDay(new Date(t.now().getTime() - DAY)), istDay(t.now())])
    expect((await t.db.query<{ n: number }>('SELECT unique_visitors AS n FROM site_stats')).rows[0]!.n).toBe(before)
  })

  it('days are IST: a browser at 23:50 IST and again at 00:10 IST is on two days', async () => {
    const v = randomUUID()
    // START is 17:30 IST. Go to 23:50 IST (18:20 UTC), then to 00:10 IST (18:40 UTC).
    t.advance(6 * HOUR + 20 * 60_000)
    await ping(v, 'x')
    t.advance(20 * 60_000)
    await ping(v, 'x')
    expect((await rows()).length).toBe(2)
    expect(istDay(new Date('2026-11-14T18:29:59Z'))).toBe('2026-11-14')
    expect(istDay(new Date('2026-11-14T18:30:00Z'))).toBe('2026-11-15')
  })

  it('marks a browser that was counted before tracking as "earlier"', async () => {
    const v = randomUUID()
    await t.db.query('INSERT INTO visitors (id, first_seen, counted, counted_at) VALUES ($1, $2, true, $2)', [
      v,
      new Date(t.now().getTime() - 3 * DAY),
    ])
    await ping(v, 'taaft')
    expect((await rows()).map((r) => r.source)).toEqual(['earlier'])
    const r = await report()
    expect(r.returning.allTime).toBe(1) // it was here 3 days before: today is a return, its source is just unknown
  })
})

describe('the admin report', () => {
  it('counts visitors by first-touch source, all-time and for 7 days', async () => {
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()]
    // 10 days ago: a from taaft. Then every day a comes back with another "source" (the app would send its own).
    t.advance(-10 * DAY)
    await ping(a, 'taaft')
    t.advance(10 * DAY)
    await ping(a, 'x') // first-touch is the earliest row: taaft
    await ping(b, 'betalist')
    await ping(c, 'betalist')
    const r = await report()
    expect(r.tracked).toBe(3)
    expect(r.bySource).toEqual([
      { source: 'betalist', allTime: 2, last7d: 2, new7d: 2 },
      { source: 'taaft', allTime: 1, last7d: 1, new7d: 0 },
    ])
  })

  it('counts returning visitors: seen on a later day than the first', async () => {
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()]
    t.advance(-9 * DAY)
    await ping(a, 'x')
    await ping(b, 'x')
    t.advance(2 * DAY) // 7 days ago
    await ping(a, 'x') // a returns, long enough ago to be out of "last 7 days" if 6 days is the window
    t.advance(7 * DAY) // today
    await ping(b, 'x') // b returns today
    await ping(c, 'x') // c is new today
    const r = await report()
    expect(r.returning).toEqual({ allTime: 2, last7d: 1 })
    expect(r.daily).toHaveLength(14)
    expect(r.daily.at(-1)).toEqual({ day: r.today, newVisitors: 1, returning: 1 })
    expect(r.daily[0]!.day).toBe(istDay(new Date(t.now().getTime() - 13 * DAY)))
    expect(r.daily.reduce((n, d) => n + d.returning, 0)).toBe(2)
  })

  it('is empty before anybody was tracked', async () => {
    const r = await report()
    expect(r.tracked).toBe(0)
    expect(r.bySource).toEqual([])
    expect(r.returning).toEqual({ allTime: 0, last7d: 0 })
    expect(r.daily.every((d) => d.newVisitors === 0 && d.returning === 0)).toBe(true)
  })

  it('is for admins only', async () => {
    expect((await t.request('GET', '/api/admin/visitor-sources')).status).toBe(401)
    const plain = await t.creator(`plain${HOUR}`.slice(0, 12))
    expect((await t.request('GET', '/api/admin/visitor-sources', { token: plain })).status).toBe(403)
  })
})
