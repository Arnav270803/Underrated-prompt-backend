/**
 * The creator pass: what it says about a creator's approved prompts (totals, what they make, badges), and how the
 * publisher puts that into their file.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PromptType } from '../src/contract/catalog'
import {
  BADGE_IDS,
  BADGE_RULES,
  type BadgeId,
  type CreatorItem,
  creatorMakes,
  creatorTotals,
  earnedBadges,
  MAX_BADGES,
  summarizeCreator,
} from '../src/contract/creator'
import {
  type CreatorFile,
  creatorFileSchema,
  FILE_PATHS,
  type PromptStatsFile,
  promptStatsFileSchema,
} from '../src/contract/files'
import { HOUR, MINUTE } from '../src/core/time'
import { type PublisherTask, runPublisher } from '../src/publisher/run'
import { createTestApp, promptInput, type TestApp } from './helpers/app'

/** An approved prompt, as the pass sees it. */
function item(options: Partial<Omit<CreatorItem, 'stats'>> & { stats?: Partial<CreatorItem['stats']> } = {}) {
  const { stats, ...rest } = options
  return {
    type: 'image' as PromptType,
    variables: [],
    showsResult: false,
    ...rest,
    stats: { likes: 0, copies: 0, impressions: 0, used: 0, ...stats },
  } satisfies CreatorItem
}
const several = (count: number, options: Parameters<typeof item>[0] = {}) =>
  Array.from({ length: count }, () => item(options))
const has = (badge: BadgeId, items: CreatorItem[]) => earnedBadges(items).includes(badge)

describe('totals', () => {
  it('are the sums over every prompt', () => {
    const items = [
      item({ stats: { likes: 3, copies: 1, impressions: 400, used: 20 } }),
      item({ stats: { likes: 0, copies: 5, impressions: 12, used: 9 } }),
      item(),
    ]
    expect(creatorTotals(items)).toEqual({ prompts: 3, likes: 3, copies: 6, impressions: 412, used: 29 })
    expect(creatorTotals([])).toEqual({ prompts: 0, likes: 0, copies: 0, impressions: 0, used: 0 })
  })
})

describe('what they make', () => {
  const mix = (...parts: Array<[PromptType, number]>) =>
    creatorMakes(parts.flatMap(([type, count]) => several(count, { type })))

  it('is the share of each category, biggest first, in whole percents that make 100', () => {
    expect(mix(['writing', 1], ['image', 7], ['fun', 2])).toEqual([
      { type: 'image', percent: 70 },
      { type: 'fun', percent: 20 },
      { type: 'writing', percent: 10 },
    ])
    expect(mix(['coding', 1], ['audio', 1], ['video', 1])).toEqual([
      { type: 'audio', percent: 34 },
      { type: 'coding', percent: 33 },
      { type: 'video', percent: 33 },
    ])
    expect(mix(['productivity', 1])).toEqual([{ type: 'productivity', percent: 100 }])
    expect(creatorMakes([])).toEqual([])
  })

  it('always adds up to 100, and leaves out what is under one percent', () => {
    for (const counts of [[1], [2, 1], [3, 3, 1], [1, 1, 1, 1, 1, 1, 1], [997, 2, 1], [13, 11, 7, 5, 3, 2]]) {
      const types: PromptType[] = ['image', 'video', 'writing', 'coding', 'audio', 'learning', 'business']
      const shares = mix(...counts.map((count, i): [PromptType, number] => [types[i]!, count]))
      expect(
        shares.reduce((sum, s) => sum + s.percent, 0),
        counts.join(),
      ).toBe(100)
      expect(shares.every((s) => s.percent >= 1)).toBe(true)
      expect(shares).toEqual([...shares].sort((a, b) => b.percent - a.percent))
    }
  })
})

