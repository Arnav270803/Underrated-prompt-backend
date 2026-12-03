/**
 * The import as the database and the public files see it: posted once, by the site's own account, credited, published, an
 * Admin choice; running it again makes no duplicates, undoes nothing the admin did, and brings back nothing taken down.
 */
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { z } from 'zod'
import {
  creatorFileSchema,
  type FeedFile,
  FILE_PATHS,
  feedFileSchema,
  promptFileSchema,
  searchIndexFileSchema,
  skillFileSchema,
  skillStatsFileSchema,
  skillsFileSchema,
} from '../src/contract/files'
import { MINUTE } from '../src/core/time'
import { type PublisherTask, runPublisher } from '../src/publisher/run'
import {
  type ImportItemInput,
  type ImportResult,
  importItemSchema,
  importItems,
  importRequest,
} from '../src/services/imports'
import { ensureOfficialAccount, OFFICIAL_ACCOUNT } from '../src/services/official'
import { createTestApp, promptInput, type TestApp } from './helpers/app'

let t: TestApp

beforeAll(async () => {
  t = await createTestApp({ PUBLIC_BASE_URL: 'https://underrated.example' })
})
afterAll(async () => {
  await t.close()
})

const SOURCE = `https://github.com/danielmiessler/Fabric/blob/${'7'.repeat(40)}/data/patterns/improve_writing/system.md`

type PromptItem = Extract<ImportItemInput, { kind: 'prompt' }>
type SkillItem = Extract<ImportItemInput, { kind: 'skill' }>

const prompt = (over: Partial<PromptItem> = {}): PromptItem => ({
  kind: 'prompt',
  key: 'github:danielmiessler/Fabric:improve_writing/system.md',
  title: 'Improve writing',
  type: 'writing',
  whatItDoes: 'Refines your text while keeping what it means.',
  body: '# IDENTITY and PURPOSE\n\nYou are a writing expert. Refine {{text}}.',
  tools: ['Any chatbot'],
  tags: ['editing'],
  credit: {
    authors: [{ name: 'danielmiessler', url: 'https://github.com/danielmiessler' }],
    sourceUrl: SOURCE,
    license: 'MIT',
    licenseUrl: 'https://github.com/danielmiessler/Fabric/blob/main/LICENSE',
    changes: 'Word for word.',
    notice: 'MIT License\n\nCopyright (c) 2012-2024 Scott Chacon and others',
  },
  publishedAt: '2026-11-14T11:00:00.000Z',
  ...over,
})

const skill = (over: Partial<SkillItem> = {}): SkillItem => ({
  kind: 'skill',
  key: 'github:janestreet/agent_skills:socratic-tutor/SKILL.md',
  name: 'socratic-tutor',
  type: 'learning',
  whatItDoes: 'Structured Socratic tutoring with placement and review',
  body: '---\nname: socratic-tutor\n---\n\n# Socratic Tutor\n',
  install: [
    { label: 'For a coding agent', text: 'Copy the directory.' },
    { label: 'With the CLI', command: 'npx skills add janestreet/agent_skills' },
  ],
  requirements: '',
  caveats: ['No pull requests.'],
  language: '',
  credit: {
    authors: [{ name: 'janestreet', url: 'https://github.com/janestreet' }],
    sourceUrl: `https://github.com/janestreet/agent_skills/blob/${'4'.repeat(40)}/socratic-tutor/SKILL.md`,
    license: 'MIT',
  },
  publishedAt: '2026-11-14T11:00:00.000Z',
  ...over,
})

const run = async (...items: ImportItemInput[]): Promise<ImportResult[]> =>
  (await importItems(t.deps, importRequest.parse({ items }).items)).results
const outcomes = async (...items: ImportItemInput[]) => (await run(...items)).map((result) => result.outcome)
const publish = (force?: PublisherTask[]) => runPublisher(t.deps, { force })

async function read<S extends z.ZodType>(key: string, schema: S): Promise<z.output<S>> {
  return schema.parse(JSON.parse(await readFile(join(t.root, 'public', key), 'utf8')))
}
const exists = (key: string) => stat(join(t.root, 'public', key)).then(Boolean, () => false)
const text = (key: string) => readFile(join(t.root, 'public', key), 'utf8')
const feed = async (sort: FeedFile['sort'], scope: FeedFile['type']) =>
  (await read(FILE_PATHS.feed(sort, scope, 1), feedFileSchema)).items.map((card) => card.id)

