import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { z } from 'zod'
import { TREND_WINDOWS, type TrendWindow } from '../src/contract/catalog'
import {
  creatorFileSchema,
  FILE_PATHS,
  feedFileSchema,
  promptFileSchema,
  promptStatsFileSchema,
  searchIndexFileSchema,
  siteStatsFileSchema,
  skillFileSchema,
  skillStatsFileSchema,
  skillsFileSchema,
  trendingFileSchema,
} from '../src/contract/files'
import { points } from '../src/core/ranking'
import { DAY, HOUR, MINUTE, utcDay } from '../src/core/time'
import { recordPublishedFiles } from '../src/db/sql/publishing'
import { type PublisherTask, runPublisher } from '../src/publisher/run'
import type { Storage } from '../src/storage/types'
import { createTestApp, promptInput, type TestApp } from './helpers/app'

let t: TestApp
const invalidated: string[] = []
let storage: Storage

/** The test storage, recording CDN invalidations and optionally failing some writes or image copies. */
function wrap(base: Storage, options: { failOn?: (key: string) => boolean; failCopy?: boolean } = {}): Storage {
  const { failOn, failCopy } = options
  return new Proxy(base, {
    get(target, prop) {
      if (prop === 'requestInvalidation') {
        return async (paths: string[]) => {
          invalidated.push(...paths)
        }
      }
      if (prop === 'copyToPublic' && failCopy) {
        return async () => {
          throw new Error('Simulated copy failure')
        }
      }
      if (prop === 'putPublic' && failOn) {
        return async (
          key: string,
          body: string | Uint8Array,
          options: { contentType: string; cacheControl: string },
        ) => {
          if (failOn(key)) throw new Error(`Simulated S3 failure writing ${key}`)
          return target.putPublic(key, body, options)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const publish = (force?: PublisherTask[], failOn?: (key: string) => boolean) =>
  runPublisher({ ...t.deps, storage: failOn ? wrap(t.storage, { failOn }) : storage }, { force })

async function read<T = unknown>(key: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(join(t.root, 'public', key), 'utf8')) as T
  } catch {
    return null
  }
}

async function text(key: string): Promise<string | null> {
  return readFile(join(t.root, 'public', key), 'utf8').catch(() => null)
}

async function exists(key: string): Promise<boolean> {
  return stat(join(t.root, 'public', key)).then(
    () => true,
    () => false,
  )
}

async function allKeys(): Promise<string[]> {
  const base = join(t.root, 'public')
  const entries = await readdir(base, { recursive: true, withFileTypes: true }).catch(() => [])
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(base, join(e.parentPath, e.name)).split(sep).join('/'))
    .sort()
}

/** Every file the publisher wrote, checked against its schema; returns every card seen anywhere. */
async function validateAll() {
  const schemas: Array<[RegExp, z.ZodType]> = [
    [/^data\/feed\/[a-z]+\/[a-z]+\/\d+\.json$/, feedFileSchema],
    [/^data\/trending\/[a-z]+\.json$/, trendingFileSchema],
    [/^data\/p\/[A-Za-z0-9]{10}\.json$/, promptFileSchema],
    [/^data\/stats\/prompts\.json$/, promptStatsFileSchema],
    [/^data\/stats\/site\.json$/, siteStatsFileSchema],
    [/^data\/u\/[a-z0-9._]+\.json$/, creatorFileSchema],
    [/^data\/search\/index\.json$/, searchIndexFileSchema],
    [/^data\/skills\/index\.json$/, skillsFileSchema],
    [/^data\/skills\/[A-Za-z0-9]{10}\.json$/, skillFileSchema],
    [/^data\/stats\/skills\.json$/, skillStatsFileSchema],
  ]
  const files = new Map<string, unknown>()
  for (const key of await allKeys()) {
    if (key.startsWith('img/')) {
      const head = (await readFile(join(t.root, 'public', key))).subarray(0, 4)
      if (key.endsWith('.jpg')) expect([head[0], head[1]], key).toEqual([0xff, 0xd8])
      else expect(new TextDecoder().decode(head), key).toBe('RIFF')
      continue
    }
    if (key.startsWith('page/')) {
      expect(await text(key), key).toContain('og:title')
      continue
    }
    if (key === 'sitemap.xml') {
      expect(await text(key)).toMatch(/^<\?xml/)
      continue
    }
    const schema = schemas.find(([pattern]) => pattern.test(key))?.[1]
    expect(schema, `unexpected file ${key}`).toBeDefined()
    const parsed = schema!.safeParse(await read(key))
    expect(parsed.success, `${key}: ${parsed.success ? '' : parsed.error.message}`).toBe(true)
    files.set(key, parsed.data)
  }
  return files
}

/** Every prompt ID mentioned in any data file, and in which files. */
function mentions(files: Map<string, unknown>): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const [key, data] of files) {
    const json = JSON.stringify(data)
    for (const match of json.matchAll(/"id":"([A-Za-z0-9]{10})"/g)) {
      const list = found.get(match[1]!) ?? []
      if (!list.includes(key)) list.push(key)
      found.set(match[1]!, list)
    }
  }
  return found
}

async function submitWithImage(handle: string, overrides = {}) {
  const token = await t.creator(handle)
  const uploadId = await t.upload(token)
  const res = await t.request('POST', '/api/prompts', {
    token,
    body: promptInput({ images: [{ uploadId, role: 'result', alt: 'result' }], ...overrides }),
  })
  expect(res.status).toBe(201)
  return res.json.id as string
}

async function approve(id: string) {
  const res = await t.request('POST', `/api/admin/prompts/${id}/approve`, { token: await t.admin() })
  expect(res.status).toBe(200)
}

const ids: Record<string, string> = {}

beforeAll(async () => {
  t = await createTestApp({ PUBLIC_BASE_URL: 'https://underrated.example' })
  storage = wrap(t.storage)
  ids.moody = await submitWithImage('artist')
  ids.neon = await submitWithImage('artist', { title: 'Neon city at dusk', tags: ['city', 'neon'] })
  ids.haiku = await submitWithImage('poet', {
    title: 'Haiku <b>generator</b> "with" twists',
    type: 'writing',
    tools: ['Claude'],
    tags: ['poetry'],
    body: 'Write three haiku about {{topic}} where the last line of each flips the meaning of the first two.',
  })
  // A second apart, so "New" has a fixed order.
  for (const id of Object.values(ids)) {
    t.advance(1000)
    await approve(id)
  }
})

afterAll(async () => {
  await t.close()
})

describe('publisher', () => {
  it('builds every file, and every file matches its schema', async () => {
    const result = await publish()
    expect(result.ran).toBe(true)
    expect(result.events).toBe(3)
    expect(result.tasks).toEqual(expect.arrayContaining(['rebuild', 'hourly', 'ranking', 'sweep', 'daily']))

    const files = await validateAll()
    expect(files.has(FILE_PATHS.feed('new', 'all', 1))).toBe(true)
    expect(files.has(FILE_PATHS.feed('trending', 'video', 1))).toBe(true) // empty lists still have a page
    expect(files.has(FILE_PATHS.creator('artist'))).toBe(true)

    const feed = (await read<z.infer<typeof feedFileSchema>>(FILE_PATHS.feed('new', 'all', 1)))!
    expect(feed.items.map((c) => c.id)).toEqual([ids.haiku, ids.neon, ids.moody])
    expect(feed).toMatchObject({ v: 1, pages: 1, total: 3 })
    const writing = (await read<z.infer<typeof feedFileSchema>>(FILE_PATHS.feed('top', 'writing', 1)))!
    expect(writing.items.map((c) => c.id)).toEqual([ids.haiku])

    // Images are public, and every card points at files that exist.
    for (const card of feed.items) {
      for (const image of card.images) {
        expect(await exists(image.url.slice(1)), image.url).toBe(true)
        expect(await exists(image.thumbUrl.slice(1)), image.thumbUrl).toBe(true)
      }
    }
    // The creator sees the public image links now.
    const mine = await t.request('GET', '/api/me/prompts', { token: await t.creator('artist') })
    expect(mine.json.items[0].images[0].url).toMatch(/^\/img\//)

    const page = (await read<z.infer<typeof promptFileSchema>>(FILE_PATHS.prompt(ids.moody!)))!
    expect(page.prompt.id).toBe(ids.moody)
    expect(page.related.map((c) => c.id)).toContain(ids.neon)
  })

  it('escapes user text in link previews and links to the real page', async () => {
    const og = (await text(FILE_PATHS.og(ids.haiku!)))!
    expect(og).toContain('Haiku &lt;b&gt;generator&lt;/b&gt; &quot;with&quot; twists')
    expect(og).not.toContain('<b>')
    expect(og).toContain(`https://underrated.example/p/haiku-b-generator-b-with-twists-${ids.haiku}`)
    expect(og).toContain('og:image" content="https://underrated.example/img/')
    expect(await text(FILE_PATHS.sitemap)).toContain(`/p/haiku-b-generator-b-with-twists-${ids.haiku}`)
  })

  it('writes nothing on a second run when nothing changed', async () => {
    t.advance(MINUTE)
    const result = await publish(['ranking', 'hourly'])
    expect(result.written).toEqual([])
    expect(result.files).toEqual({ written: 0, unchanged: expect.any(Number), deleted: 0, images: 0 })
  })

  it('publishes the counters once the tallies are added up', async () => {
    const visitor = await t.visitor()
    await t.request('PUT', `/api/prompts/${ids.neon}/like`, { visitor })
    await t.request('POST', `/api/prompts/${ids.neon}/copy`, { visitor })
    t.advance(30_000)
    const seen = [ids.neon, ids.moody, ids.haiku]
    await t.request('POST', '/api/presence', { visitor, body: { seen, used: [ids.neon, ids.moody] } })
    t.advance(MINUTE)
    const result = await publish()
    // A like, a copy and its use, three impressions and one more use (neon's was the copy).
    expect(result.tallies).toBe(7)
    expect(result.files.written).toBe(2) // just the two stats files
    const stats = (await read<z.infer<typeof promptStatsFileSchema>>(FILE_PATHS.promptStats))!
    // [likes, copies, used, impressions]
    expect(stats.prompts[ids.neon!]).toEqual([1, 1, 1, 1])
    expect(stats.prompts[ids.moody!]).toEqual([0, 0, 1, 1])
    expect(stats.prompts[ids.haiku!]).toEqual([0, 0, 0, 1])
    // Nothing is left per event: the waiting batches are gone, and one row says what this browser was counted for.
    expect((await t.db.query('SELECT 1 FROM tally_batches')).rowCount).toBe(0)
    expect((await t.db.query('SELECT 1 FROM counted_today')).rowCount).toBe(1)
    expect((await read<{ visitors: number; live: number }>(FILE_PATHS.siteStats))!).toMatchObject({
      visitors: 1,
      live: 1,
    })
    // The next ranking puts the liked prompt on top.
    t.advance(5 * MINUTE)
    await publish()
    const top = (await read<z.infer<typeof feedFileSchema>>(FILE_PATHS.feed('top', 'all', 1)))!
    expect(top.items[0]!.id).toBe(ids.neon)
  })

  it("Trending's lists are impressions + 50 × used, per window and decaying by day, newer first on ties", async () => {
    // Activity over the past weeks: [prompt, days ago, impressions, uses].
    const history: Array<[id: string, daysAgo: number, impressions: number, used: number]> = [
      [ids.moody!, 0, 30, 0],
      [ids.moody!, 2, 20, 2],
      [ids.neon!, 0, 0, 1],
      [ids.neon!, 6, 10, 2], // inside the 7 days
      [ids.neon!, 7, 400, 9], // outside: this month only
      [ids.haiku!, 1, 49, 0],
      [ids.haiku!, 12, 10, 4],
      [ids.haiku!, 40, 1000, 40], // all time only
    ]
    for (const [id, daysAgo, impressions, used] of history) {
      const at = new Date(t.now().getTime() - daysAgo * DAY)
      for (const [kind, count] of [
        ['impression', impressions],
        ['used', used],
      ] as const) {
        // Batches of up to 50, as browsers send them.
        for (let left = count; left > 0; left -= 50) {
          await t.db.query(
            'INSERT INTO tally_batches (kind, prompt_ids, created_at) VALUES ($1, array_fill($2::text, ARRAY[$3::int]), $4)',
            [kind, id, Math.min(50, left), at],
          )
        }
      }
    }
    t.advance(MINUTE)
    await publish(['ranking'])

    // The formula, worked out here from the daily table and the published counters.
    const { rows: days } = await t.db.query<{ prompt_id: string; day: string; impressions: number; used: number }>(
      'SELECT prompt_id, day, impressions, used FROM prompt_stats_daily',
    )
    const today = Date.parse(utcDay(t.now()))
    const ago = (day: string) => Math.round((today - Date.parse(day)) / DAY)
    const sum = (id: string, weight: (daysAgo: number) => number) =>
      days
        .filter((d) => d.prompt_id === id)
        .reduce((total, d) => total + points(d.impressions, d.used) * weight(ago(d.day)), 0)
    const stats = (await read<z.infer<typeof promptStatsFileSchema>>(FILE_PATHS.promptStats))!.prompts
    const cards = (await read<z.infer<typeof feedFileSchema>>(FILE_PATHS.feed('new', 'all', 1)))!.items
    // "New" first: a stable sort keeps the newer one ahead on equal scores.
    const byScore = (score: (id: string) => number) =>
      cards.map((c) => c.id).sort((a, b) => Math.round((score(b) - score(a)) * 1e6))

    const decayed = (id: string) => sum(id, (d) => (d < 7 ? 0.8 ** d : 0))
    const trending = (await read<z.infer<typeof feedFileSchema>>(FILE_PATHS.feed('trending', 'all', 1)))!
    expect(trending.items.map((c) => c.id)).toEqual(byScore(decayed))
    // By hand, with the visitor of the test above: moody 81 + 120 × 0.64, neon 101 + 110 × 0.8⁶ (its burst seven days
    // ago would put it first, and is out), haiku 1 + 49 × 0.8.
    expect([decayed(ids.moody!), decayed(ids.neon!), decayed(ids.haiku!)].map((s) => Math.round(s * 10) / 10)).toEqual([
      157.8, 129.8, 40.2,
    ])

    const score: Record<TrendWindow, (id: string) => number> = {
      day: (id) => sum(id, (d) => (d < 1 ? 1 : 0)), // (nothing here is between 0 and 24 hours into yesterday)
      week: (id) => sum(id, (d) => (d < 7 ? 1 : 0)),
      month: (id) => sum(id, (d) => (d < 30 ? 1 : 0)),
      all: (id) => points(stats[id]![3], stats[id]![2]),
    }
    const orders = new Set<string>()
    for (const window of TREND_WINDOWS) {
      const list = (await read<z.infer<typeof trendingFileSchema>>(FILE_PATHS.trending(window)))!.items
      expect(
        list.map((c) => c.id),
        window,
      ).toEqual(byScore(score[window]))
      expect(list.map((c) => c.rank)).toEqual(list.map((_, i) => i + 1))
      orders.add(list.map((c) => c.id).join())
    }
    expect(orders.size).toBeGreaterThan(1)
  })

  it('publishes JPEG images as .jpg files', async () => {
    const token = await t.creator('safari')
    const uploadId = await t.upload(token, { contentType: 'image/jpeg' })
    const res = await t.request('POST', '/api/prompts', {
      token,
      body: promptInput({ title: 'Shot on an iPhone', images: [{ uploadId, role: 'result' }] }),
    })
    await approve(res.json.id)
    await publish()
    const page = (await read<z.infer<typeof promptFileSchema>>(FILE_PATHS.prompt(res.json.id)))!
    expect(page.prompt.images[0]!.url).toMatch(/\.jpg$/)
    expect(page.prompt.images[0]!.thumbUrl).toMatch(/-t\.jpg$/)
    expect(await exists(page.prompt.images[0]!.url.slice(1))).toBe(true)
  })

  it('keeps an approved prompt out of every file until its images are out', async () => {
    const id = await submitWithImage('artist', { title: 'Paper cut diorama' })
    await approve(id)
    // Not processed yet: no list, page or image mentions it.
    expect(mentions(await validateAll()).has(id)).toBe(false)
    const result = await publish()
    expect(result.files.images).toBe(2)
    expect(mentions(await validateAll()).get(id)).toEqual(
      expect.arrayContaining([FILE_PATHS.feed('new', 'all', 1), FILE_PATHS.prompt(id), FILE_PATHS.searchIndex]),
    )
    ids.paper = id
  })

  it('removing a prompt removes it from every file that showed it', async () => {
    const id = ids.paper!
    const before = mentions(await validateAll()).get(id) ?? []
    expect(before.length).toBeGreaterThan(5)
    const res = await t.request('POST', `/api/admin/prompts/${id}/remove`, {
      token: await t.admin(),
      body: { reason: 'Test removal' },
    })
    expect(res.status).toBe(200)
    invalidated.length = 0
    await publish()

    const files = await validateAll()
    expect(mentions(files).get(id)).toBeUndefined()
    expect((await allKeys()).filter((key) => key.includes(id))).toEqual([])
    expect(await text(FILE_PATHS.sitemap)).not.toContain(id)
    expect(invalidated).toEqual(
      expect.arrayContaining([`/img/${id}/*`, `/${FILE_PATHS.prompt(id)}`, `/${FILE_PATHS.og(id)}`]),
    )
  })

  it('a run that fails halfway is completed by the next run', async () => {
    const id = await submitWithImage('poet', {
      title: 'Limerick machine',
      type: 'writing',
      tools: ['ChatGPT'],
      body: 'Write a limerick about {{subject}} that rhymes perfectly and ends on a pun about {{place}}.',
    })
    await approve(id)
    await expect(publish(undefined, (key) => key === FILE_PATHS.searchIndex)).rejects.toThrow(/Simulated/)
    // The event is still waiting, and the lease was released.
    expect((await t.db.query('SELECT 1 FROM outbox WHERE ref = $1', [id])).rowCount).toBe(1)

    const result = await publish()
    expect(result.ran).toBe(true)
    expect((await t.db.query('SELECT 1 FROM outbox')).rowCount).toBe(0)
    const search = (await read<z.infer<typeof searchIndexFileSchema>>(FILE_PATHS.searchIndex))!
    expect(search.items.map((c) => c.id)).toContain(id)
    expect(await exists(FILE_PATHS.prompt(id))).toBe(true)
    await validateAll()

    // A failure while copying images: nothing is lost either.
    const next = await submitWithImage('poet', {
      title: 'Sonnet remixer',
      type: 'writing',
      tools: ['ChatGPT'],
      body: 'Rewrite {{poem}} as a Shakespearean sonnet, keeping every original image but changing the meter.',
    })
    await approve(next)
    const broken = { ...t.deps, storage: wrap(t.storage, { failCopy: true }) }
    await expect(runPublisher(broken)).rejects.toThrow(/Simulated copy failure/)
    expect(mentions(await validateAll()).has(next)).toBe(false)
    await publish()
    expect(mentions(await validateAll()).get(next)).toContain(FILE_PATHS.feed('new', 'all', 1))
  })

  it("moves a creator's page when they change handle, and updates their cards everywhere", async () => {
    const token = await t.creator('poet')
    const res = await t.request('PATCH', '/api/me', {
      token,
      body: { handle: 'verse.smith', displayName: 'Verse Smith' },
    })
    expect(res.status).toBe(200)
    await publish()
    expect(await exists(FILE_PATHS.creator('poet'))).toBe(false)
    const page = (await read<z.infer<typeof creatorFileSchema>>(FILE_PATHS.creator('verse.smith')))!
    expect(page.profile.displayName).toBe('Verse Smith')
    const files = await validateAll()
    const json = [...files.values()].map((v) => JSON.stringify(v)).join('\n')
    expect(json).not.toContain('"handle":"poet"')
    expect(json).toContain('"handle":"verse.smith"')
    expect(invalidated).toContain(`/${FILE_PATHS.creator('poet')}`)
  })

  it('lets only one run work at a time', async () => {
    const [a, b] = await Promise.all([publish(), publish()])
    expect([a.ran, b.ran].sort()).toEqual([false, true])
  })

  it('the weekly rebuild deletes files that should no longer exist', async () => {
    await t.storage.putPublic('data/p/AAAAAAAAAA.json', '{}', { contentType: 'application/json', cacheControl: '' })
    await recordPublishedFiles(t.db, [{ key: 'data/p/AAAAAAAAAA.json', hash: 'x' }], t.now())
    const result = await publish(['rebuild'])
    expect(result.tasks).toContain('sweep')
    expect(await exists('data/p/AAAAAAAAAA.json')).toBe(false)
    await validateAll()
  })

  it('cleans up uploads that were never used', async () => {
    const token = await t.creator('artist')
    const slot = await t.request('POST', '/api/uploads', { token })
    const key = slot.json.full.fields.key as string
    await t.storage.putPrivate(key, new Uint8Array(10), 'image/webp')
    t.advance(25 * HOUR)
    await publish(['hourly'])
    expect(await t.storage.headPrivate(key)).toBeNull()
    const { rows } = await t.db.query<{ status: string }>('SELECT status FROM uploads WHERE id = $1', [
      slot.json.uploadId,
    ])
    expect(rows[0]!.status).toBe('deleted')
  })

  it('once a day, re-derives like counters and leaves the review digest', async () => {
    await t.db.query('UPDATE prompt_stats SET likes = 999 WHERE prompt_id = $1', [ids.neon])
    await submitWithImage('artist', { title: 'Waiting for review' })
    t.advance(DAY)
    const result = await publish()
    expect(result.tasks).toContain('daily')
    const { rows } = await t.db.query<{ likes: number }>('SELECT likes FROM prompt_stats WHERE prompt_id = $1', [
      ids.neon,
    ])
    expect(rows[0]!.likes).toBe(1)
    const digest = await t.storage.readPrivate(`ops/digest/${t.now().toISOString().slice(0, 10)}.json`)
    expect(JSON.parse(new TextDecoder().decode(digest!.bytes))).toMatchObject({ pending: 1 })
  })

  it("once a day, clears the marks of what browsers were counted for earlier; today's stay", async () => {
    const visitor = await t.visitor('192.0.2.210')
    await t.request('POST', '/api/presence', { visitor, body: { seen: [ids.neon], used: [ids.moody] } })
    await t.request('POST', `/api/prompts/${ids.neon}/copy`, { visitor })
    const marks = async () => {
      const { rows } = await t.db.query<{ day: string }>(
        'SELECT day FROM counted_today UNION ALL SELECT day FROM seen_today ORDER BY day',
      )
      return rows.map((r) => r.day)
    }
    const earlier = utcDay(t.now())
    expect(await marks()).toContain(earlier)
    t.advance(DAY)
    // Back the next day, before the daily job has run: counted again, and kept by that job.
    await t.request('POST', '/api/presence', { visitor, body: { seen: [ids.neon] } })
    const result = await publish()
    expect(result.tasks).toContain('daily')
    expect(await marks()).toEqual([utcDay(t.now())])
    expect((await t.db.query('SELECT 1 FROM tally_batches')).rowCount).toBe(0)
    // The sums stay: per day for good, per hour for two days.
    t.advance(2 * DAY)
    await publish(['hourly'])
    const oldest = await t.db.query<{ hour: Date }>('SELECT min(hour) AS hour FROM prompt_stats_hourly')
    expect(
      oldest.rows[0]!.hour === null || t.now().getTime() - new Date(oldest.rows[0]!.hour).getTime() <= 2 * DAY,
    ).toBe(true)
    const kept = await t.db.query('SELECT 1 FROM prompt_stats_daily WHERE day = $1::date', [earlier])
    expect(kept.rowCount).toBeGreaterThan(0)
  })

  it('publishes the Visitors total, and once a day checks it against the visitors table', async () => {
    const counted = async () =>
      (await t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM visitors WHERE counted_at IS NOT NULL')).rows[0]!
        .n
    // The total from before migration 0006 is never shown, nor checked against anything.
    await t.db.query('UPDATE site_stats SET visitors = 777, unique_visitors = 999 WHERE id = 1')
    await t.visitor('192.0.2.201')
    // Wrong (and published as it is) until the daily check corrects it.
    t.advance(MINUTE)
    expect((await publish()).visitors).toBe(1000)
    t.advance(DAY)
    const result = await publish()
    expect(result.tasks).toContain('daily')
    expect(result.visitors).toBe(await counted())
    expect((await read<{ visitors: number }>(FILE_PATHS.siteStats))!.visitors).toBe(await counted())
    // Other runs leave a correct total alone.
    t.advance(MINUTE)
    await t.visitor('192.0.2.202')
    t.advance(MINUTE)
    expect((await publish()).visitors).toBe(await counted())
    const { rows } = await t.db.query<{ visitors: number }>('SELECT visitors FROM site_stats')
    expect(rows[0]!.visitors).toBe(777)
  })

  it('splits long lists into pages of 20 (as many as needed: feeds.test.ts goes past 5)', async () => {
    for (let i = 0; i < 21; i++) await t.publish({ title: `Bulk prompt number ${i}` })
    await publish()
    const first = (await read<z.infer<typeof feedFileSchema>>(FILE_PATHS.feed('new', 'all', 1)))!
    const second = (await read<z.infer<typeof feedFileSchema>>(FILE_PATHS.feed('new', 'all', 2)))!
    expect(first.items).toHaveLength(20)
    expect(first.pages).toBe(2)
    expect(second.items.length).toBe(first.total - 20)
    await validateAll()
  }, 60_000)

  // Last: it leaves prompts waiting, which the digest test above counts.
  it('never publishes a prompt, or its images, until an admin approves it; then it shows in its category', async () => {
    // A new creator with nothing approved: one prompt waiting, one turned down (without a reason).
    const waiting = await submitWithImage('newcomer', {
      title: 'Regex explainer',
      type: 'coding',
      tools: ['Claude'],
      body: 'Explain the regular expression {{pattern}} piece by piece, then give two strings it matches and one it does not.',
    })
    const turnedDown = await submitWithImage('newcomer', { title: 'Not this one' })
    const rejected = await t.request('POST', `/api/admin/prompts/${turnedDown}/reject`, { token: await t.admin() })
    expect(rejected.status).toBe(200)

    // Every scheduled job, the weekly rebuild and its sweep included.
    t.advance(DAY)
    await publish(['ranking', 'hourly', 'daily', 'rebuild'])
    const { rows } = await t.db.query<{ id: string }>(`SELECT id FROM prompts WHERE status IN ('pending', 'rejected')`)
    expect(rows.map((r) => r.id)).toEqual(expect.arrayContaining([waiting, turnedDown]))
    const files = await validateAll()
    const keys = await allKeys()
    const sitemapXml = (await text(FILE_PATHS.sitemap))!
    for (const { id } of rows) {
      expect(mentions(files).get(id), id).toBeUndefined() // no feed, trending list, search entry or page
      expect(
        keys.filter((key) => key.includes(id)),
        id,
      ).toEqual([]) // no data/p, page/ or img/ file
      expect(sitemapXml).not.toContain(id)
    }
    // Nothing of theirs is approved, so they have no public creator page either.
    expect(await exists(FILE_PATHS.creator('newcomer'))).toBe(false)
    expect(sitemapXml).not.toContain('/u/newcomer')

    // Approved: out with the next run, on the home feed and in the category it was submitted under.
    await approve(waiting)
    const result = await publish()
    expect(result.files.images).toBe(2)
    const shown = mentions(await validateAll()).get(waiting) ?? []
    expect(shown).toEqual(
      expect.arrayContaining([
        FILE_PATHS.feed('trending', 'all', 1), // the home page
        FILE_PATHS.feed('new', 'all', 1),
        FILE_PATHS.feed('trending', 'coding', 1),
        FILE_PATHS.feed('new', 'coding', 1),
        FILE_PATHS.prompt(waiting),
        FILE_PATHS.searchIndex,
        FILE_PATHS.creator('newcomer'),
      ]),
    )
    expect(shown.filter((key) => key.startsWith('data/feed/') && !/\/(all|coding)\//.test(key))).toEqual([])
    expect(await text(FILE_PATHS.sitemap)).toContain(waiting)
    expect(mentions(await validateAll()).get(turnedDown)).toBeUndefined()
  })
})
