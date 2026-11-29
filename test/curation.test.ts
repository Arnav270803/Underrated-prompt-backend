/** Admin: the Admin choice flag and the credits on prompts and skills, and taking a skill down. */
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FILE_PATHS, feedFileSchema, promptFileSchema, skillFileSchema, skillsFileSchema } from '../src/contract/files'
import { curationResponse, queueResponse } from '../src/contract/schemas'
import { MINUTE } from '../src/core/time'
import { runPublisher } from '../src/publisher/run'
import { importItems, importRequest } from '../src/services/imports'
import { createTestApp, promptInput, type TestApp } from './helpers/app'

let t: TestApp
let admin: string
let promptId: string
let skillId: string

const CREDIT = {
  authors: [
    { name: 'ann', url: 'https://github.com/ann' },
    { name: 'Ben Camp', url: '' },
  ],
  sourceUrl: 'https://github.com/ann/prompts/blob/main/one.md',
  license: 'CC-BY-4.0',
  licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
  changes: 'Word for word.',
  notice: 'By ann and Ben Camp.',
}
/** The same, as it is published: what is empty is left out. */
const PUBLISHED = { ...CREDIT, authors: [{ name: 'ann', url: 'https://github.com/ann' }, { name: 'Ben Camp' }] }

beforeAll(async () => {
  t = await createTestApp()
  admin = await t.admin()
  promptId = await t.publish({ title: 'A visitor’s own prompt', type: 'fun' }, 'visitor.one')
  const { results } = await importItems(
    t.deps,
    importRequest.parse({
      items: [
        {
          kind: 'skill',
          key: 'github:a/b:SKILL.md',
          name: 'quiz-maker',
          type: 'learning',
          whatItDoes: 'Makes quizzes from whatever you read.',
          body: '---\nname: quiz-maker\n---\n# Quiz maker\n',
          install: [{ label: 'CLI', command: 'npx skills add a/b' }],
          credit: { authors: [{ name: 'a' }], sourceUrl: 'https://github.com/a/b/blob/main/SKILL.md', license: 'MIT' },
          publishedAt: t.now().toISOString(),
        },
      ],
    }).items,
  )
  skillId = results[0]!.id!
  await publish()
})
afterAll(async () => {
  await t.close()
})

const publish = async () => {
  t.advance(MINUTE)
  return runPublisher(t.deps)
}
const patch = (path: string, body: unknown, token: string | undefined = admin) =>
  t.request('PATCH', `/api/admin/${path}`, { token, body })
const list = async (q = '') => {
  const res = await t.request('GET', `/api/admin/choice${q ? `?q=${encodeURIComponent(q)}` : ''}`, { token: admin })
  expect(res.status).toBe(200)
  return curationResponse.parse(res.json).items
}
const json = async (key: string) => JSON.parse(await readFile(join(t.root, 'public', key), 'utf8'))
const exists = (key: string) => stat(join(t.root, 'public', key)).then(Boolean, () => false)
const log = async () =>
  (
    await t.db.query<{ action: string; target_type: string; target_id: string; detail: object }>(
      `SELECT action, target_type, target_id, detail FROM admin_log WHERE action IN ('curate', 'remove') ORDER BY id`,
    )
  ).rows

describe('access', () => {
  it('refuses everyone but admins, and changes nothing', async () => {
    const creator = await t.creator('plain')
    const routes: Array<[method: string, path: string, body?: unknown]> = [
      ['GET', '/api/admin/choice'],
      ['PATCH', `/api/admin/prompts/${promptId}`, { adminChoice: true }],
      ['PATCH', `/api/admin/skills/${skillId}`, { adminChoice: false }],
      ['POST', `/api/admin/skills/${skillId}/remove`, { reason: 'nope nope' }],
    ]
    for (const [method, path, body] of routes) {
      expect((await t.request(method, path, { token: creator, body })).status, `${method} ${path}`).toBe(403)
      expect((await t.request(method, path, { body })).status, `${method} ${path} signed out`).toBe(401)
    }
    expect(await log()).toEqual([])
    // The creator of a prompt can't pick or credit their own either.
    const own = { ...promptInput(), adminChoice: true, credit: CREDIT }
    const submitted = await t.request('POST', '/api/prompts', { token: creator, body: own })
    expect(submitted.status).toBe(201)
    expect([submitted.json.adminChoice, submitted.json.credit]).toEqual([undefined, undefined])
    const { rows } = await t.db.query('SELECT admin_choice, credit_authors FROM prompts WHERE id = $1', [
      submitted.json.id,
    ])
    expect(rows[0]).toEqual({ admin_choice: false, credit_authors: null })
  })
})