const count = async (table: 'prompts' | 'skills' | 'users' | 'outbox') =>
  (await t.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n

describe('the official account', () => {
  it('is made once, and nobody can take its handle or sign in as it', async () => {
    const before = await count('users')
    const first = await ensureOfficialAccount(t.db, t.now())
    const again = await ensureOfficialAccount(t.db, t.now())
    expect(again.id).toBe(first.id)
    expect(await count('users')).toBe(before + 1)
    expect(first).toMatchObject({ handle: 'underrated', display_name: 'Underrated Prompts' })
    // Not a person: a subject no sign-in has, an address that can't receive mail.
    expect(first.cognito_sub).toBe('site:underrated')
    expect(first.email).toMatch(/\.invalid$/)

    const token = await t.token('someone@example.com')
    for (const handle of ['underrated', 'underratedprompts', 'official']) {
      const res = await t.request('POST', '/api/me', { token, body: { handle, displayName: 'Not it' } })
      expect(res.json.error.fields.handle, handle).toMatch(/reserved/)
    }
    const asIt = await t.request('GET', '/api/me', { token: await t.token(OFFICIAL_ACCOUNT.email) })
    expect(asIt.json.profile).toBeNull()
  })

  it('keeps in step with what the code says about it', async () => {
    await t.db.query(`UPDATE users SET bio = 'Old words' WHERE handle = 'underrated'`)
    await t.db.query('DELETE FROM outbox')
    expect((await ensureOfficialAccount(t.db, t.now())).bio).toBe(OFFICIAL_ACCOUNT.bio)
    const { rows } = await t.db.query('SELECT kind FROM outbox')
    expect(rows).toEqual([{ kind: 'author' }])
    await t.db.query('DELETE FROM outbox')
  })
})

describe('what may be imported', () => {
  const accepted = (item: unknown) => importItemSchema.safeParse(item).success
  const withCredit = (credit: object) => prompt({ credit: { ...prompt().credit, ...credit } })

  it('needs a source and a licence that allows posting it', () => {
    expect(accepted(prompt())).toBe(true)
    for (const license of ['', 'PolyForm-Noncommercial-1.0.0', 'CC-BY-NC-4.0', 'CC-BY-ND-4.0', 'Proprietary', 'mit']) {
      expect(accepted(withCredit({ license })), license).toBe(false)
    }
    expect(accepted(withCredit({ sourceUrl: '' }))).toBe(false)
    expect(accepted(withCredit({ sourceUrl: 'javascript:alert(1)' }))).toBe(false)
    expect(accepted(withCredit({ authors: [] }))).toBe(false)
  })

  it('may be longer than what is typed into the share form, but has to be something', () => {
    expect(accepted(prompt({ body: 'x'.repeat(9364) }))).toBe(true)
    expect(accepted(prompt({ body: ' \n ' }))).toBe(false)
    expect(accepted(skill({ install: [] }))).toBe(false)
    expect(importRequest.safeParse({ items: [] }).success).toBe(false)
  })
})

describe('importing', () => {
  it('posts each once: published, credited, an Admin choice, by the official account', async () => {
    const [p, s] = await run(prompt(), skill())
    expect([p!.outcome, s!.outcome]).toEqual(['created', 'created'])
    const { rows } = await t.db.query(
      `SELECT p.status, p.admin_choice, p.title, p.slug, p.body, p.variables, p.tools, p.credit_license, p.published_at,
              p.live_at, u.handle
       FROM prompts p JOIN users u ON u.id = p.author_id WHERE p.id = $1`,
      [p!.id],
    )
    expect(rows[0]).toMatchObject({
      status: 'published',
      admin_choice: true,
      title: 'Improve writing',
      slug: 'improve-writing',
      // Exactly as it is at the source.
      body: prompt().body,
      variables: ['text'],
      tools: ['Any chatbot'],
      credit_license: 'MIT',
      published_at: new Date('2026-11-14T11:00:00.000Z'),
      live_at: null, // not before the publisher has put it out
      handle: 'underrated',
    })
    const log = await t.db.query(`SELECT action, target_type, detail FROM admin_log WHERE target_id = $1`, [s!.id])
    expect(log.rows).toEqual([
      {
        action: 'import',
        target_type: 'skill',
        detail: { key: skill().key, license: 'MIT', source: skill().credit.sourceUrl },
      },
    ])
  })

  it('run again, it changes nothing: no second copy, nothing for the publisher', async () => {
    const before = [await count('prompts'), await count('skills'), await count('users')]
    await t.db.query('DELETE FROM outbox')
    expect(await outcomes(prompt(), skill())).toEqual(['unchanged', 'unchanged'])
    // When it runs doesn't matter, nor does a title or a text being the same as another's key.
    expect(await outcomes(prompt({ publishedAt: '2027-01-01T00:00:00.000Z' }))).toEqual(['unchanged'])
    // Twice in one run, and two runs at once: still one.
    expect(await outcomes(skill(), skill())).toEqual(['unchanged', 'unchanged'])
    const twins = [prompt({ key: 'twin', body: 'A twin prompt, long enough to be one.' })]
    const both = (await Promise.all([outcomes(...twins), outcomes(...twins)])).flat().sort()
    expect(both).toEqual(['created', 'unchanged'])
    await t.db.query(`DELETE FROM prompts WHERE import_key = 'twin'`)
    expect([await count('prompts'), await count('skills'), await count('users')]).toEqual(before)
    const { rows } = await t.db.query(`SELECT published_at FROM prompts WHERE import_key = $1`, [prompt().key])
    expect(rows).toEqual([{ published_at: new Date('2026-11-14T11:00:00.000Z') }])
  })

  it('a source that changed updates the same item, and leaves the admin’s flag alone', async () => {
    const [{ id }] = (await run(prompt())) as [ImportResult]
    await t.db.query('UPDATE prompts SET admin_choice = false WHERE id = $1', [id])
    await t.db.query('DELETE FROM outbox')
    const [updated] = await run(
      prompt({ body: 'A newer text of the same prompt, for {{someone}}.', title: 'Improve it' }),
    )
    expect(updated).toMatchObject({ outcome: 'updated', id, slug: 'improve-it' })
    const { rows } = await t.db.query('SELECT title, body, variables, admin_choice FROM prompts WHERE id = $1', [id])
    expect(rows[0]).toEqual({
      title: 'Improve it',
      body: 'A newer text of the same prompt, for {{someone}}.',
      variables: ['someone'],
      admin_choice: false,
    })
    expect((await t.db.query('SELECT kind, ref FROM outbox')).rows).toEqual([{ kind: 'publish', ref: id }])
    // Back as it was, for what follows.
    expect(await outcomes(prompt())).toEqual(['updated'])
    await t.db.query('UPDATE prompts SET admin_choice = true WHERE id = $1', [id])
  })

  it('keeps a credit the admin has edited, as long as the source hasn’t changed', async () => {
    const [{ id }] = (await run(prompt())) as [ImportResult]
    const res = await t.request('PATCH', `/api/admin/prompts/${id}`, {
      token: await t.admin(),
      body: {
        credit: { authors: [{ name: 'Daniel Miessler' }], sourceUrl: SOURCE, license: 'MIT' },
        adminChoice: false,
      },
    })
    expect(res.status).toBe(200)
    expect(await outcomes(prompt())).toEqual(['unchanged'])
    const { rows } = await t.db.query('SELECT credit_authors, admin_choice FROM prompts WHERE id = $1', [id])
    expect(rows[0]).toEqual({ credit_authors: [{ name: 'Daniel Miessler' }], admin_choice: false })
    await t.db.query('UPDATE prompts SET admin_choice = true, import_hash = NULL WHERE id = $1', [id])
    expect(await outcomes(prompt())).toEqual(['updated'])
  })

  it('what the admin took down stays down', async () => {
    const gone = prompt({ key: 'gone', body: 'This one will be taken down again soon.' })
    const goneSkill = skill({ key: 'gone-skill', name: 'gone-skill' })
    const [p, s] = await run(gone, goneSkill)
    const token = await t.admin()
    const body = { reason: 'Not this one' }
    expect((await t.request('POST', `/api/admin/prompts/${p!.id}/remove`, { token, body })).status).toBe(200)
    expect((await t.request('POST', `/api/admin/skills/${s!.id}/remove`, { token, body })).status).toBe(200)
    expect(await run(gone, goneSkill)).toMatchObject([
      { outcome: 'removed', id: p!.id },
      { outcome: 'removed', id: s!.id },
    ])
    // Not even with a new text.
    expect(await outcomes({ ...gone, body: 'A new text for what was taken down.' })).toEqual(['removed'])
    const { rows } = await t.db.query(
      `SELECT status FROM prompts WHERE id = $1 UNION ALL SELECT status FROM skills WHERE id = $2`,
      [p!.id, s!.id],
    )
    expect(rows).toEqual([{ status: 'removed' }, { status: 'removed' }])
  })

  it('what was deleted stays away', async () => {
    const gone = prompt({ key: 'deleted', body: 'This one will be deleted again very soon.' })
    const goneSkill = skill({ key: 'deleted-skill', name: 'deleted-skill' })
    const [p, s] = await run(gone, goneSkill)
    const token = await t.admin()
    expect((await t.request('DELETE', `/api/prompts/${p!.id}`, { token })).status).toBe(200)
    expect((await t.request('DELETE', `/api/skills/${s!.id}`, { token })).status).toBe(200)
    const before = [await count('prompts'), await count('skills')]
    expect(await run(gone, goneSkill)).toMatchObject([
      { outcome: 'removed', id: p!.id },
      { outcome: 'removed', id: s!.id },
    ])
    // Not even with a new text. (A prompt and a skill with the same key are two things.)
    expect(await outcomes({ ...gone, body: 'A new text for what was deleted.' })).toEqual(['removed'])
    expect([await count('prompts'), await count('skills')]).toEqual(before)
    expect(await outcomes(skill({ key: 'deleted', name: 'same-key' }))).toEqual(['created'])
    await t.db.query(`UPDATE skills SET status = 'removed' WHERE import_key = 'deleted'`)
  })

  it('doesn’t post a text that is on the site already', async () => {
    const body = 'Somebody posted exactly this text here before the import ran.'
    const id = await t.publish({ body })
    expect(await run(prompt({ key: 'same-text', body: `  ${body.toUpperCase()}\n` }))).toMatchObject([
      { outcome: 'duplicate', id },
    ])
    expect((await t.db.query(`SELECT 1 FROM prompts WHERE import_key = 'same-text'`)).rowCount).toBe(0)
  })

  it('one that fails is reported, and the others are imported', async () => {
    const broken = new Proxy(t.db, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target)
        if (prop !== 'tx') return typeof value === 'function' ? value.bind(target) : value
        let calls = 0
        return (...args: Parameters<typeof t.db.tx>) => {
          calls = calls || ++transactions
          if (calls === 2) throw new Error('Simulated failure')
          return target.tx(...args)
        }
      },
    })
    let transactions = 0
    const items = importRequest.parse({
      items: [skill({ key: 'f1', name: 'first' }), skill({ key: 'f2', name: 'second' })],
    }).items
    const { results } = await importItems({ ...t.deps, db: broken }, items)
    expect(results).toMatchObject([
      { key: 'f1', outcome: 'failed', problem: 'Simulated failure' },
      { key: 'f2', outcome: 'created' },
    ])
    // Run again, it is put right.
    expect(await outcomes(skill({ key: 'f1', name: 'first' }))).toEqual(['created'])
    await t.db.query(`UPDATE skills SET status = 'removed' WHERE import_key IN ('f1', 'f2')`)
  })
})

