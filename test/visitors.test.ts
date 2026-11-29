/** Unique visitors: every browser counts once, ever (docs/ARCHITECTURE.md §4.6). */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { handle } from '@hono/aws-lambda'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FILE_PATHS, siteStatsFileSchema } from '../src/contract/files'
import { heartbeatResponse } from '../src/contract/schemas'
import { VISITOR_COOKIE } from '../src/contract/visitor'
import { TEST_CLIENT_TOKEN } from '../src/core/ip'
import { PRESENCE, RATE_LIMITS } from '../src/core/limits'
import { DAY, HOUR, MINUTE, SECOND } from '../src/core/time'
import { reconcileVisitors, refreshLive } from '../src/db/sql/publishing'
import { runPublisher } from '../src/publisher/run'
import { BROWSER_UA, createTestApp, type RequestOptions, type TestApp } from './helpers/app'
import { usingRealPostgres } from './helpers/db'

let t: TestApp
let prompt: string

beforeAll(async () => {
  t = await createTestApp()
  prompt = await t.publish()
  // Opening a connection takes longer than a heartbeat. With all of them open, requests sent together really overlap.
  if (usingRealPostgres) await Promise.all(Array.from({ length: 20 }, () => t.db.query('SELECT pg_sleep(0.2)')))
})
afterAll(async () => {
  await t.close()
})
beforeEach(async () => {
  // Everyone is gone, so Live starts from nobody. The total goes on: it is the point.
  await t.db.query('DELETE FROM presence')
  await t.db.query('DELETE FROM rate_counters')
})

const heartbeat = (visitor: string, options: Omit<RequestOptions, 'visitor'> = {}) =>
  t.request('POST', '/api/presence', { body: {}, ...options, visitor })

/** The maintained total, and what it must always equal: the rows that are in it. */
async function totals(): Promise<{ total: number; rows: number }> {
  const { rows } = await t.db.query<{ total: number; rows: number }>(
    `SELECT unique_visitors AS total, (SELECT count(*) FROM visitors WHERE counted_at IS NOT NULL) AS rows
     FROM site_stats WHERE id = 1`,
  )
  return rows[0]!
}

async function total(): Promise<number> {
  const both = await totals()
  expect(both.total).toBe(both.rows)
  return both.total
}

async function rowOf(id: string) {
  const { rows } = await t.db.query<{ first_seen: Date; counted: boolean; counted_at: Date | null; version: string }>(
    'SELECT first_seen, counted, counted_at, xmin::text AS version FROM visitors WHERE id = $1',
    [id],
  )
  return rows
}

/** Everything the all-time count could leave behind: rows of any table, whoever they are for. */
async function tableSizes() {
  const { rows } = await t.db.query<Record<string, number>>(
    `SELECT (SELECT count(*) FROM visitors)::int AS visitors, (SELECT count(*) FROM presence)::int AS presence,
            (SELECT count(*) FROM tallies)::int AS tallies, (SELECT count(*) FROM tally_batches)::int AS batches,
            (SELECT count(*) FROM rate_counters)::int AS rate`,
  )
  return rows[0]!
}