describe('the Admin choice flag', () => {
  it('lists what is picked or credited, and finds anything published by its title or ID', async () => {
    expect((await list()).map((item) => [item.kind, item.id])).toEqual([['skill', skillId]])
    expect((await list())[0]).toMatchObject({
      title: 'quiz-maker',
      adminChoice: true,
      author: { handle: 'underrated' },
    })
    const found = await list('VISITOR')
    expect(found).toMatchObject([{ kind: 'prompt', id: promptId, adminChoice: false, credit: null }])
    expect((await list(promptId)).map((item) => item.id)).toEqual([promptId])
    expect((await list('quiz')).map((item) => item.kind)).toEqual(['skill'])
    expect(await list('100%_nothing')).toEqual([])
  })

  it('is switched on and off, and the site follows', async () => {
    expect((await patch(`prompts/${promptId}`, { adminChoice: true })).json).toEqual({ ok: true })
    await publish()
    const choice = async () =>
      feedFileSchema.parse(await json(FILE_PATHS.feed('popular', 'choice', 1))).items.map((card) => card.id)
    expect(await choice()).toEqual([promptId])
    expect(promptFileSchema.parse(await json(FILE_PATHS.prompt(promptId))).prompt.adminChoice).toBe(true)
    // It is still on All and in its category.
    for (const scope of ['all', 'fun'] as const) {
      const feed = feedFileSchema.parse(await json(FILE_PATHS.feed('popular', scope, 1)))
      expect(feed.items.find((card) => card.id === promptId)?.adminChoice, scope).toBe(true)
    }
    expect((await list()).map((item) => item.id)).toContain(promptId)

    expect((await patch(`prompts/${promptId}`, { adminChoice: false })).status).toBe(200)
    await publish()
    expect(await choice()).toEqual([])
    expect(promptFileSchema.parse(await json(FILE_PATHS.prompt(promptId))).prompt).not.toHaveProperty('adminChoice')
    expect((await list()).map((item) => item.id)).not.toContain(promptId)

    await patch(`skills/${skillId}`, { adminChoice: false })
    await publish()
    expect(skillsFileSchema.parse(await json(FILE_PATHS.skills)).items[0]).not.toHaveProperty('adminChoice')
    await patch(`skills/${skillId}`, { adminChoice: true })
    await publish()
    expect(skillsFileSchema.parse(await json(FILE_PATHS.skills)).items[0]!.adminChoice).toBe(true)
  })

  it('is written to the log', async () => {
    expect((await log()).slice(0, 2)).toEqual([
      { action: 'curate', target_type: 'prompt', target_id: promptId, detail: { adminChoice: true } },
      { action: 'curate', target_type: 'prompt', target_id: promptId, detail: { adminChoice: false } },
    ])
  })
})

