import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { heartbeatResponse } from '../src/contract/schemas'
import { TEST_CLIENT_TOKEN } from '../src/core/ip'
import { DAY, HOUR, MINUTE, SECOND } from '../src/core/time'
import { countTallies, refreshLive } from '../src/db/sql/publishing'
import { createTestApp, type TestApp } from './helpers/app'
import { usingRealPostgres } from './helpers/db'

let t: TestApp

beforeAll(async () => {
  t = await createTestApp()
})
afterAll(async () => {
  await t.close()
})

async function tallies(kind: string, promptId?: string): Promise<number> {
  const { rows } = await t.db.query<{ n: number }>(
    `SELECT COALESCE(sum(delta), 0)::int AS n FROM tallies WHERE kind = $1 AND ($2::text IS NULL OR prompt_id = $2)`,
    [kind, promptId ?? null],
  )
  return rows[0]!.n
}

async function clearTallies() {
  await t.db.query('DELETE FROM tallies')
}

async function lastSeen(visitorId: string): Promise<number | null> {
  const { rows } = await t.db.query<{ last_seen: Date }>('SELECT last_seen FROM presence WHERE visitor_id = $1', [
    visitorId,
  ])
  return rows[0] ? new Date(rows[0].last_seen).getTime() : null
}

/** Everything a heartbeat can write, to check that one wrote nothing. */
async function engagementState(visitorId: string) {
  const { rows } = await t.db.query<{ v: string }>(
    `SELECT json_build_object(
       'presence', (SELECT last_seen FROM presence WHERE visitor_id = $1),
       'visitor', (SELECT row_to_json(v) FROM visitors v WHERE id = $1),
       'tallies', (SELECT count(*) FROM tallies),
       'rate', (SELECT COALESCE(sum(count), 0) FROM rate_counters),
       'seen', (SELECT count(*) FROM seen_today)
     )::text AS v`,
    [visitorId],
  )
  return rows[0]!.v
}

const SMOKE_UA = `Mozilla/5.0 (${TEST_CLIENT_TOKEN}; smoke test) AppleWebKit/537.36 Chrome/142.0 Safari/537.36`