describe('the total', () => {
  it('goes up by 1 on the first visit from a browser, and the reply already says so', async () => {
    const before = await total()
    const id = randomUUID()
    const first = await heartbeat(id)
    expect(first.status).toBe(200)
    expect(heartbeatResponse.parse(first.json).visitors).toBe(before + 1)
    expect(await total()).toBe(before + 1)
    expect(await rowOf(id)).toMatchObject([{ first_seen: t.now(), counted: true, counted_at: t.now() }])
  })

  it('never goes up for that browser again: refreshes, tabs, reopening the site hours, weeks or a year later', async () => {
    const id = randomUUID()
    await heartbeat(id)
    const after = await total()
    const [row] = await rowOf(id)
    for (const gap of [0, SECOND, 5 * SECOND, 20 * SECOND, MINUTE, 2 * HOUR, DAY, 7 * DAY, 30 * DAY, 400 * DAY]) {
      t.advance(gap)
      // From home, from work, on another network: the browser is the same.
      const reply = await heartbeat(id, { ip: `198.51.100.${gap % 250}` })
      expect(reply.json.visitors).toBe(after)
    }
    expect(await total()).toBe(after)
    // Its one row isn't rewritten, either: first seen stays first seen.
    expect(await rowOf(id)).toEqual([row])
  })

  it('goes up by 1 for a second browser, on the same network too', async () => {
    const before = await total()
    const [mine, theirs] = [randomUUID(), randomUUID()]
    await heartbeat(mine, { ip: '192.0.2.1' })
    expect((await heartbeat(theirs, { ip: '192.0.2.1' })).json.visitors).toBe(before + 2)
    // Both come and go from now on; the total stays.
    for (let i = 0; i < 4; i++) {
      t.advance(HOUR)
      await heartbeat(mine)
      await heartbeat(theirs)
    }
    expect(await total()).toBe(before + 2)
  })

  it('takes an ID in any letter case as the same browser', async () => {
    const before = await total()
    const id = randomUUID()
    await heartbeat(id)
    t.advance(MINUTE)
    await heartbeat(id.toUpperCase())
    expect(await total()).toBe(before + 1)
  })

  it('counts one browser once when its first requests arrive together (several tabs, retries, beacons)', async () => {
    for (let round = 0; round < 6; round++) {
      const before = await total()
      const id = randomUUID()
      const body = { seen: [prompt], used: [prompt] }
      const replies = await Promise.all(
        Array.from({ length: 10 }, (_, i) => [
          // (Beacons don't touch presence, so nothing makes these wait for each other.)
          t.request('POST', '/api/presence', {
            body: { ...body, visitorId: id, leaving: true },
            ip: `203.0.113.${100 + i}`,
          }),
          heartbeat(id, { ip: `203.0.113.${i}`, body: i % 2 ? body : {} }),
        ]).flat(),
      )
      expect(replies.every((r) => r.status === 200 || r.status === 204)).toBe(true)
      expect(await total()).toBe(before + 1)
      expect(await rowOf(id)).toHaveLength(1)
    }
  })

  it('counts every one of many browsers that arrive together', async () => {
    const before = await total()
    const ids = Array.from({ length: 120 }, () => randomUUID())
    const replies = await Promise.all(ids.map((id, i) => heartbeat(id, { ip: `10.2.${i}.1` })))
    expect(replies.every((r) => r.status === 200)).toBe(true)
    expect(await total()).toBe(before + 120)
    expect(Math.max(...replies.map((r) => r.json.visitors))).toBe(before + 120)
  }, 60_000)

  it('keeps one row per browser and nothing per heartbeat, page view or visit', async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID()]
    const before = await tableSizes()
    for (const id of ids) await heartbeat(id)
    const after = await tableSizes()
    expect(after.visitors).toBe(before.visitors! + 3)
    for (let visit = 0; visit < 10; visit++) {
      t.advance(HOUR)
      for (const id of ids) await heartbeat(id)
    }
    // (presence: the same three rows, stamped again.)
    expect(await tableSizes()).toEqual(after)
  })

  it('needs no sign-in, and no cookie', async () => {
    const before = await total()
    const reply = await t.app.request('/api/presence', {
      method: 'POST',
      headers: { 'user-agent': BROWSER_UA, 'x-visitor-id': randomUUID() },
    })
    expect(reply.status).toBe(200)
    expect(await total()).toBe(before + 1)
  })

  it('counts nobody without a valid ID', async () => {
    const before = await total()
    for (const visitor of ['', 'not-a-uuid', '00000000-0000-0000-0000-00000000000', `${randomUUID()}x`]) {
      expect((await heartbeat(visitor)).status).toBe(400)
    }
    expect(await total()).toBe(before)
  })

  it('leaves out bots, scripts, health checks and the smoke test', async () => {
    const before = await tableSizes()
    for (const agent of [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/142.0.0.0 Safari/537.36',
      'curl/8.15.0',
      'python-requests/2.32.4',
      'node',
      'Amazon-Route53-Health-Check-Service (ref 6f1d; report http://amzn.to/1vsZADi)',
      '',
    ]) {
      const reply = await heartbeat(randomUUID(), { headers: { 'user-agent': agent } })
      expect(reply.status, agent).toBe(200)
    }
    expect(await tableSizes()).toEqual(before)
    // The smoke test is registered (so that it can try likes and copies), but not counted and not live.
    const counted = await total()
    const id = randomUUID()
    const headers = { 'user-agent': `Mozilla/5.0 (${TEST_CLIENT_TOKEN}; smoke test) Chrome/142.0 Safari/537.36` }
    for (let i = 0; i < 2; i++) {
      t.advance(HOUR)
      await heartbeat(id, { headers })
      await heartbeat(randomUUID(), { headers, body: { temporary: true } })
    }
    expect(await total()).toBe(counted)
    expect(await rowOf(id)).toMatchObject([{ counted: false, counted_at: null }])
    expect((await tableSizes()).presence).toBe(0)
  })
})