describe('badges', () => {
  it('Hidden gem: few have seen it, and a fifth of them liked or copied it', () => {
    const { minSeen, maxSeen, minRate } = BADGE_RULES.hiddenGem
    const gem = (impressions: number, likes: number, copies = 0, used = 0) =>
      has('hidden-gem', [item(), item({ stats: { impressions, likes, copies, used } })])
    expect(gem(100, 100 * minRate)).toBe(true)
    expect(gem(100, 100 * minRate - 1)).toBe(false)
    expect(gem(100, 5, 15)).toBe(true) // likes and copies together
    // Too few have seen it to tell, or too many for it to be hidden.
    expect(gem(minSeen, minSeen)).toBe(true)
    expect(gem(minSeen - 1, minSeen)).toBe(false)
    expect(gem(maxSeen, maxSeen)).toBe(true)
    expect(gem(maxSeen + 1, maxSeen + 1)).toBe(false)
    // Whoever used it has seen it, however they got there.
    expect(gem(0, 10, 0, 50)).toBe(true)
    expect(gem(30, 10, 0, 500)).toBe(false)
  })

  it('Crowd favorite: used by a hundred people, all prompts together', () => {
    const half = BADGE_RULES.crowdFavorite.minUsed / 2
    expect(has('crowd-favorite', several(2, { stats: { used: half } }))).toBe(true)
    expect(has('crowd-favorite', [item({ stats: { used: half } }), item({ stats: { used: half - 1 } })])).toBe(false)
  })

  it('Fill-in maker: at least three prompts with blanks, and half of all', () => {
    const blanks = { variables: ['topic'] }
    expect(has('fill-in-maker', several(3, blanks))).toBe(true)
    expect(has('fill-in-maker', several(2, blanks))).toBe(false)
    expect(has('fill-in-maker', [...several(3, blanks), ...several(3)])).toBe(true)
    expect(has('fill-in-maker', [...several(3, blanks), ...several(4)])).toBe(false)
  })

  it('All-rounder: at least three categories, none of them most of it', () => {
    const of = (...counts: Array<[PromptType, number]>) => counts.flatMap(([type, count]) => several(count, { type }))
    expect(has('all-rounder', of(['image', 7], ['fun', 2], ['writing', 1]))).toBe(true)
    expect(has('all-rounder', of(['image', 1], ['fun', 1], ['writing', 1]))).toBe(true)
    expect(has('all-rounder', of(['image', 5], ['fun', 5]))).toBe(false)
    expect(has('all-rounder', of(['image', 6], ['fun', 1], ['writing', 1]))).toBe(true) // exactly 75%
    expect(has('all-rounder', of(['image', 8], ['fun', 1], ['writing', 1]))).toBe(false)
  })

  it('Specialist: at least five prompts of one kind, and four fifths of all; never also an All-rounder', () => {
    const of = (image: number, fun = 0, writing = 0) => [
      ...several(image),
      ...several(fun, { type: 'fun' }),
      ...several(writing, { type: 'writing' }),
    ]
    expect(has('specialist', of(5))).toBe(true)
    expect(has('specialist', of(4))).toBe(false)
    expect(has('specialist', of(8, 1, 1))).toBe(true)
    expect(has('specialist', of(7, 2))).toBe(false)
    for (let image = 0; image <= 12; image++) {
      for (let fun = 0; fun <= 4; fun++) {
        for (let writing = 0; writing <= 4; writing++) {
          const badges = earnedBadges(of(image, fun, writing))
          expect(badges.includes('specialist') && badges.includes('all-rounder')).toBe(false)
        }
      }
    }
  })

  it('Show-and-tell: at least three prompts, every one with a result to show', () => {
    expect(has('show-and-tell', several(3, { showsResult: true }))).toBe(true)
    expect(has('show-and-tell', several(2, { showsResult: true }))).toBe(false)
    expect(has('show-and-tell', [...several(5, { showsResult: true }), item()])).toBe(false)
  })

  it('a pass shows the first three earned, always in the same order; nothing approved, no badges', () => {
    const everything = [
      ...several(4, { variables: ['topic'], showsResult: true, stats: { used: 40 } }),
      item({ type: 'fun', variables: ['x'], showsResult: true, stats: { impressions: 50, likes: 25 } }),
      item({ type: 'writing', showsResult: true }),
    ]
    expect(earnedBadges(everything)).toEqual([
      'hidden-gem',
      'crowd-favorite',
      'fill-in-maker',
      'all-rounder',
      'show-and-tell',
    ])
    expect(summarizeCreator(everything).badges).toEqual(['hidden-gem', 'crowd-favorite', 'fill-in-maker'])
    expect(summarizeCreator([...everything].reverse()).badges).toEqual(summarizeCreator(everything).badges)
    expect(MAX_BADGES).toBe(3)
    expect(new Set(BADGE_IDS).size).toBe(BADGE_IDS.length)
    expect(earnedBadges([])).toEqual([])
    expect(summarizeCreator([])).toEqual({ totals: creatorTotals([]), makes: [], badges: [] })
  })
})

