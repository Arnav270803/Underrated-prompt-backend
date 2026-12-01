import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { heartbeatResponse } from '../src/contract/schemas'
import { TEST_CLIENT_TOKEN } from '../src/core/ip'
import { DAY, HOUR, MINUTE, SECOND, utcDay } from '../src/core/time'
import { recordEvents } from '../src/db/sql/engagement'
import { countTallies, refreshLive } from '../src/db/sql/publishing'
import { BROWSER_UA, createTestApp, promptInput, type TestApp } from './helpers/app'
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

/** Impressions or uses waiting to be counted (of one prompt, or all). */
async function waiting(kind: 'impression' | 'used', promptId?: string): Promise<number> {
  const { rows } = await t.db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM tally_batches b CROSS JOIN LATERAL unnest(b.prompt_ids) AS p(id)
     WHERE b.kind = $1 AND ($2::text IS NULL OR p.id = $2)`,
    [kind, promptId ?? null],
  )
  return rows[0]!.n
}

async function clearTallies() {
  await t.db.query('DELETE FROM tallies')
  await t.db.query('DELETE FROM tally_batches')
}

/** The Visitors total. (test/visitors.test.ts has everything about it.) */
async function visitors(): Promise<number> {
  const { rows } = await t.db.query<{ n: number }>('SELECT unique_visitors AS n FROM site_stats')
  return rows[0]!.n
}

/** Rows a browser has in the "already counted today" table, and everything waiting. */
async function metricRows(visitorId: string) {
  const { rows } = await t.db.query<{ marks: number; batches: number }>(
    `SELECT (SELECT count(*) FROM counted_today WHERE visitor_id = $1)::int AS marks,
            (SELECT count(*) FROM tally_batches)::int AS batches`,
    [visitorId],
  )
  return rows[0]!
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
       'total', (SELECT unique_visitors FROM site_stats),
       'tallies', (SELECT count(*) FROM tallies),
       'batches', (SELECT count(*) FROM tally_batches),
       'rate', (SELECT COALESCE(sum(count), 0) FROM rate_counters),
       'copied', (SELECT count(*) FROM seen_today),
       'counted', (SELECT json_agg(json_build_array(c.xmin::text, c.seen, c.used)) FROM counted_today c WHERE visitor_id = $1)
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
    const first = await t.request('POST', '/api/presence', { visitor: id, body: { seen: [], used: [] } })
    expect(first.status).toBe(200)
    // Counted already (Live waits for the publisher).
    expect(heartbeatResponse.parse(first.json)).toEqual({ visitors: 1, live: 1, next: 60 })
    expect(first.headers.get('cache-control')).toBe('no-store')

    t.advance(30 * SECOND)
    const second = await t.request('POST', '/api/presence', { visitor: id, body: {} })
    expect(second.json).toMatchObject({ visitors: 1 })

    // The publisher has nothing to add: nobody is waiting to be counted.
    expect(await countTallies(t.db, t.now())).toEqual({ tallies: 0, prompts: 0 })
    const live = await refreshLive(t.db, t.now())
    expect(live).toMatchObject({ visitors: 1, live: 1, interval: 60 })
    const after = await t.request('POST', '/api/presence', { visitor: randomUUID(), body: {} })
    expect(after.json).toMatchObject({ visitors: 2, live: 1 })
  })

  it('ignores bots: they get the counters but leave no trace', async () => {
    const before = await visitors()
    const id = randomUUID()
    const res = await t.request('POST', '/api/presence', {
      visitor: id,
      body: {},
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' },
    })
    expect(res.status).toBe(200)
    expect(heartbeatResponse.parse(res.json).visitors).toBe(before)
    expect(await visitors()).toBe(before)
    const { rowCount } = await t.db.query('SELECT 1 FROM visitors WHERE id = $1', [id])
    expect(rowCount).toBe(0)
  })

  it('counts a browser once, however often it comes back', async () => {
    const before = await visitors()
    const id = randomUUID()
    for (const gap of [0, 30 * SECOND, HOUR, 7 * DAY]) {
      t.advance(gap)
      expect((await t.request('POST', '/api/presence', { visitor: id, body: {} })).status).toBe(200)
    }
    expect(await visitors()).toBe(before + 1)
    const { rows } = await t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM visitors WHERE id = $1', [id])
    expect(rows[0]!.n).toBe(1)
  })

  it('writes nothing for heartbeats closer together than 20 seconds (reloads, more tabs)', async () => {
    const id = await t.visitor()
    const before = await engagementState(id)
    for (let i = 0; i < 6; i++) {
      t.advance(3 * SECOND)
      expect((await t.request('POST', '/api/presence', { visitor: id, body: { seen: [] } })).status).toBe(200)
    }
    expect(await engagementState(id)).toBe(before)
    // The next one after the gap keeps the browser live.
    t.advance(3 * SECOND)
    await t.request('POST', '/api/presence', { visitor: id, body: {} })
    expect(await lastSeen(id)).toBe(t.now().getTime())
  })

  it("registers the project's smoke test but never counts it: no visitor, not live, no impressions, uses or copies", async () => {
    const published = await t.publish()
    await clearTallies()
    const before = await visitors()
    const id = randomUUID()
    const headers = { 'user-agent': SMOKE_UA }
    const did = { seen: [published], used: [published] }
    const beat = await t.request('POST', '/api/presence', { visitor: id, body: did, headers })
    expect(beat.status).toBe(200)
    expect(heartbeatResponse.parse(beat.json).next).toBeGreaterThan(0)
    const beacon = { ...did, visitorId: id, leaving: true }
    expect((await t.request('POST', '/api/presence', { body: beacon, headers })).status).toBe(204)
    expect(await visitors()).toBe(before)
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
    expect(await metricRows(id)).toEqual({ marks: 0, batches: 0 })
  })

  it('stops counting new browsers from one IP after 60 an hour (they can still browse)', async () => {
    const before = await visitors()
    const ip = '198.51.100.60'
    for (let i = 0; i < 61; i++) {
      const res = await t.request('POST', '/api/presence', { visitor: randomUUID(), ip, body: {} })
      expect(res.status).toBe(200)
    }
    expect(await visitors()).toBe(before + 60)
  })

  it('requires a valid visitor ID', async () => {
    expect((await t.request('POST', '/api/presence', { body: {} })).status).toBe(400)
    expect((await t.request('POST', '/api/presence', { visitor: 'not-a-uuid', body: {} })).json.error.code).toBe(
      'bad_request',
    )
  })
})

describe('impressions and uses', () => {
  let a: string
  let b: string
  beforeAll(async () => {
    a = await t.publish()
    b = await t.publish()
  })

  const report = (visitor: string, body: unknown, options: { headers?: Record<string, string>; ip?: string } = {}) =>
    t.request('POST', '/api/presence', { visitor, body, ...options })

  it('counts an impression once per browser per prompt per day, and again the next day', async () => {
    await clearTallies()
    const id = await t.visitor()
    await report(id, { seen: [a, a] })
    expect(await waiting('impression', a)).toBe(1)
    // The same card again later that day, along with a new one: only the new one counts.
    t.advance(HOUR)
    await report(id, { seen: [b, a] })
    expect([await waiting('impression', a), await waiting('impression', b)]).toEqual([1, 1])

    t.advance(DAY)
    await report(id, { seen: [a] })
    await report(id, { seen: [a] })
    expect([await waiting('impression', a), await waiting('impression', b)]).toEqual([2, 1])
    expect(await waiting('used')).toBe(0)
  })

  it('counts different browsers separately', async () => {
    await clearTallies()
    for (let i = 0; i < 3; i++) await report(await t.visitor(), { seen: [a], used: [b] })
    expect(await waiting('impression', a)).toBe(3)
    expect(await waiting('used', b)).toBe(3)
  })

  it('counts a use once per browser per prompt per day, whichever way it was used', async () => {
    await clearTallies()
    const opener = await t.visitor()
    const copy = (visitor: string, id: string) => t.request('POST', `/api/prompts/${id}/copy`, { visitor })
    // Opened, then copied.
    await report(opener, { used: [a] })
    expect((await copy(opener, a)).json).toEqual({ counted: true })
    // Copied from the card, then opened (twice).
    expect((await copy(opener, b)).json).toEqual({ counted: true })
    await report(opener, { used: [b, b] })
    await report(opener, { used: [b] })
    expect([await waiting('used', a), await waiting('used', b)]).toEqual([1, 1])
    expect([await tallies('copy', a), await tallies('copy', b)]).toEqual([1, 1])
    // Seeing a card is not using it, and the other way round.
    await report(opener, { seen: [a] })
    expect([await waiting('used', a), await waiting('impression', a), await waiting('impression', b)]).toEqual([
      1, 1, 0,
    ])

    // The next day each counts once more, again whichever way.
    t.advance(DAY)
    await copy(opener, a)
    await report(opener, { used: [a] })
    expect(await waiting('used', a)).toBe(2)
  })

  it('counts published prompts only', async () => {
    const pending = await t.request('POST', '/api/prompts', {
      token: await t.creator('waiting.maker'),
      body: promptInput(),
    })
    expect(pending.json.status).toBe('pending')
    await clearTallies()
    const id = await t.visitor()
    await report(id, { seen: [pending.json.id, 'AAAAAAAAAA'], used: ['AAAAAAAAAA', pending.json.id] })
    expect(await metricRows(id)).toEqual({ marks: 0, batches: 0 })
    await report(id, { seen: ['AAAAAAAAAA', a] })
    expect(await waiting('impression')).toBe(1)
  })

  it('ignores bots, whatever they send', async () => {
    await clearTallies()
    for (const agent of ['Mozilla/5.0 (compatible; Googlebot/2.1)', 'Mozilla/5.0 HeadlessChrome/142.0', '']) {
      const id = randomUUID()
      const headers = { 'user-agent': agent }
      expect((await report(id, { seen: [a], used: [a] }, { headers })).status).toBe(200)
      const beacon = { seen: [a], used: [a], visitorId: id, leaving: true }
      expect((await t.request('POST', '/api/presence', { body: beacon, headers })).status).toBe(204)
      expect(await metricRows(id), agent).toEqual({ marks: 0, batches: 0 })
      expect((await t.db.query('SELECT 1 FROM visitors WHERE id = $1', [id])).rowCount).toBe(0)
    }
  })

  it('ignores browsers over the per-IP limit (made-up IDs), also when they copy', async () => {
    const crowded = '198.51.100.70'
    for (let i = 0; i < 60; i++) await t.visitor(crowded)
    const uncounted = randomUUID()
    await clearTallies()
    await report(uncounted, { seen: [a], used: [a] }, { ip: crowded })
    const copied = await t.request('POST', `/api/prompts/${b}/copy`, { visitor: uncounted, ip: crowded })
    expect(copied.json).toEqual({ counted: true })
    expect(await metricRows(uncounted)).toEqual({ marks: 0, batches: 0 })
  })

  it('takes at most 50 in one request, and only well-formed IDs', async () => {
    const made = (n: number) => Array.from({ length: n }, (_, i) => `A${String(i).padStart(9, '0')}`)
    const id = await t.visitor()
    await clearTallies()
    expect((await report(id, { seen: [...made(48), a], used: [a] })).status).toBe(200)
    expect(await waiting('impression')).toBe(1)
    for (const body of [
      { seen: made(51) },
      { used: made(51) },
      { viewed: made(51) },
      { seen: made(30), used: made(21) },
      { seen: made(20), used: made(20), viewed: made(11) },
      { seen: ['not-an-id!'] },
      { seen: a },
    ]) {
      const res = await report(id, body)
      expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(400)
      expect(Object.keys(res.json.error.fields)).toHaveLength(1)
    }
    expect(await waiting('impression')).toBe(1)
  })

  it('writes one row per browser per day and one waiting row per kind, however big the batch', async () => {
    const many: string[] = []
    for (let i = 0; i < 12; i++) many.push(await t.publish())
    await clearTallies()
    const id = await t.visitor()
    await report(id, { seen: many, used: many.slice(0, 3) })
    expect(await metricRows(id)).toEqual({ marks: 1, batches: 2 })
    // Later batches add to the same row.
    t.advance(HOUR)
    await report(id, { seen: [a, many[0]!], used: [a] })
    expect(await metricRows(id)).toEqual({ marks: 1, batches: 4 })
    expect(await waiting('impression')).toBe(13)
    // Each prompt is in it once: 4 bytes an item.
    const { rows } = await t.db.query<{ seen: number; used: number }>(
      'SELECT cardinality(seen) AS seen, cardinality(used) AS used FROM counted_today WHERE visitor_id = $1',
      [id],
    )
    expect(rows).toEqual([{ seen: 13, used: 4 }])
    // Nothing new in it: nothing is written, not even the row again.
    const before = await engagementState(id)
    t.advance(5 * SECOND)
    await report(id, { seen: [...many, a], used: [a, ...many.slice(0, 3)] })
    expect(await engagementState(id)).toBe(before)
  })

  it('counts simultaneous reports of the same thing from one browser once', async () => {
    await clearTallies()
    const id = await t.visitor()
    const replies = await Promise.all([
      ...Array.from({ length: 12 }, () => report(id, { seen: [a, b], used: [a] })),
      ...Array.from({ length: 4 }, () => t.request('POST', `/api/prompts/${a}/copy`, { visitor: id })),
    ])
    expect(replies.every((r) => r.status === 200)).toBe(true)
    expect([await waiting('impression', a), await waiting('impression', b), await waiting('used', a)]).toEqual([
      1, 1, 1,
    ])
  })

  it('stops counting a browser at its daily limit', async () => {
    await clearTallies()
    const id = await t.visitor()
    const day = utcDay(t.now())
    const record = (seen: string[], used: string[] = []) => recordEvents(t.db, day, id, { seen, used }, t.now(), 2)
    expect(await record([a], [a])).toEqual({ seen: 1, used: 1 })
    expect(await record([b])).toEqual({ seen: 0, used: 0 })
    expect(await waiting('impression')).toBe(1)
  })

  it('leaves presence alone when a report comes too soon, but still counts it', async () => {
    await clearTallies()
    const id = await t.visitor()
    const before = await lastSeen(id)
    t.advance(5 * SECOND)
    await report(id, { seen: [a] })
    expect(await waiting('impression', a)).toBe(1)
    expect(await lastSeen(id)).toBe(before)
  })

  it('counts what tabs from before this change send (views) as uses', async () => {
    await clearTallies()
    const id = await t.visitor()
    await report(id, { viewed: [a] })
    await report(id, { used: [a] })
    expect([await waiting('used', a), await waiting('impression', a)]).toEqual([1, 0])
  })

  describe('from a page that is hidden or closing (a beacon)', () => {
    it('takes the browser from the body, replies with nothing and does not make it live', async () => {
      await clearTallies()
      const id = await t.visitor()
      const before = await lastSeen(id)
      t.advance(HOUR)
      const res = await t.request('POST', '/api/presence', {
        body: { seen: [a], used: [b], visitorId: id, leaving: true },
      })
      expect([res.status, res.json]).toEqual([204, null])
      expect([await waiting('impression', a), await waiting('used', b)]).toEqual([1, 1])
      expect(await lastSeen(id)).toBe(before)
      // Counted already, so a heartbeat reporting the same adds nothing.
      await report(id, { seen: [a], used: [b] })
      expect([await waiting('impression', a), await waiting('used', b)]).toEqual([1, 1])
    })

    it('does nothing without anything to report', async () => {
      const id = randomUUID()
      const res = await t.request('POST', '/api/presence', { body: { visitorId: id, leaving: true } })
      expect(res.status).toBe(204)
      expect((await t.db.query('SELECT 1 FROM visitors WHERE id = $1', [id])).rowCount).toBe(0)
    })

    it('needs a valid visitor ID, and the header goes first', async () => {
      const body = { seen: [a], leaving: true }
      expect((await t.request('POST', '/api/presence', { body })).json.error.code).toBe('bad_request')
      const bad = await t.request('POST', '/api/presence', { body: { ...body, visitorId: 'nope' } })
      expect(bad.status).toBe(400)
      await clearTallies()
      const id = await t.visitor()
      const other = await t.visitor()
      await report(id, { ...body, visitorId: other })
      expect((await metricRows(id)).marks).toBe(1)
      expect((await metricRows(other)).marks).toBe(0)
    })

    it('is refused from other sites, and unless it is JSON', async () => {
      const id = await t.visitor()
      const body = { seen: [a], visitorId: id, leaving: true }
      const crossSite = await t.request('POST', '/api/presence', { body, headers: { 'sec-fetch-site': 'cross-site' } })
      expect(crossSite.status).toBe(403)
      // These content types need no CORS preflight, so another site could send them.
      for (const type of ['text/plain', 'text/plain; x=application/json', 'application/x-www-form-urlencoded']) {
        const res = await t.app.request('/api/presence', {
          method: 'POST',
          headers: { 'content-type': type, 'user-agent': BROWSER_UA },
          body: JSON.stringify(body),
        })
        expect(res.status, type).toBe(400)
      }
      const charset = await t.app.request('/api/presence', {
        method: 'POST',
        headers: { 'content-type': 'Application/JSON; charset=utf-8', 'user-agent': BROWSER_UA },
        body: JSON.stringify(body),
      })
      expect(charset.status).toBe(204)
    })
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

  it('answers at every address of the site, and lets no page of another address in', async () => {
    const headers = { 'x-origin-verify': 'from-cloudfront', 'cloudfront-viewer-address': '198.51.100.8:443' }
    for (const origin of ['https://www.example.com', 'https://example.com', 'https://d111111abcdef8.cloudfront.net']) {
      // A page calls the API at its own address, whichever that is: there is no list of addresses to keep.
      const own = { ...headers, origin, 'sec-fetch-site': 'same-origin' }
      const beat = await cdn.request('POST', '/api/presence', { visitor: randomUUID(), body: {}, headers: own })
      expect(beat.status, origin).toBe(200)
      // From one address to another, the browser asks first (a CORS preflight), and gets no permission.
      const asks = {
        ...headers,
        origin,
        'sec-fetch-site': 'same-site', // what www.example.com and example.com are to each other
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,x-visitor-id',
      }
      const preflight = await cdn.request('OPTIONS', '/api/presence', { headers: asks })
      expect(preflight.status, origin).toBe(404)
      for (const reply of [beat, preflight]) expect(reply.headers.get('access-control-allow-origin'), origin).toBeNull()
    }
  })
})

it.runIf(usingRealPostgres)('runs on real PostgreSQL', () => {
  expect(t.db.kind).toBe('postgres')
})