describe('online now', () => {
  it('is how many are here at the moment, not how many ever were', async () => {
    const before = await total()
    const here = [randomUUID(), randomUUID(), randomUUID()]
    for (const id of here) await heartbeat(id)
    expect(await refreshLive(t.db, t.now())).toMatchObject({ live: 3, visitors: before + 3 })

    // One of them stays; the total keeps everyone, Live only the one.
    for (let minute = 0; minute < 4; minute++) {
      t.advance(MINUTE)
      await heartbeat(here[0]!)
    }
    expect(await refreshLive(t.db, t.now())).toMatchObject({ live: 1, visitors: before + 3 })

    // Nobody is left. The published file never says 0 (whoever reads it is here), and the total stands.
    t.advance((PRESENCE.keepRowsMinutes + 1) * MINUTE)
    expect(await refreshLive(t.db, t.now())).toMatchObject({ live: 0, visitors: before + 3 })
    await runPublisher(t.deps)
    const site = JSON.parse(await readFile(join(t.root, 'public', FILE_PATHS.siteStats), 'utf8'))
    expect(siteStatsFileSchema.parse(site)).toMatchObject({ live: 1, visitors: before + 3 })

    // Back again: live, and no more of a visitor than before.
    const back = await heartbeat(here[1]!)
    expect(back.json.visitors).toBe(before + 3)
    expect(await refreshLive(t.db, t.now())).toMatchObject({ live: 1, visitors: before + 3 })
  })

  it('counts a browser once however many heartbeats it sends', async () => {
    const id = randomUUID()
    for (let i = 0; i < 10; i++) {
      await heartbeat(id)
      t.advance(21 * SECOND)
    }
    expect((await refreshLive(t.db, t.now())).live).toBe(1)
  })
})

describe('a browser that keeps no ID (localStorage and cookies both blocked)', () => {
  /** What one load of a page in such a browser does: a new ID, a heartbeat, and a beacon when it goes away. */
  const open = async (body: Record<string, unknown> = {}) => {
    const visitor = randomUUID()
    const reply = await heartbeat(visitor, { body: { ...body, temporary: true } })
    expect(reply.status).toBe(200)
    return { visitor, reply }
  }
  const close = (visitor: string) =>
    t.request('POST', '/api/presence', { body: { visitorId: visitor, leaving: true, temporary: true } })

  it('is live, but never adds to the total, however often it refreshes or comes back', async () => {
    const before = await total()
    const rows = (await tableSizes()).visitors
    for (let load = 0; load < 10; load++) {
      const { visitor, reply } = await open()
      expect(reply.json.visitors).toBe(before)
      // Refreshing isn't one more person here, either.
      expect((await refreshLive(t.db, t.now())).live).toBe(1)
      expect((await close(visitor)).status).toBe(204)
      t.advance(5 * SECOND)
    }
    expect((await refreshLive(t.db, t.now())).live).toBe(0)
    expect(await total()).toBe(before)
    expect((await tableSizes()).visitors).toBe(rows)
  })

  it('stays live while its page is open', async () => {
    const { visitor } = await open()
    for (let minute = 0; minute < 5; minute++) {
      t.advance(MINUTE)
      await heartbeat(visitor, { body: { temporary: true } })
    }
    expect((await refreshLive(t.db, t.now())).live).toBe(1)
    expect(await rowOf(visitor)).toEqual([])
  })

  it('has no impressions or uses: every load would be one more person', async () => {
    const before = await tableSizes()
    const { visitor } = await open({ seen: [prompt], used: [prompt] })
    await t.request('POST', '/api/presence', {
      body: { seen: [prompt], used: [prompt], visitorId: visitor, leaving: true, temporary: true },
    })
    expect(await tableSizes()).toEqual(before)
  })

  it('can like, copy and report while its page is open, and not from an ID nobody heard of', async () => {
    const { visitor } = await open()
    expect((await t.request('PUT', `/api/prompts/${prompt}/like`, { visitor })).json).toEqual({ liked: true })
    expect((await t.request('POST', `/api/prompts/${prompt}/copy`, { visitor })).json).toEqual({ counted: true })
    const body = { promptId: prompt, reason: 'Something else' }
    expect((await t.request('POST', '/api/reports', { visitor, body })).status).toBe(200)
    expect(await rowOf(visitor)).toEqual([])

    await close(visitor)
    for (const stranger of [visitor, randomUUID()]) {
      const refused = await t.request('PUT', `/api/prompts/${prompt}/like`, { visitor: stranger })
      expect([refused.status, refused.json.error.code]).toEqual([403, 'unknown_visitor'])
    }
  })

  it('gets no cookie (it would refuse it)', async () => {
    const { reply } = await open()
    expect(reply.headers.get('set-cookie')).toBeNull()
  })

  it('counts, once, from the first time it keeps an ID', async () => {
    const before = await total()
    const { visitor } = await open()
    await close(visitor)
    const kept = randomUUID()
    await heartbeat(kept)
    t.advance(DAY)
    await heartbeat(kept)
    expect(await total()).toBe(before + 1)
  })
})