describe("a creator's file", () => {
  let t: TestApp
  const ids: Record<string, string> = {}

  const publish = (force?: PublisherTask[]) => runPublisher(t.deps, { force })
  const read = async <T>(key: string, schema: { parse(value: unknown): T }) =>
    schema.parse(JSON.parse(await readFile(join(t.root, 'public', key), 'utf8')))
  const creatorFile = (handle: string): Promise<CreatorFile> => read(FILE_PATHS.creator(handle), creatorFileSchema)
  const counters = async () => (await read<PromptStatsFile>(FILE_PATHS.promptStats, promptStatsFileSchema)).prompts

  /** One browser's impressions and uses. Each call is another browser. */
  let browsers = 0
  async function visit(events: { seen?: string[]; used?: string[]; like?: string; copy?: string }) {
    browsers += 1
    const visitor = await t.visitor(`198.51.100.${browsers % 250}`)
    await t.request('POST', '/api/presence', {
      visitor,
      body: { seen: events.seen ?? [], used: events.used ?? [] },
    })
    if (events.like) await t.request('PUT', `/api/prompts/${events.like}/like`, { visitor })
    if (events.copy) await t.request('POST', `/api/prompts/${events.copy}/copy`, { visitor })
  }

  /** [likes, copies, used, impressions] of these prompts added up, as the counters file has them. */
  async function sums(...prompts: string[]) {
    const all = await counters()
    const rows = prompts.map((id) => all[id]!)
    const sum = (i: number) => rows.reduce((total, row) => total + row[i]!, 0)
    return { prompts: prompts.length, likes: sum(0), copies: sum(1), used: sum(2), impressions: sum(3) }
  }

  beforeAll(async () => {
    t = await createTestApp()
    ids.photo = await t.publish({ type: 'image', sampleOutput: 'A photo' }, 'kai')
    ids.story = await t.publish({ type: 'fun', sampleOutput: 'A story' }, 'kai')
    ids.letter = await t.publish({ type: 'writing' }, 'kai')
    ids.other = await t.publish(
      { type: 'coding', body: 'A prompt by someone else, with no blanks at all in it.' },
      'mia',
    )
    await publish()
  })
  afterAll(async () => {
    await t.close()
  })

  it('starts at zero, with the mix and the badges of the prompts in it', async () => {
    const file = await creatorFile('kai')
    expect(file.totals).toEqual({ prompts: 3, likes: 0, copies: 0, impressions: 0, used: 0 })
    expect(file.makes.map((m) => m.percent)).toEqual([34, 33, 33])
    // Three prompts with blanks, in three categories. (One shows no result.)
    expect(file.badges).toEqual(['fill-in-maker', 'all-rounder'])
    expect(file.profile.avatarUrl).toBeNull()
    expect((await creatorFile('mia')).badges).toEqual([])
  })

  it('adds up the counters of every approved prompt, and only those', async () => {
    await visit({ seen: [ids.photo!, ids.story!, ids.other!], used: [ids.photo!], like: ids.photo })
    await visit({ seen: [ids.photo!, ids.letter!], used: [ids.letter!, ids.other!], copy: ids.story })
    await visit({ seen: [ids.photo!, ids.story!, ids.letter!] })
    // Waiting and turned down: theirs, but not public, whatever numbers they might have.
    const token = await t.creator('kai')
    for (const decision of ['waiting', 'rejected']) {
      const { json } = await t.request('POST', '/api/prompts', { token, body: promptInput() })
      if (decision === 'rejected') {
        await t.request('POST', `/api/admin/prompts/${json.id}/reject`, { token: await t.admin() })
      }
      await t.db.query(
        'INSERT INTO prompt_stats (prompt_id, likes, copies, impressions, used) VALUES ($1, 1000, 1000, 1000, 1000)',
        [json.id],
      )
    }
    t.advance(HOUR)
    await publish()

    const kai = await creatorFile('kai')
    expect(kai.totals).toEqual({ prompts: 3, likes: 1, copies: 1, impressions: 7, used: 3 })
    expect(kai.totals).toEqual(await sums(ids.photo!, ids.story!, ids.letter!))
    expect((await creatorFile('mia')).totals).toEqual(await sums(ids.other!))
    expect(kai.prompts).toHaveLength(3)
  })

  it('is rewritten once an hour when its counters moved, and not otherwise', async () => {
    t.advance(MINUTE)
    await visit({ seen: [ids.other!] })
    const before = await creatorFile('mia')
    // Counted straight away, for the cards; the creator's file follows with the hour.
    const soon = await publish(['ranking'])
    expect((await counters())[ids.other!]![3]).toBe(before.totals.impressions + 1)
    expect(soon.written.filter((key) => key.startsWith('data/u/'))).toEqual([])

    t.advance(HOUR)
    const hourly = await publish()
    expect(hourly.tasks).toContain('hourly')
    // Only the one whose numbers changed.
    expect(hourly.written.filter((key) => key.startsWith('data/u/'))).toEqual([FILE_PATHS.creator('mia')])
    expect((await creatorFile('mia')).totals.impressions).toBe(before.totals.impressions + 1)

    t.advance(HOUR)
    const quiet = await publish()
    expect(quiet.tasks).toContain('hourly')
    expect(quiet.written.filter((key) => key.startsWith('data/u/'))).toEqual([])
  })

  it('loses a removed prompt at once: its numbers, its share and the badges it earned', async () => {
    const res = await t.request('POST', `/api/admin/prompts/${ids.letter}/remove`, {
      token: await t.admin(),
      body: { reason: 'Test removal' },
    })
    expect(res.status).toBe(200)
    await publish()
    const kai = await creatorFile('kai')
    expect(kai.totals).toEqual(await sums(ids.photo!, ids.story!))
    expect(kai.totals.prompts).toBe(2)
    expect(kai.makes).toEqual([
      { type: 'fun', percent: 50 },
      { type: 'image', percent: 50 },
    ])
    expect(kai.badges).toEqual([])
  })

  it('still updates after a first run from before there were totals (every creator, once)', async () => {
    // What the publisher remembered before: the hour alone.
    await t.db.query(`UPDATE app_state SET value = value - 'at' WHERE key = 'publisher:hourly'`)
    await t.db.query(`UPDATE published_files SET hash = 'before' WHERE key LIKE 'data/u/%'`)
    t.advance(HOUR)
    const result = await publish()
    expect(result.written).toEqual(expect.arrayContaining([FILE_PATHS.creator('kai'), FILE_PATHS.creator('mia')]))
  })

  it("the same rules give the creator's own numbers, from the list only they can read", async () => {
    const { json } = await t.request('GET', '/api/me/prompts', { token: await t.creator('kai') })
    const statuses = json.items.map((s: { status: string }) => s.status).sort()
    expect(statuses).toEqual(['pending', 'published', 'published', 'rejected', 'removed'])
    const approved = json.items.filter((s: { status: string }) => s.status === 'published')
    const mine = summarizeCreator(
      approved.map(
        (s: { type: PromptType; variables: string[]; sampleOutput?: string; stats: CreatorItem['stats'] }) => ({
          type: s.type,
          variables: s.variables,
          showsResult: Boolean(s.sampleOutput),
          stats: s.stats,
        }),
      ),
    )
    const { totals, makes, badges } = await creatorFile('kai')
    expect(mine).toEqual({ totals, makes, badges })
  })
})