describe('credits', () => {
  it('are edited on a prompt and on a skill, without touching the flag', async () => {
    expect((await patch(`prompts/${promptId}`, { credit: CREDIT })).status).toBe(200)
    expect((await patch(`skills/${skillId}`, { credit: CREDIT })).status).toBe(200)
    const items = await list()
    expect(items.map((item) => [item.kind, item.adminChoice, item.credit])).toEqual(
      expect.arrayContaining([
        ['prompt', false, PUBLISHED],
        ['skill', true, PUBLISHED],
      ]),
    )
    await publish()
    const { prompt } = promptFileSchema.parse(await json(FILE_PATHS.prompt(promptId)))
    expect(prompt.credit).toEqual(PUBLISHED)
    // Who posted it stays who posted it.
    expect(prompt.author.handle).toBe('visitor.one')
    expect(skillFileSchema.parse(await json(FILE_PATHS.skill(skillId))).skill.credit).toEqual(PUBLISHED)
    const detail = (await log()).at(-1)!.detail
    expect(detail).toEqual({ credit: ['ann', 'Ben Camp'] })
  })

  it('everything but the authors is optional, and null takes the credit away', async () => {
    expect((await patch(`prompts/${promptId}`, { credit: { authors: [{ name: 'ann' }] } })).status).toBe(200)
    await publish()
    const read = async () => promptFileSchema.parse(await json(FILE_PATHS.prompt(promptId))).prompt
    expect((await read()).credit).toEqual({ authors: [{ name: 'ann' }] })
    expect((await patch(`prompts/${promptId}`, { credit: null })).status).toBe(200)
    await publish()
    expect(await read()).not.toHaveProperty('credit')
    const { rows } = await t.db.query(
      `SELECT credit_authors, credit_source_url, credit_license, credit_license_url, credit_changes, credit_notice
       FROM prompts WHERE id = $1`,
      [promptId],
    )
    expect(Object.values(rows[0]!)).toEqual([null, null, null, null, null, null])
  })

  it('are refused when they make no sense', async () => {
    const bad: unknown[] = [
      {},
      { adminChoice: 'yes' },
      { credit: {} },
      { credit: { authors: [] } },
      { credit: { authors: [{ name: ' ' }] } },
      { credit: { authors: Array.from({ length: 11 }, () => ({ name: 'a' })) } },
      { credit: { authors: [{ name: 'a', url: 'javascript:alert(1)' }] } },
      { credit: { ...CREDIT, sourceUrl: 'github.com/ann' } },
      { credit: { ...CREDIT, licenseUrl: 'data:text/html,x' } },
      { credit: { ...CREDIT, notice: 'x'.repeat(6001) } },
    ]
    for (const body of bad) {
      const res = await patch(`prompts/${promptId}`, body)
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400)
    }
    // Only what is published, and only what it is.
    for (const path of [
      'prompts/ZZZZZZZZZZ',
      'skills/ZZZZZZZZZZ',
      'prompts/x',
      `prompts/${skillId}`,
      `skills/${promptId}`,
    ]) {
      expect((await patch(path, { adminChoice: true })).status, path).toBe(404)
    }
    const waiting = await t.request('POST', '/api/prompts', { token: await t.creator('waits'), body: promptInput() })
    expect((await patch(`prompts/${waiting.json.id}`, { adminChoice: true })).status).toBe(404)
  })
})

describe('taking a skill down', () => {
  it('needs a reason, and removes it everywhere', async () => {
    const remove = (id: string, body?: unknown) =>
      t.request('POST', `/api/admin/skills/${id}/remove`, { token: admin, body })
    expect((await remove(skillId, {})).status).toBe(400)
    expect((await remove('ZZZZZZZZZZ', { reason: 'Not wanted' })).status).toBe(404)
    expect((await remove(skillId, { reason: 'Not wanted' })).json).toEqual({ ok: true })
    expect((await remove(skillId, { reason: 'Not wanted' })).status).toBe(409)
    expect((await log()).at(-1)).toEqual({
      action: 'remove',
      target_type: 'skill',
      target_id: skillId,
      detail: { reason: 'Not wanted' },
    })
    await publish()
    expect(skillsFileSchema.parse(await json(FILE_PATHS.skills)).items).toEqual([])
    for (const key of [FILE_PATHS.skill(skillId), FILE_PATHS.og(skillId), FILE_PATHS.creator('underrated')]) {
      expect(await exists(key), key).toBe(false)
    }
    expect(await readFile(join(t.root, 'public', FILE_PATHS.sitemap), 'utf8')).not.toContain(skillId)
    expect(await json(FILE_PATHS.skillStats)).toMatchObject({ skills: {} })
    expect(await list()).toEqual([])
  })
})

describe('the review queue', () => {
  it('still shows submissions as they are', async () => {
    const res = await t.request('GET', '/api/admin/queue', { token: admin })
    const queue = queueResponse.parse(res.json)
    expect(queue.items.length).toBeGreaterThan(0)
    for (const { submission } of queue.items) {
      expect([submission.adminChoice, submission.credit]).toEqual([undefined, undefined])
    }
  })
})