describe('the cookie that backs up the ID', () => {
  const attributes = (header: string | null) => (header ?? '').split(';').map((part) => part.trim())

  it('comes with every heartbeat reply, with the ID the browser sent', async () => {
    const id = randomUUID()
    for (let visit = 0; visit < 2; visit++) {
      const reply = await heartbeat(id.toUpperCase())
      const [value, ...rest] = attributes(reply.headers.get('set-cookie'))
      expect(value).toBe(`${VISITOR_COOKIE.name}=${id}`)
      // The app reads it (no HttpOnly), for 400 days, on every page of this site and no other.
      expect(rest.sort()).toEqual(['Max-Age=34560000', 'Path=/', 'SameSite=Lax'])
      expect(reply.headers.get('cache-control')).toBe('no-store')
      t.advance(MINUTE)
    }
  })

  it('is not set by anything else: beacons, likes, refused requests', async () => {
    const visitor = await t.visitor()
    const replies = [
      await t.request('POST', '/api/presence', { body: { seen: [prompt], visitorId: visitor, leaving: true } }),
      await t.request('PUT', `/api/prompts/${prompt}/like`, { visitor }),
      await t.request('GET', '/api/health'),
      await heartbeat('not-a-uuid'),
      await heartbeat(visitor, { headers: { 'sec-fetch-site': 'cross-site' } }),
    ]
    expect(replies.map((r) => r.status)).toEqual([204, 200, 200, 400, 403])
    expect(replies.map((r) => r.headers.get('set-cookie'))).toEqual([null, null, null, null, null])
  })

  it('says nothing about who is calling: the ID in the request does', async () => {
    const before = await total()
    const [old, now] = [randomUUID(), randomUUID()]
    await heartbeat(old)
    const cookie = `${VISITOR_COOKIE.name}=${old}`
    const reply = await heartbeat(now, { headers: { cookie } })
    expect(await total()).toBe(before + 2)
    expect(attributes(reply.headers.get('set-cookie'))[0]).toBe(`${VISITOR_COOKIE.name}=${now}`)
    expect((await t.request('POST', '/api/presence', { body: {}, headers: { cookie } })).status).toBe(400)
  })

  it('gets through API Gateway and Lambda, where it is for https only', async () => {
    const id = randomUUID()
    const lambda = handle(t.app)
    const event = {
      version: '2.0',
      routeKey: 'POST /api/presence',
      rawPath: '/api/presence',
      rawQueryString: '',
      cookies: [`${VISITOR_COOKIE.name}=${randomUUID()}`, 'other=1'],
      headers: { 'content-type': 'application/json', 'user-agent': BROWSER_UA, 'x-visitor-id': id },
      requestContext: {
        domainName: 'abc123.execute-api.us-east-1.amazonaws.com',
        http: { method: 'POST', path: '/api/presence', protocol: 'HTTP/1.1', sourceIp: '203.0.113.7', userAgent: '' },
      },
      body: '{}',
      isBase64Encoded: false,
    }
    const result = (await lambda(event as never)) as unknown as {
      statusCode: number
      cookies?: string[]
      headers: Record<string, string>
      body: string
    }
    expect(result.statusCode).toBe(200)
    expect(heartbeatResponse.safeParse(JSON.parse(result.body)).success).toBe(true)
    expect(result.cookies).toHaveLength(1)
    const [value, ...rest] = attributes(result.cookies![0]!)
    expect(value).toBe(`${VISITOR_COOKIE.name}=${id}`)
    expect(rest.sort()).toEqual(['Max-Age=34560000', 'Path=/', 'SameSite=Lax', 'Secure'])
  })
})