describe('heartbeat', () => {
  it('registers a new browser, counts it once and returns the counters', async () => {
    await clearTallies()
    const id = randomUUID()
    const first = await t.request('POST', '/api/presence', { visitor: id, body: { viewed: [] } })
    expect(first.status).toBe(200)
    expect(heartbeatResponse.parse(first.json)).toEqual({ visitors: 0, live: 1, next: 60 })
    expect(first.headers.get('cache-control')).toBe('no-store')
    expect(await tallies('visitor')).toBe(1)

    t.advance(30 * SECOND)
    await t.request('POST', '/api/presence', { visitor: id, body: {} })
    expect(await tallies('visitor')).toBe(1)

    await countTallies(t.db, t.now())
    const live = await refreshLive(t.db, t.now())
    expect(live).toMatchObject({ visitors: 1, live: 1, interval: 60 })
    const after = await t.request('POST', '/api/presence', { visitor: randomUUID(), body: {} })
    expect(after.json).toMatchObject({ visitors: 1, live: 1 })
  })

  it('ignores bots: they get the counters but leave no trace', async () => {
    await clearTallies()
    const id = randomUUID()
    const res = await t.request('POST', '/api/presence', {
      visitor: id,
      body: {},
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' },
    })
    expect(res.status).toBe(200)
    expect(await tallies('visitor')).toBe(0)
    const { rowCount } = await t.db.query('SELECT 1 FROM visitors WHERE id = $1', [id])
    expect(rowCount).toBe(0)
  })

  it('counts views once per browser per day, only for published prompts, only from counted browsers', async () => {
    const published = await t.publish()
    await clearTallies()
    const id = await t.visitor()
    t.advance(25 * SECOND)
    await t.request('POST', '/api/presence', { visitor: id, body: { viewed: [published, published, 'AAAAAAAAAA'] } })
    expect(await tallies('view', published)).toBe(1)
    expect(await tallies('view')).toBe(1)

    t.advance(25 * SECOND)
    await t.request('POST', '/api/presence', { visitor: id, body: { viewed: [published] } })
    expect(await tallies('view', published)).toBe(1)

    // A heartbeat sooner than 20 seconds after the last one (a tab closing just after another tab's heartbeat)
    // leaves presence alone, but the views it carries still count.
    const other = await t.visitor()
    const seen = await lastSeen(other)
    t.advance(5 * SECOND)
    await t.request('POST', '/api/presence', { visitor: other, body: { viewed: [published] } })
    expect(await tallies('view', published)).toBe(2)
    expect(await lastSeen(other)).toBe(seen)

    // Browsers over the per-IP limit aren't counted, and neither are their views.
    const crowded = '198.51.100.70'
    for (let i = 0; i < 60; i++) await t.visitor(crowded)
    const uncounted = randomUUID()
    await t.request('POST', '/api/presence', { visitor: uncounted, ip: crowded, body: { viewed: [published] } })
    expect(await tallies('view', published)).toBe(2)
  })

  it('counts a browser once, however often it comes back', async () => {
    await clearTallies()
    const id = randomUUID()
    for (const gap of [0, 30 * SECOND, HOUR, 7 * DAY]) {
      t.advance(gap)
      expect((await t.request('POST', '/api/presence', { visitor: id, body: {} })).status).toBe(200)
    }
    expect(await tallies('visitor')).toBe(1)
    const { rows } = await t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM visitors WHERE id = $1', [id])
    expect(rows[0]!.n).toBe(1)
  })

  it('writes nothing for heartbeats closer together than 20 seconds (reloads, more tabs)', async () => {
    const id = await t.visitor()
    const before = await engagementState(id)
    for (let i = 0; i < 6; i++) {
      t.advance(3 * SECOND)
      expect((await t.request('POST', '/api/presence', { visitor: id, body: { viewed: [] } })).status).toBe(200)
    }
    expect(await engagementState(id)).toBe(before)
    // The next one after the gap keeps the browser live.
    t.advance(3 * SECOND)
    await t.request('POST', '/api/presence', { visitor: id, body: {} })
    expect(await lastSeen(id)).toBe(t.now().getTime())
  })

  it("registers the project's smoke test but never counts it: not a visitor, not live, no views, no copies", async () => {
    const published = await t.publish()
    await clearTallies()
    const id = randomUUID()
    const headers = { 'user-agent': SMOKE_UA }
    const beat = await t.request('POST', '/api/presence', { visitor: id, body: { viewed: [published] }, headers })
    expect(beat.status).toBe(200)
    expect(heartbeatResponse.parse(beat.json).next).toBeGreaterThan(0)
    expect(await tallies('visitor')).toBe(0)
    expect(await tallies('view')).toBe(0)
    const { rows } = await t.db.query<{ counted: boolean }>('SELECT counted FROM visitors WHERE id = $1', [id])
    expect(rows).toEqual([{ counted: false }])
    expect(await lastSeen(id)).toBeNull()

    // Known to the server, so the routes that need a registered browser can be tried.
    expect((await t.request('PUT', `/api/prompts/${published}/like`, { visitor: id, headers })).json).toEqual({
      liked: true,
    })
    expect((await t.request('POST', `/api/prompts/${published}/copy`, { visitor: id, headers })).json).toEqual({
      counted: false,
    })
    expect(await tallies('copy')).toBe(0)
  })

  it('caps views per heartbeat', async () => {
    const viewed = Array.from({ length: 21 }, (_, i) => `A${String(i).padStart(9, '0')}`)
    const res = await t.request('POST', '/api/presence', { visitor: randomUUID(), body: { viewed } })
    expect(res.status).toBe(400)
    expect(res.json.error.fields.viewed).toBeTruthy()
  })

  it('stops counting new browsers from one IP after 60 an hour (they can still browse)', async () => {
    await clearTallies()
    const ip = '198.51.100.60'
    for (let i = 0; i < 61; i++) {
      const res = await t.request('POST', '/api/presence', { visitor: randomUUID(), ip, body: {} })
      expect(res.status).toBe(200)
    }
    expect(await tallies('visitor')).toBe(60)
  })

  it('requires a valid visitor ID', async () => {
    expect((await t.request('POST', '/api/presence', { body: {} })).status).toBe(400)
    expect((await t.request('POST', '/api/presence', { visitor: 'not-a-uuid', body: {} })).json.error.code).toBe(
      'bad_request',
    )
  })
})