describe('on the site', () => {
  let promptId: string
  let skillId: string
  let visitorsPrompt: string

  beforeAll(async () => {
    // (Nothing above has reached the publisher: as if both were imported just now.)
    await t.db.query('UPDATE prompts SET import_hash = NULL')
    await t.db.query('UPDATE skills SET import_hash = NULL')
    ;[promptId, skillId] = (await run(prompt(), skill())).map((result) => result.id!) as [string, string]
    visitorsPrompt = await t.publish(promptInput({ type: 'writing', tags: ['editing'] }), 'visitor.one')
    t.advance(MINUTE)
    await publish(['ranking'])
  })

  it('an imported prompt is on All, on its category and on Admin choice; others aren’t on Admin choice', async () => {
    for (const sort of ['popular', 'new', 'trending', 'underrated', 'copied', 'top'] as const) {
      expect(await feed(sort, 'all'), sort).toEqual(expect.arrayContaining([promptId, visitorsPrompt]))
      expect(await feed(sort, 'writing'), sort).toEqual(expect.arrayContaining([promptId, visitorsPrompt]))
      expect(await feed(sort, 'choice'), sort).toEqual([promptId])
    }
    const choice = await read(FILE_PATHS.feed('popular', 'choice', 1), feedFileSchema)
    expect(choice).toMatchObject({ type: 'choice', page: 1, pages: 1, total: 1 })
  })

  it('its card and page have the badge and the credit; a visitor’s have neither', async () => {
    const { prompt: page } = await read(FILE_PATHS.prompt(promptId), promptFileSchema)
    expect(page).toMatchObject({
      adminChoice: true,
      author: { handle: 'underrated', displayName: 'Underrated Prompts' },
      credit: { ...prompt().credit },
    })
    const { items } = await read(FILE_PATHS.searchIndex, searchIndexFileSchema)
    const card = items.find((item) => item.id === promptId)!
    expect(card.credit).toEqual({
      authors: [{ name: 'danielmiessler', url: 'https://github.com/danielmiessler' }],
      sourceUrl: SOURCE,
      license: 'MIT',
    })
    const other = items.find((item) => item.id === visitorsPrompt)!
    expect([other.credit, other.adminChoice]).toEqual([undefined, undefined])
    // Cards stay small: a notice is on the page only. And nothing internal goes public.
    const raw = await text(FILE_PATHS.searchIndex)
    expect(raw).not.toMatch(/Scott Chacon|import_|site:underrated|\.invalid/)
    expect(await text(FILE_PATHS.prompt(promptId))).not.toMatch(/site:underrated|\.invalid|github:danielmiessler/)
  })

  it('the link preview credits its author, and doesn’t say the site wrote it', async () => {
    const og = await text(FILE_PATHS.og(promptId))
    // The head of the page: the title, what it does, the byline.
    expect(og).toContain(
      [
        '<h1>Improve writing</h1>',
        '<p data-field="what-it-does">Refines your text while keeping what it means.</p>',
        '<p data-field="by">Originally by @danielmiessler · danielmiessler/Fabric on GitHub · MIT licence</p>',
        '<p data-field="by">Posted by Underrated Prompts @underrated</p>',
      ].join('\n'),
    )
    expect(og).not.toMatch(/<p data-field="by">By /)
    expect(await text(FILE_PATHS.og(visitorsPrompt))).toContain(
      '<p data-field="by">By Creator visitor.one @visitor.one</p>',
    )
    const skillOg = await text(FILE_PATHS.og(skillId))
    expect(skillOg).toContain('socratic-tutor (agent skill)')
    expect(skillOg).toContain(`https://underrated.example/skills/socratic-tutor-${skillId}`)
    expect(skillOg).toContain('<h1>socratic-tutor</h1>')
    expect(skillOg).toContain(
      '<p data-field="by">Originally by @janestreet · janestreet/agent_skills on GitHub · MIT licence</p>',
    )
  })

  it('a skill has its card in the list and its page, exactly as it was imported', async () => {
    const list = await read(FILE_PATHS.skills, skillsFileSchema)
    expect(list.items.map((card) => card.id)).toEqual([skillId])
    expect(list.items[0]).toMatchObject({
      name: 'socratic-tutor',
      slug: 'socratic-tutor',
      type: 'learning',
      command: 'npx skills add janestreet/agent_skills',
      adminChoice: true,
      author: { handle: 'underrated' },
    })
    expect(list.items[0]).not.toHaveProperty('body')
    const { skill: page } = await read(FILE_PATHS.skill(skillId), skillFileSchema)
    expect(page).toMatchObject({
      body: skill().body,
      install: skill().install,
      caveats: ['No pull requests.'],
      credit: { license: 'MIT', sourceUrl: skill().credit.sourceUrl },
    })
    expect((await read(FILE_PATHS.skillStats, skillStatsFileSchema)).skills).toEqual({ [skillId]: [0, 0] })
    const sitemap = await text(FILE_PATHS.sitemap)
    expect(sitemap).toContain(`/skills/socratic-tutor-${skillId}`)
    expect(sitemap).toContain('<loc>https://underrated.example/skills</loc>')
    // Never in a prompt's list.
    expect(await feed('new', 'all')).not.toContain(skillId)
  })

  it('the official account’s page lists both, and takes no badges for what others made', async () => {
    const page = await read(FILE_PATHS.creator('underrated'), creatorFileSchema)
    expect(page.profile.displayName).toBe('Underrated Prompts')
    expect(page.totals.prompts).toBe(1)
    expect(page.prompts.map((card) => card.id)).toEqual([promptId])
    expect(page.skills?.map((card) => card.id)).toEqual([skillId])
    expect([page.makes, page.badges]).toEqual([[], []])
    const visitor = await read(FILE_PATHS.creator('visitor.one'), creatorFileSchema)
    expect(visitor.makes).toEqual([{ type: 'writing', percent: 100 }])
    expect(visitor).not.toHaveProperty('skills')
  })

  it('at a new address, one forced rebuild has every link preview and the sitemap lead there', async () => {
    const pages = [FILE_PATHS.og(promptId), FILE_PATHS.og(visitorsPrompt), FILE_PATHS.og(skillId), FILE_PATHS.sitemap]
    const moved = { ...t.deps, config: { ...t.config, PUBLIC_BASE_URL: 'https://www.example.com' } }
    const here = 'https://underrated.example/'
    const there = 'https://www.example.com/'
    for (const [deps, base, old] of [[moved, there, here] as const, [t.deps, here, there] as const]) {
      expect((await runPublisher(deps, { force: ['rebuild'] })).rebuilding).toBe(false)
      for (const page of pages) {
        expect(await text(page), page).toContain(base)
        expect(await text(page), page).not.toContain(old)
      }
    }
  })

  it('imported again, unchanged: the next run writes nothing', async () => {
    expect(await outcomes(prompt(), skill())).toEqual(['unchanged', 'unchanged'])
    t.advance(MINUTE)
    expect((await publish()).written).toEqual([])
  })

  it('imported again, changed: its page and every list follow', async () => {
    await run(
      prompt({ title: 'Improve any writing' }),
      skill({ whatItDoes: 'Teaches by asking you questions, in order.' }),
    )
    t.advance(MINUTE)
    await publish()
    expect((await read(FILE_PATHS.prompt(promptId), promptFileSchema)).prompt.title).toBe('Improve any writing')
    const cards = (await read(FILE_PATHS.feed('new', 'choice', 1), feedFileSchema)).items
    expect(cards.map((card) => card.title)).toEqual(['Improve any writing'])
    const list = await read(FILE_PATHS.skills, skillsFileSchema)
    expect(list.items[0]!.whatItDoes).toBe('Teaches by asking you questions, in order.')
    // A page that lists it under "More like this" has its new title too.
    const { related } = await read(FILE_PATHS.prompt(visitorsPrompt), promptFileSchema)
    expect(related.find((card) => card.id === promptId)?.title).toBe('Improve any writing')
  })

  it('the weekly rebuild keeps all of it, and only that', async () => {
    const stray = 'data/skills/AAAAAAAAAA.json'
    await t.storage.putPublic(stray, '{}', { contentType: 'application/json', cacheControl: '' })
    await t.db.query(`INSERT INTO published_files (key, hash) VALUES ($1, 'x')`, [stray])
    t.advance(MINUTE)
    const result = await publish(['rebuild'])
    expect(result.tasks).toContain('sweep')
    expect(await exists(stray)).toBe(false)
    for (const key of [
      FILE_PATHS.skills,
      FILE_PATHS.skillStats,
      FILE_PATHS.skill(skillId),
      FILE_PATHS.og(skillId),
      FILE_PATHS.feed('popular', 'choice', 1),
      FILE_PATHS.creator('underrated'),
    ]) {
      expect(await exists(key), key).toBe(true)
    }
  })
})