describe('browsers from before the total started again (migration 0006)', () => {
  /** A row as the code before the migration wrote it. */
  async function registered(counted: boolean): Promise<string> {
    const id = randomUUID()
    const seen = new Date('2026-11-20T10:00:00Z')
    await t.db.query('INSERT INTO visitors (id, first_seen, counted) VALUES ($1, $2, $3)', [id, seen, counted])
    return id
  }

  it('are in the new total from the first time they come back, once, with the day they were first seen', async () => {
    const before = await total()
    const id = await registered(true)
    expect(await total()).toBe(before)
    expect((await heartbeat(id)).json.visitors).toBe(before + 1)
    expect(await rowOf(id)).toMatchObject([{ first_seen: new Date('2026-11-20T10:00:00Z'), counted_at: t.now() }])
    for (const gap of [MINUTE, DAY, 60 * DAY]) {
      t.advance(gap)
      await heartbeat(id)
    }
    expect(await total()).toBe(before + 1)
  })

  it('are counted once when several of their requests arrive together', async () => {
    const before = await total()
    const id = await registered(true)
    const body = { seen: [prompt] }
    await Promise.all([
      ...Array.from({ length: 12 }, () => heartbeat(id, { body })),
      t.request('POST', '/api/presence', { body: { ...body, visitorId: id, leaving: true } }),
    ])
    expect(await total()).toBe(before + 1)
  })

  it("aren't held back by the limit on new browsers per address: they aren't new", async () => {
    const ip = '198.51.100.99'
    for (let i = 0; i < 60; i++) await t.visitor(ip)
    const before = await total()
    expect((await heartbeat(randomUUID(), { ip })).json.visitors).toBe(before)
    expect((await heartbeat(await registered(true), { ip })).json.visitors).toBe(before + 1)
  })

  it('count like a new one if they were not counted then: within the limit of their address', async () => {
    const ip = '198.51.100.98'
    for (let i = 0; i < RATE_LIMITS.newVisitorsPerIp.hour; i++) await t.visitor(ip)
    const before = await total()
    const id = await registered(false)
    expect((await heartbeat(id, { ip })).json.visitors).toBe(before)
    t.advance(MINUTE)
    expect((await heartbeat(id)).json.visitors).toBe(before + 1)
    t.advance(DAY)
    expect((await heartbeat(id)).json.visitors).toBe(before + 1)
  })
})

