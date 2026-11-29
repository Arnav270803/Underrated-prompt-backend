/** Skills are counted like prompts: by ID, through the same heartbeat and the same publisher run. Nothing else changes. */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  creatorFileSchema,
  FILE_PATHS,
  promptStatsFileSchema,
  skillFileSchema,
  skillStatsFileSchema,
  skillsFileSchema,
} from '../src/contract/files'
import { DAY, MINUTE, SECOND } from '../src/core/time'
import { runPublisher } from '../src/publisher/run'
import { type ImportItemInput, importItems, importRequest } from '../src/services/imports'
import { createTestApp, type TestApp } from './helpers/app'

let t: TestApp
let promptId: string
let one: string
let two: string

const skill = (name: string, publishedAt: string): ImportItemInput => ({
  kind: 'skill',
  key: `github:a/${name}:SKILL.md`,
  name,
  type: 'coding',
  whatItDoes: `Does what ${name} does, and nothing else.`,
  body: `---\nname: ${name}\n---\n`,
  install: [{ label: 'CLI', command: `npx skills add a/${name}` }],
  credit: { authors: [{ name: 'a' }], sourceUrl: `https://github.com/a/${name}/blob/main/SKILL.md`, license: 'MIT' },
  publishedAt,
})

beforeAll(async () => {
  t = await createTestApp()
  promptId = await t.publish({}, 'visitor.one')
  const { results } = await importItems(
    t.deps,
    importRequest.parse({
      items: [skill('older', '2026-11-10T00:00:00.000Z'), skill('newer', '2026-11-11T00:00:00.000Z')],
    }).items,
  )
  ;[one, two] = results.map((result) => result.id!) as [string, string]
  await publish()
})
afterAll(async () => {
  await t.close()
})

async function publish(force?: Parameters<typeof runPublisher>[1]) {
  t.advance(MINUTE)
  return runPublisher(t.deps, force)
}
const json = async (key: string) => JSON.parse(await readFile(join(t.root, 'public', key), 'utf8'))
const skillStats = async () => skillStatsFileSchema.parse(await json(FILE_PATHS.skillStats)).skills
const promptStats = async () => promptStatsFileSchema.parse(await json(FILE_PATHS.promptStats)).prompts
const order = async () => skillsFileSchema.parse(await json(FILE_PATHS.skills)).items.map((card) => card.name)

const report = (visitor: string, body: { seen?: string[]; used?: string[] }) =>
  t.request('POST', '/api/presence', { visitor, body })

describe('counting', () => {
  it('a skill’s impressions and uses count once per browser per day, in one batch with prompts’', async () => {
    const visitor = await t.visitor('192.0.2.1')
    t.advance(30 * SECOND)
    await report(visitor, { seen: [one, two, promptId], used: [one, promptId] })
    await report(visitor, { seen: [one], used: [one] }) // again, the same day
    const waiting = await t.db.query<{ kind: string; n: number }>(
      'SELECT kind, cardinality(prompt_ids) AS n FROM tally_batches ORDER BY kind',
    )
    expect(waiting.rows).toEqual([
      { kind: 'impression', n: 3 },
      { kind: 'used', n: 2 },
    ])
    const result = await publish()
    expect(result.tallies).toBe(5)
    // [used, impressions]
    expect(await skillStats()).toEqual({ [one]: [1, 1], [two]: [0, 1] })
    // [likes, copies, used, impressions]: the prompt's, as ever.
    expect(await promptStats()).toEqual({ [promptId]: [0, 0, 1, 1] })
    expect((await t.db.query('SELECT 1 FROM tally_batches')).rowCount).toBe(0)

    t.advance(DAY)
    await report(visitor, { used: [one] }) // another day
    await publish()
    expect((await skillStats())[one]).toEqual([2, 1])
  })

  it('a closing page’s beacon counts them too', async () => {
    const visitor = await t.visitor('192.0.2.2')
    const beacon = await t.request('POST', '/api/presence', {
      body: { visitorId: visitor, leaving: true, used: [two] },
    })
    expect(beacon.status).toBe(204)
    await publish()
    expect((await skillStats())[two]).toEqual([1, 1])
  })

  it('only published skills count, and only from browsers that count', async () => {
    const before = await skillStats()
    const visitor = await t.visitor('192.0.2.3')
    await t.db.query(`UPDATE skills SET status = 'pending' WHERE id = $1`, [two])
    await report(visitor, { seen: [two, 'ZZZZZZZZZZ'], used: [two] })
    await t.db.query(`UPDATE skills SET status = 'published' WHERE id = $1`, [two])
    // The smoke test's browser, and one that keeps no ID.
    const smoke = { 'user-agent': 'Mozilla/5.0 (underrated-smoke; smoke test) Chrome/142.0' }
    const body = { seen: [one], used: [one] }
    await t.request('POST', '/api/presence', { visitor: randomUUID(), body, headers: smoke })
    await t.request('POST', '/api/presence', { visitor: randomUUID(), body: { ...body, temporary: true } })
    await publish()
    expect(await skillStats()).toEqual(before)
  })

  it('what a skill can’t have is refused: likes, copies, reports', async () => {
    const visitor = await t.visitor('192.0.2.4')
    expect((await t.request('PUT', `/api/prompts/${one}/like`, { visitor })).status).toBe(404)
    expect((await t.request('POST', `/api/prompts/${one}/copy`, { visitor })).status).toBe(404)
    const reason = 'Spam or self-promotion'
    const reported = await t.request('POST', '/api/reports', { visitor, body: { promptId: one, reason } })
    expect(reported.status).toBe(404)
  })
})

describe('the list', () => {
  it('is most popular first (impressions + 50 × used), newer first on ties', async () => {
    await t.db.query('UPDATE skill_stats SET impressions = 0, used = 0')
    await publish({ force: ['ranking'] })
    expect(await order()).toEqual(['newer', 'older'])
    await t.db.query('UPDATE skill_stats SET impressions = 49 WHERE skill_id = $1', [two])
    await t.db.query('UPDATE skill_stats SET used = 1 WHERE skill_id = $1', [one])
    await publish({ force: ['ranking'] })
    expect(await order()).toEqual(['older', 'newer'])
  })

  it('follows the poster’s name and handle, and so do the pages', async () => {
    await t.db.query(`UPDATE users SET display_name = 'The Site' WHERE handle = 'underrated'`)
    const { rows } = await t.db.query<{ id: string }>(`SELECT id FROM users WHERE handle = 'underrated'`)
    await t.db.query(`INSERT INTO outbox (kind, ref, payload) VALUES ('author', $1, '{"oldHandle":"underrated"}')`, [
      rows[0]!.id,
    ])
    await publish()
    const { items } = skillsFileSchema.parse(await json(FILE_PATHS.skills))
    expect(items.every((card) => card.author.displayName === 'The Site')).toBe(true)
    expect(skillFileSchema.parse(await json(FILE_PATHS.skill(one))).skill.author.displayName).toBe('The Site')
    // Someone with skills only has a page as well: what they posted, and no prompts.
    const creator = creatorFileSchema.parse(await json(FILE_PATHS.creator('underrated')))
    expect([creator.prompts, creator.skills?.length, creator.totals.prompts]).toEqual([[], 2, 0])
  })
})