describe('likes', () => {
  let promptId: string
  beforeAll(async () => {
    promptId = await t.publish()
  })

  it('refuses browsers that never checked in', async () => {
    const res = await t.request('PUT', `/api/prompts/${promptId}/like`, { visitor: randomUUID() })
    expect(res.status).toBe(403)
    expect(res.json.error.code).toBe('unknown_visitor')
  })

  it('refuses prompts that are not published', async () => {
    const visitor = await t.visitor()
    expect((await t.request('PUT', '/api/prompts/ZZZZZZZZZZ/like', { visitor })).status).toBe(404)
    expect((await t.request('PUT', '/api/prompts/bad-id/like', { visitor })).status).toBe(404)
  })

  it('counts one like per browser, and an unlike takes it back', async () => {
    await clearTallies()
    const visitor = await t.visitor('192.0.2.10')
    const like = () => t.request('PUT', `/api/prompts/${promptId}/like`, { visitor, ip: '192.0.2.10' })
    expect((await like()).json).toEqual({ liked: true })
    expect((await like()).json).toEqual({ liked: true })
    expect(await tallies('like', promptId)).toBe(1)

    const unlike = () => t.request('DELETE', `/api/prompts/${promptId}/like`, { visitor, ip: '192.0.2.10' })
    expect((await unlike()).json).toEqual({ liked: false })
    expect((await unlike()).json).toEqual({ liked: false })
    expect(await tallies('like', promptId)).toBe(0)
  })

  it('saves but does not count more than 5 likes on one prompt from one IP a day', async () => {
    await clearTallies()
    const ip = '192.0.2.55'
    for (let i = 0; i < 7; i++) {
      const visitor = await t.visitor(ip)
      expect((await t.request('PUT', `/api/prompts/${promptId}/like`, { visitor, ip })).status).toBe(200)
    }
    expect(await tallies('like', promptId)).toBe(5)
    const { rows } = await t.db.query<{ total: number; counted: number }>(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE counted)::int AS counted FROM likes WHERE prompt_id = $1`,
      [promptId],
    )
    expect(rows[0]).toEqual({ total: 7, counted: 5 })
  })

  it('limits a browser to 30 likes a minute', async () => {
    const visitor = await t.visitor('192.0.2.99')
    const statuses: number[] = []
    for (let i = 0; i < 31; i++) {
      const method = i % 2 ? 'DELETE' : 'PUT'
      statuses.push((await t.request(method, `/api/prompts/${promptId}/like`, { visitor, ip: '192.0.2.99' })).status)
    }
    expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true)
    expect(statuses[30]).toBe(429)
    t.advance(2 * MINUTE)
    expect((await t.request('PUT', `/api/prompts/${promptId}/like`, { visitor, ip: '192.0.2.99' })).status).toBe(200)
  })

  it('counts 100 simultaneous likes from 100 browsers as 100, and 100 from one browser as 1', async () => {
    const id = await t.publish()
    const visitors = await Promise.all(
      Array.from({ length: 100 }, async (_, i) => ({ id: await t.visitor(`10.1.${i}.1`), ip: `10.1.${i}.1` })),
    )
    await clearTallies()
    const many = await Promise.all(
      visitors.map((v) => t.request('PUT', `/api/prompts/${id}/like`, { visitor: v.id, ip: v.ip })),
    )
    expect(many.every((r) => r.status === 200)).toBe(true)
    expect(await tallies('like', id)).toBe(100)

    const solo = await t.publish()
    const one = visitors[0]!
    const same = await Promise.all(
      Array.from({ length: 100 }, () => t.request('PUT', `/api/prompts/${solo}/like`, { visitor: one.id, ip: one.ip })),
    )
    expect(same.every((r) => r.status === 200 || r.status === 429)).toBe(true)
    expect(await tallies('like', solo)).toBe(1)
    const { rows } = await t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM likes WHERE prompt_id = $1', [
      solo,
    ])
    expect(rows[0]!.n).toBe(1)
  }, 60_000)
})

describe('copies', () => {
  it('counts a copy once per browser per day', async () => {
    const id = await t.publish()
    await clearTallies()
    const visitor = await t.visitor()
    expect((await t.request('POST', `/api/prompts/${id}/copy`, { visitor })).json).toEqual({ counted: true })
    expect((await t.request('POST', `/api/prompts/${id}/copy`, { visitor })).json).toEqual({ counted: false })
    expect(await tallies('copy', id)).toBe(1)
    t.advance(24 * 60 * MINUTE)
    expect((await t.request('POST', `/api/prompts/${id}/copy`, { visitor })).json).toEqual({ counted: true })
    expect(await tallies('copy', id)).toBe(2)
  })
})

describe('reports', () => {
  let promptId: string
  beforeAll(async () => {
    promptId = await t.publish()
  })

  it('accepts one report per browser per prompt', async () => {
    const visitor = await t.visitor()
    const body = { promptId, reason: 'Spam or self-promotion', note: 'Links to a paid course' }
    expect((await t.request('POST', '/api/reports', { visitor, body })).status).toBe(200)
    const again = await t.request('POST', '/api/reports', { visitor, body })
    expect(again.status).toBe(409)
  })

  it('validates the reason and refuses unknown browsers', async () => {
    const visitor = await t.visitor()
    const bad = await t.request('POST', '/api/reports', { visitor, body: { promptId, reason: 'Because' } })
    expect(bad.status).toBe(400)
    expect(bad.json.error.fields.reason).toBe('Pick a reason')
    const unknown = await t.request('POST', '/api/reports', {
      visitor: randomUUID(),
      body: { promptId, reason: 'Something else' },
    })
    expect(unknown.json.error.code).toBe('unknown_visitor')
  })

  it('allows 5 reports a day per browser', async () => {
    const visitor = await t.visitor()
    const ids = [promptId]
    for (let i = 0; i < 5; i++) ids.push(await t.publish())
    const statuses = []
    for (const id of ids) {
      statuses.push(
        (await t.request('POST', '/api/reports', { visitor, body: { promptId: id, reason: 'Something else' } })).status,
      )
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429])
  })
})

describe('request guards', () => {
  it('refuses cross-site requests', async () => {
    const visitor = await t.visitor()
    const res = await t.request('POST', '/api/presence', {
      visitor,
      body: {},
      headers: { 'sec-fetch-site': 'cross-site' },
    })
    expect(res.status).toBe(403)
  })

  it('refuses bodies over 64 KB, bad JSON and non-JSON bodies', async () => {
    const visitor = await t.visitor()
    const big = await t.request('POST', '/api/reports', {
      visitor,
      body: { promptId: 'AAAAAAAAAA', reason: 'Something else', note: 'x'.repeat(70_000) },
    })
    expect(big.status).toBe(413)
    expect(big.json.error.code).toBe('payload_too_large')

    const res = await t.app.request('/api/presence', {
      method: 'POST',
      headers: { 'x-visitor-id': visitor, 'content-type': 'application/json' },
      body: '{nope',
    })
    expect(res.status).toBe(400)
    const text = await t.app.request('/api/presence', {
      method: 'POST',
      headers: { 'x-visitor-id': visitor, 'content-type': 'text/plain' },
      body: '{}',
    })
    expect(text.status).toBe(400)
  })

  it('returns JSON errors for unknown routes', async () => {
    const res = await t.request('GET', '/api/nothing-here')
    expect(res.status).toBe(404)
    expect(res.json.error.code).toBe('not_found')
  })

  it('answers health checks, saying where it found the IP (and ignoring a faked CloudFront header)', async () => {
    const res = await t.request('GET', '/api/health', { headers: { 'cloudfront-viewer-address': '198.51.100.1:443' } })
    expect(res.json).toMatchObject({ ok: true, surface: 'all', ipSource: 'socket' })
  })
})

describe('behind CloudFront', () => {
  let cdn: TestApp
  beforeAll(async () => {
    cdn = await createTestApp({ ORIGIN_VERIFY_SECRET: 'from-cloudfront' })
  })
  afterAll(async () => {
    await cdn.close()
  })

  it('refuses requests without the origin header', async () => {
    expect((await cdn.request('GET', '/api/health')).status).toBe(403)
    const ok = await cdn.request('GET', '/api/health', {
      headers: { 'x-origin-verify': 'from-cloudfront', 'cloudfront-viewer-address': '198.51.100.1:443' },
    })
    expect(ok.status).toBe(200)
    expect(ok.json.ipSource).toBe('cloudfront-viewer-address')
  })

  it("uses CloudFront's viewer address for per-IP limits", async () => {
    const headers = { 'x-origin-verify': 'from-cloudfront', 'cloudfront-viewer-address': '198.51.100.7:51234' }
    const visitor = randomUUID()
    await cdn.request('POST', '/api/presence', { visitor, body: {}, headers })
    const { rows } = await cdn.db.query<{ key: string }>(`SELECT key FROM rate_counters WHERE key LIKE 'nv:h:%'`)
    expect(rows.length).toBe(1)
    // A different connection address, but the same viewer address: the same IP for the limits.
    await cdn.request('POST', '/api/presence', { visitor: randomUUID(), body: {}, headers, ip: '203.0.113.99' })
    const after = await cdn.db.query<{ count: number }>(`SELECT count FROM rate_counters WHERE key LIKE 'nv:h:%'`)
    expect(after.rows.map((r) => r.count)).toEqual([2])
  })
})

it.runIf(usingRealPostgres)('runs on real PostgreSQL', () => {
  expect(t.db.kind).toBe('postgres')
})