describe('the limit on new browsers per address (made-up IDs)', () => {
  const { hour, day } = RATE_LIMITS.newVisitorsPerIp

  beforeEach(() => {
    // The start of a day: a whole hour, and a whole day, of room.
    t.setNow(new Date((Math.floor(t.now().getTime() / DAY) + 1) * DAY))
  })

  /** Browsers that arrive from one address, one after the other. */
  async function arrive(n: number, ip: string): Promise<string[]> {
    const ids = Array.from({ length: n }, () => randomUUID())
    for (const id of ids) expect((await heartbeat(id, { ip })).status).toBe(200)
    return ids
  }

  it('counts so many an hour; the others are counted when they check in again and there is room, once', async () => {
    const ip = '198.51.100.30'
    const before = await total()
    const late = (await arrive(hour + 15, ip)).slice(hour)
    expect(await total()).toBe(before + hour)
    expect(await rowOf(late[0]!)).toMatchObject([{ counted: false, counted_at: null }])

    // Trying again that hour is no use, and uses up nothing either (not the day's room, for one).
    for (let minute = 0; minute * late.length <= day; minute++) {
      t.advance(MINUTE)
      for (const id of late) expect((await heartbeat(id, { ip })).json.visitors).toBe(before + hour)
    }
    // Somebody elsewhere isn't held up by it.
    await arrive(1, '198.51.100.31')
    expect(await total()).toBe(before + hour + 1)

    const seen = (await rowOf(late[0]!))[0]!.first_seen
    for (let visit = 0; visit < 3; visit++) {
      t.advance(HOUR)
      for (const id of late) expect((await heartbeat(id, { ip })).status).toBe(200)
      expect(await total()).toBe(before + hour + 1 + late.length)
    }
    expect(await rowOf(late[0]!)).toMatchObject([{ first_seen: seen, counted: true }])
  }, 60_000)

  it('counts so many a day, too', async () => {
    const ip = '198.51.100.32'
    const before = await total()
    for (let h = 0; h < day / hour; h++) {
      await arrive(hour, ip)
      t.advance(HOUR)
    }
    const late = await arrive(5, ip)
    expect(await total()).toBe(before + day)
    t.advance(HOUR)
    for (const id of late) await heartbeat(id, { ip })
    expect(await total()).toBe(before + day)

    t.advance(DAY)
    for (const id of late) await heartbeat(id, { ip })
    expect(await total()).toBe(before + day + 5)
  }, 60_000)

  it('lets nothing a browser does count before the browser does', async () => {
    const ip = '198.51.100.33'
    await arrive(hour, ip)
    const [late] = await arrive(1, ip)
    const waiting = async () => (await tableSizes()).batches
    const none = await waiting()
    t.advance(MINUTE)
    await heartbeat(late!, { ip, body: { seen: [prompt], used: [prompt] } })
    expect(await waiting()).toBe(none)
    t.advance(HOUR)
    await heartbeat(late!, { ip, body: { seen: [prompt], used: [prompt] } })
    expect(await waiting()).toBe(none! + 2)
  })
})

describe('the daily check of the total', () => {
  it('changes nothing as long as nobody edits the tables by hand, and corrects it after that', async () => {
    const right = await total()
    expect(await reconcileVisitors(t.db)).toBe(false)
    await t.db.query('UPDATE site_stats SET unique_visitors = 999999 WHERE id = 1')
    expect(await reconcileVisitors(t.db)).toBe(true)
    expect(await total()).toBe(right)
  })

  it('neither loses nor doubles browsers that arrive while it runs, also when it has something to correct', async () => {
    const before = await total()
    let arriving = true
    const arrivals = Promise.all(
      Array.from({ length: 200 }, (_, i) => heartbeat(randomUUID(), { ip: `10.3.0.${i}` })),
    ).finally(() => {
      arriving = false
    })
    // Over and over for as long as they keep coming: somebody edits the total, the check puts it right.
    let corrected = 0
    while (arriving) {
      await t.db.query('UPDATE site_stats SET unique_visitors = unique_visitors + 1000 WHERE id = 1')
      expect(await reconcileVisitors(t.db)).toBe(true)
      await refreshLive(t.db, t.now())
      corrected++
    }
    expect((await arrivals).every((r) => r.status === 200)).toBe(true)
    expect(corrected).toBeGreaterThan(0)
    expect(await total()).toBe(before + 200)
  }, 60_000)
})

describe('the admin API', () => {
  it('still refuses everyone who is not signed in as an admin, whatever visitor they are', async () => {
    const visitor = await t.visitor()
    const headers = { cookie: `${VISITOR_COOKIE.name}=${visitor}` }
    const creator = await t.creator('visiting.maker')
    for (const [method, path] of [
      ['GET', '/api/admin/queue'],
      ['POST', `/api/admin/prompts/${prompt}/approve`],
      ['POST', `/api/admin/prompts/${prompt}/reject`],
      ['GET', '/api/admin/reports'],
      ['GET', '/api/admin/avatars'],
      ['POST', '/api/admin/users/visiting.maker/ban'],
    ] as const) {
      expect((await t.request(method, path, { visitor, headers })).status, `${method} ${path} signed out`).toBe(401)
      expect((await t.request(method, path, { visitor, headers, token: creator })).status, `${method} ${path}`).toBe(
        403,
      )
    }
    expect((await t.request('GET', '/api/me', { visitor, headers })).status).toBe(401)
  })
})
