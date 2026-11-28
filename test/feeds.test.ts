/**
 * The All list and the category lists: every approved (live) prompt is in All under every sort, whatever its type,
 * and in its own category; nothing waiting or turned down is anywhere; the default list (Popular) is ordered by
 * impressions, uses and likes, newer first on ties; long lists get as many pages as they need.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SORT_KEYS, type SortKey, type TypeFilter } from '../src/contract/catalog'
import { type FeedFile, FILE_PATHS, feedFileSchema } from '../src/contract/files'
import { FEED_LIMITS } from '../src/contract/limits'
import { RANKING } from '../src/core/limits'
import { MINUTE } from '../src/core/time'
import { promptInventory } from '../src/db/sql/publishing'
import { type PublisherTask, runPublisher } from '../src/publisher/run'
import { FileWriter } from '../src/publisher/writer'
import { CACHE } from '../src/storage'
import type { Storage } from '../src/storage/types'
import { createTestApp, promptInput, type TestApp } from './helpers/app'

let t: TestApp
/** The cache rule each public file was last written with. */
const cacheRules = new Map<string, string>()
let storage: Storage

beforeAll(async () => {
  t = await createTestApp()
  storage = new Proxy(t.storage, {
    get(target, prop) {
      if (prop === 'putPublic') {
        return (key: string, body: string | Uint8Array, options: { contentType: string; cacheControl: string }) => {
          cacheRules.set(key, options.cacheControl)
          return target.putPublic(key, body, options)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
})

afterAll(async () => {
  await t.close()
})

const publish = (force?: PublisherTask[]) => runPublisher({ ...t.deps, storage }, { force })

/** A public file as the CDN would serve it, or null. */
const readPublic = (key: string) => readFile(join(t.root, 'public', key), 'utf8').catch(() => null)

async function readFeed(sort: SortKey, type: TypeFilter, page: number): Promise<FeedFile | null> {
  const text = await readPublic(FILE_PATHS.feed(sort, type, page))
  if (text === null) return null
  const parsed = feedFileSchema.safeParse(JSON.parse(text))
  expect(parsed.success, `${sort}/${type}/${page}: ${parsed.success ? '' : parsed.error.message}`).toBe(true)
  return parsed.data!
}

/** Every page of one list, as the site's infinite scroll reads it. */
async function wholeList(sort: SortKey, type: TypeFilter): Promise<{ ids: string[]; pages: number; total: number }> {
  const ids: string[] = []
  let first: FeedFile | null = null
  for (let page = 1; ; page++) {
    const file = await readFeed(sort, type, page)
    expect(file, `${sort}/${type} page ${page}`).not.toBeNull()
    first ??= file
    expect(file!.pages).toBe(first!.pages)
    expect(file!.items.length).toBeLessThanOrEqual(FEED_LIMITS.pageSize)
    ids.push(...file!.items.map((c) => c.id))
    if (page >= file!.pages) break
  }
  return { ids, pages: first!.pages, total: first!.total }
}

/** What the database says is out on the site: published and live. */
async function liveIds(type?: string): Promise<string[]> {
  const rows = (await promptInventory(t.db)).filter((p) => p.status === 'published' && p.live)
  return rows.filter((p) => !type || p.type === type).map((p) => p.id)
}

const sorted = (ids: string[]) => [...ids].sort()

async function approve(id: string) {
  const res = await t.request('POST', `/api/admin/prompts/${id}/approve`, { token: await t.admin() })
  expect(res.status).toBe(200)
}

async function submit(handle: string, overrides: Parameters<typeof promptInput>[0] = {}): Promise<string> {
  const res = await t.request('POST', '/api/prompts', { token: await t.creator(handle), body: promptInput(overrides) })
  expect(res.status).toBe(201)
  return res.json.id as string
}

const ids: Record<string, string> = {}

describe('the All list', () => {
  it('shows an approved prompt from a category (Productivity) under every sort; waiting and rejected ones nowhere', async () => {
    ids.productive = await submit('seller', {
      title: 'Amazon seller central weekly plan',
      type: 'productivity',
      tools: ['ChatGPT'],
      body: 'Plan my week in Amazon Seller Central: list the {{number}} tasks that move sales most, in order, with a time box each.',
    })
    ids.image = await submit('artist', { title: 'Rainy neon street' })
    ids.waiting = await submit('seller', {
      title: 'Inbox zero routine',
      type: 'productivity',
      body: 'Sort my inbox of {{count}} emails into do, delegate, defer and delete, then draft replies for the first group.',
    })
    ids.turnedDown = await submit('seller', {
      title: 'Meeting notes cleaner',
      type: 'productivity',
      body: 'Turn these messy meeting notes into decisions, owners and dates: {{notes}}. Keep it under ten bullet points.',
    })
    await approve(ids.productive)
    t.advance(1000)
    await approve(ids.image)
    const rejected = await t.request('POST', `/api/admin/prompts/${ids.turnedDown}/reject`, { token: await t.admin() })
    expect(rejected.status).toBe(200)

    await publish()
    expect(sorted(await liveIds())).toEqual(sorted([ids.productive, ids.image]))
    for (const sort of SORT_KEYS) {
      const all = await wholeList(sort, 'all')
      expect(sorted(all.ids), `${sort}/all`).toEqual(sorted([ids.productive, ids.image]))
      expect(all.total).toBe(2)
      // Its category still lists it, and only what belongs there.
      expect((await wholeList(sort, 'productivity')).ids, `${sort}/productivity`).toEqual([ids.productive])
      expect((await wholeList(sort, 'image')).ids, `${sort}/image`).toEqual([ids.image])
    }

    // The inventory the operator reads (migrate Lambda, "inventory") agrees with the public files.
    const inventory = await promptInventory(t.db)
    expect(inventory.find((p) => p.id === ids.waiting)).toMatchObject({ status: 'pending', live: false })
    expect(inventory.find((p) => p.id === ids.turnedDown)).toMatchObject({ status: 'rejected', live: false })
    expect(inventory.find((p) => p.id === ids.productive)).toMatchObject({
      type: 'productivity',
      status: 'published',
      live: true,
    })
  })

  it('is ordered by popularity (impressions + 50 × used + 150 × likes), newer first on a tie', async () => {
    // Six more prompts, each a second newer than the one before.
    for (const name of ['seen', 'used', 'copied', 'liked', 'quietOld', 'quietNew']) {
      t.advance(1000)
      ids[name] = await t.publish({ title: `Popularity check ${name}` })
    }
    // Real engagement through the API: 3 impressions; 1 use; 1 copy (a use, however often it's opened too); 1 like.
    for (let i = 0; i < 3; i++) {
      const visitor = await t.visitor(`198.51.100.${i + 1}`)
      await t.request('POST', '/api/presence', { visitor, body: { seen: [ids.seen] } })
    }
    const opener = await t.visitor('198.51.100.10')
    await t.request('POST', '/api/presence', { visitor: opener, body: { used: [ids.used] } })
    const fan = await t.visitor('198.51.100.20')
    expect((await t.request('PUT', `/api/prompts/${ids.liked}/like`, { visitor: fan })).status).toBe(200)
    const copier = await t.visitor('198.51.100.30')
    expect((await t.request('POST', `/api/prompts/${ids.copied}/copy`, { visitor: copier })).json).toEqual({
      counted: true,
    })
    await t.request('POST', '/api/presence', { visitor: copier, body: { used: [ids.copied] } })
    t.advance(MINUTE)
    await publish() // adds up the tallies
    t.advance(5 * MINUTE)
    await publish(['ranking'])

    expect([RANKING.usedWeight, RANKING.popularLikeWeight]).toEqual([50, 150])
    // liked 150 > copied 50 = used 50 (the newer one first) > seen 3 > then the untouched ones, newest first (quietNew,
    // quietOld, then the two from the first test: image was approved after productive).
    const expected = [ids.liked, ids.copied, ids.used, ids.seen, ids.quietNew, ids.quietOld, ids.image, ids.productive]
    expect((await wholeList('popular', 'all')).ids).toEqual(expected)
    // A category list uses the same order for its own prompts.
    expect((await wholeList('popular', 'image')).ids).toEqual(expected.filter((id) => id !== ids.productive))
    expect((await wholeList('popular', 'productivity')).ids).toEqual([ids.productive])
  })

  it('lists every live prompt past 5 pages, in All and in each category; a shorter list loses its last pages', async () => {
    // 110 more live prompts (half Productivity, half Writing), plus some that must never show.
    const author = await t.creator('bulk')
    expect(author).toBeTruthy()
    const { rows } = await t.db.query<{ id: string }>(`SELECT id FROM users WHERE handle = 'bulk'`)
    await t.db.query(
      `INSERT INTO prompts (id, author_id, status, title, slug, type, what_it_does, body, content_hash,
                            submitted_at, published_at, live_at)
       SELECT 'B' || lpad(g::text, 9, '0'), $1, 'published', 'Bulk prompt ' || g, 'bulk-prompt-' || g,
              CASE WHEN g % 2 = 0 THEN 'productivity' ELSE 'writing' END,
              'A prompt to fill the lists.', 'Bulk prompt body number ' || g, 'bulk-hash-' || g,
              $2::timestamptz - make_interval(days => 3, mins => g), $2::timestamptz - make_interval(days => 3, mins => g),
              $2::timestamptz - make_interval(days => 3, mins => g)
       FROM generate_series(1, 110) AS g`,
      [rows[0]!.id, t.now()],
    )
    await t.db.query(
      `INSERT INTO prompts (id, author_id, status, title, slug, type, what_it_does, body, content_hash)
       SELECT 'H' || lpad(g::text, 9, '0'), $1, CASE WHEN g % 2 = 0 THEN 'pending' ELSE 'rejected' END,
              'Hidden prompt ' || g, 'hidden-prompt-' || g, 'productivity', 'Must never show.',
              'Hidden prompt body number ' || g, 'hidden-hash-' || g
       FROM generate_series(1, 6) AS g`,
      [rows[0]!.id],
    )
    t.advance(MINUTE)
    await publish(['ranking'])

    const live = await liveIds()
    expect(live.length).toBe(118)
    const hidden = Array.from({ length: 6 }, (_, i) => `H${String(i + 1).padStart(9, '0')}`)
    const pages = Math.ceil(live.length / FEED_LIMITS.pageSize)
    expect(pages).toBeGreaterThan(5)
    for (const sort of SORT_KEYS) {
      const all = await wholeList(sort, 'all')
      expect(all.pages, sort).toBe(pages)
      expect(all.total, sort).toBe(live.length)
      expect(new Set(all.ids).size, `${sort}: no prompt twice`).toBe(all.ids.length)
      expect(sorted(all.ids), `${sort}/all has every live prompt`).toEqual(sorted(live))
      for (const type of ['productivity', 'writing'] as const) {
        const list = await wholeList(sort, type)
        expect(sorted(list.ids), `${sort}/${type}`).toEqual(sorted(await liveIds(type)))
        expect(
          list.ids.filter((id) => hidden.includes(id)),
          `${sort}/${type}: nothing waiting or rejected`,
        ).toEqual([])
      }
      expect(
        all.ids.filter((id) => hidden.includes(id)),
        `${sort}/all: nothing waiting or rejected`,
      ).toEqual([])
    }
    // The feed files tell the CDN to keep them only briefly (see CACHE.lists).
    expect(cacheRules.get(FILE_PATHS.feed('popular', 'all', 1))).toBe(CACHE.lists)
    expect(cacheRules.get(FILE_PATHS.feed('popular', 'all', pages))).toBe(CACHE.lists)
    expect(cacheRules.get(FILE_PATHS.trending('week'))).toBe(CACHE.lists)

    // Take the last page's worth away: every All list is a page shorter, and its old last page is gone.
    const lastPage = (await readFeed('popular', 'all', pages))!
    const admin = await t.admin()
    for (const card of lastPage.items) {
      const res = await t.request('POST', `/api/admin/prompts/${card.id}/remove`, {
        token: admin,
        body: { reason: 'Test removal' },
      })
      expect(res.status).toBe(200)
    }
    t.advance(MINUTE)
    await publish()
    const remaining = await liveIds()
    expect(remaining.length).toBe(live.length - lastPage.items.length)
    for (const sort of SORT_KEYS) {
      expect(await readPublic(FILE_PATHS.feed(sort, 'all', pages)), `${sort}/all page ${pages}`).toBeNull()
      const all = await wholeList(sort, 'all')
      expect(all.pages).toBe(pages - 1)
      expect(sorted(all.ids)).toEqual(sorted(remaining))
    }
  }, 120_000)
})

describe('the file writer', () => {
  it('writes a file again when only its cache rule changed, so the CDN gets the new rule', async () => {
    const writer = new FileWriter(t.db, t.storage, new Map(), t.now())
    const content = { hello: 'world' }
    expect(await writer.json('data/test/rule.json', content, 'public, max-age=60')).toBe(true)
    expect(await writer.json('data/test/rule.json', content, 'public, max-age=60')).toBe(false)
    expect(await writer.json('data/test/rule.json', content, CACHE.lists)).toBe(true)
    expect(await writer.text('data/test/rule.txt', 'x', 'text/plain', 'a')).toBe(true)
    expect(await writer.text('data/test/rule.txt', 'x', 'text/plain', 'b')).toBe(true)
  })
})
