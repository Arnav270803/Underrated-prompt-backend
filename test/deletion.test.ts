/**
 * Deleting a prompt or a skill for good: who may, what goes with it (in the database, in both buckets and on the site), and
 * what stays as it was.
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ItemKind } from '../src/contract/catalog'
import { FILE_PATHS } from '../src/contract/files'
import { MINUTE } from '../src/core/time'
import { idTaken } from '../src/db/sql/imports'
import { type PublisherTask, runPublisher } from '../src/publisher/run'
import { createDeletionService } from '../src/services/deletion'
import type { Storage } from '../src/storage/types'
import { createTestApp, promptInput, skillInput, type TestApp } from './helpers/app'

let t: TestApp
let admin: string
let storage: Storage
/** What the CDN was asked to forget. */
const invalidated: string[] = []
/** Private files that storage refuses to delete, for now. */
const stuck = new Set<string>()

beforeAll(async () => {
  t = await createTestApp({ PUBLIC_BASE_URL: 'https://underrated.example' })
  admin = await t.admin()
  storage = new Proxy(t.storage as Storage, {
    get(target, prop) {
      if (prop === 'requestInvalidation') return async (paths: string[]) => void invalidated.push(...paths)
      if (prop === 'deletePrivate') {
        return async (key: string) => {
          if (stuck.has(key)) throw new Error(`Simulated S3 failure deleting ${key}`)
          return target.deletePrivate(key)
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
beforeEach(() => {
  invalidated.length = 0
  stuck.clear()
})

/** A run of the publisher, a minute later. */
async function publish(force?: PublisherTask[]) {
  t.advance(MINUTE)
  return runPublisher({ ...t.deps, storage }, { force })
}

const KINDS = ['prompt', 'skill'] as const
const OTHER: Record<ItemKind, ItemKind> = { prompt: 'skill', skill: 'prompt' }
const path = (kind: ItemKind, id: string) => `/api/${kind}s/${id}`
const remove = (kind: ItemKind, id: string, token?: string) => t.request('DELETE', path(kind, id), { token })
const pageOf = (kind: ItemKind, id: string) => (kind === 'prompt' ? FILE_PATHS.prompt(id) : FILE_PATHS.skill(id))

async function filesIn(side: 'public' | 'private', folder = ''): Promise<string[]> {
  const base = join(t.root, side)
  const entries = await readdir(join(base, folder), { recursive: true, withFileTypes: true }).catch(() => [])
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(base, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort()
}
const exists = (key: string) => stat(join(t.root, 'public', key)).then(Boolean, () => false)
const text = (key: string) => readFile(join(t.root, 'public', key), 'utf8')

/** The public files that mention this, by name or inside. */
async function filesMentioning(id: string): Promise<string[]> {
  const found: string[] = []
  for (const key of await filesIn('public')) {
    if (key.includes(id) || (!key.startsWith('img/') && (await text(key)).includes(id))) found.push(key)
  }
  return found
}

let people = 0
const newHandle = () => `deleter${people++}`

/** Shared by `handle`, with images, and waiting for review. */
async function submit(kind: ItemKind, handle: string, images = 0): Promise<string> {
  const token = await t.creator(handle)
  const uploadIds: string[] = []
  for (let i = 0; i < images; i++) uploadIds.push(await t.upload(token))
  const given = { images: uploadIds.map((uploadId) => ({ uploadId })) }
  const body = kind === 'prompt' ? promptInput(given) : skillInput(given)
  const res = await t.request('POST', `/api/${kind}s`, { token, body })
  if (res.status !== 201) throw new Error(JSON.stringify(res.json))
  return res.json.id
}
const decide = async (kind: ItemKind, id: string, action: 'approve' | 'reject' | 'remove') => {
  const body = action === 'remove' ? { reason: 'Not for this site' } : undefined
  const res = await t.request('POST', `/api/admin/${kind}s/${id}/${action}`, { token: admin, body })
  if (res.status !== 200) throw new Error(JSON.stringify(res.json))
}
/** The same, approved and on the site. */
async function live(kind: ItemKind, handle: string, images = 0): Promise<string> {
  const id = await submit(kind, handle, images)
  await decide(kind, id, 'approve')
  await publish()
  return id
}

/** Somebody sees it, uses it, likes it, copies it and reports it (what there is of that for a skill). */
async function engage(kind: ItemKind, id: string) {
  const visitor = await t.visitor()
  expect((await t.request('POST', '/api/presence', { visitor, body: { seen: [id], used: [id] } })).status).toBe(200)
  if (kind === 'skill') return
  expect((await t.request('PUT', `/api/prompts/${id}/like`, { visitor })).status).toBe(200)
  expect((await t.request('POST', `/api/prompts/${id}/copy`, { visitor })).status).toBe(200)
  const body = { promptId: id, reason: 'Something else', note: 'For a test' }
  expect((await t.request('POST', '/api/reports', { visitor, body })).status).toBe(200)
}

/** Every row that belongs to this item, in whatever table: its own, and those that name it. */
async function rowsOf(id: string): Promise<Record<string, unknown[]>> {
  const columns = await t.db.query<{ table: string; column: string }>(
    `SELECT table_name AS "table", column_name AS "column" FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND (column_name IN ('prompt_id', 'skill_id') OR (column_name = 'id' AND table_name IN ('prompts', 'skills')))
     ORDER BY 1, 2`,
  )
  const found: Record<string, unknown[]> = {}
  for (const { table, column } of columns.rows) {
    const { rows } = await t.db.query(`SELECT * FROM ${table} WHERE ${column} = $1`, [id])
    if (rows.length) found[table] = rows
  }
  return found
}
const one = async <T>(sql: string, params: unknown[] = []) => (await t.db.query<T>(sql, params)).rows[0]
const tombstone = (id: string) =>
  one<{ kind: string; deleted_by: string }>('SELECT kind, deleted_by FROM deleted_items WHERE id = $1', [id])
const logged = async (id: string) =>
  (
    await t.db.query<{ action: string; detail: unknown }>(
      `SELECT action, detail FROM admin_log WHERE target_id = $1 AND action = 'delete'`,
      [id],
    )
  ).rows
const events = async (id: string) =>
  (await t.db.query<{ kind: string; payload: unknown }>('SELECT kind, payload FROM outbox WHERE ref = $1', [id])).rows

describe.each(KINDS)('who may delete a %s', (kind) => {
  it('nobody who is signed out (401), nor anybody else (403): nothing changes', async () => {
    const handle = newHandle()
    const id = await live(kind, handle, 1)
    const before = { rows: await rowsOf(id), files: await filesIn('private', `uploads/items/${id}`) }
    expect((await remove(kind, id)).status).toBe(401)
    expect((await remove(kind, id, 'not-a-token')).status).toBe(401)
    const stranger = await remove(kind, id, await t.creator(newHandle()))
    expect([stranger.status, stranger.json.error.code]).toEqual([403, 'forbidden'])
    // Signed in, but without a profile.
    const newcomer = await remove(kind, id, await t.token('newcomer@example.com'))
    expect(newcomer.status).toBe(403)
    // What somebody says about themselves counts for nothing.
    const claimed = await t.request('DELETE', path(kind, id), {
      token: await t.creator(newHandle()),
      body: { authorId: 'x', handle, isAdmin: true },
      headers: { 'x-admin': 'true' },
    })
    expect(claimed.status).toBe(403)
    expect({ rows: await rowsOf(id), files: await filesIn('private', `uploads/items/${id}`) }).toEqual(before)
    expect([await events(id), await tombstone(id), await logged(id)]).toEqual([[], undefined, []])
    await publish()
    expect(await exists(pageOf(kind, id))).toBe(true)
  })

  it('what is not there is 404, for everybody: an unknown ID, no ID at all, one of the other kind', async () => {
    const other = await live(OTHER[kind], newHandle())
    const creator = await t.creator(newHandle())
    for (const id of ['ZZZZZZZZZZ', 'too-short', `${other}`, "x'; DROP TABLE prompts"]) {
      for (const token of [creator, admin]) {
        const res = await remove(kind, encodeURIComponent(id), token)
        expect([res.status, res.json.error.code], id).toEqual([404, 'not_found'])
      }
    }
    expect(Object.keys(await rowsOf(other))).toContain(`${OTHER[kind]}s`)
  })

  it('whoever posted it, banned or not', async () => {
    const handle = newHandle()
    const id = await live(kind, handle)
    await t.request('POST', `/api/admin/users/${handle}/ban`, { token: admin, body: {} })
    const res = await remove(kind, id, await t.creator(handle))
    expect([res.status, res.json]).toEqual([200, { ok: true }])
    expect(await tombstone(id)).toEqual({ kind, deleted_by: 'author' })
    expect(await logged(id)).toEqual([])
  })

  it('an admin, whoever posted it: that is in the log', async () => {
    const handle = newHandle()
    const id = await live(kind, handle)
    const { title } = (await one<{ title: string }>(
      `SELECT ${kind === 'prompt' ? 'title' : 'name'} AS title FROM ${kind}s WHERE id = $1`,
      [id],
    ))!
    expect((await remove(kind, id, admin)).json).toEqual({ ok: true })
    expect(await tombstone(id)).toEqual({ kind, deleted_by: 'admin' })
    expect(await logged(id)).toEqual([{ action: 'delete', detail: { title, by: handle, status: 'published' } }])
    // It isn't their creator's any more either.
    const mine = await t.request('GET', `/api/me/${kind}s`, { token: await t.creator(handle) })
    expect(mine.json).toEqual({ items: [] })
  })

  it('an admin deletes their own as anybody would', async () => {
    const boss = await t.creator('the.boss', { admin: true })
    const id = await submit(kind, 'the.boss')
    expect((await remove(kind, id, boss)).status).toBe(200)
    expect([await tombstone(id), await logged(id)]).toEqual([{ kind, deleted_by: 'author' }, []])
  })

  it('one that waits or was turned down, by its creator or an admin: gone, and never was on the site', async () => {
    const handle = newHandle()
    const token = await t.creator(handle)
    const waiting = await submit(kind, handle, 2)
    const turnedDown = await submit(kind, handle, 1)
    await decide(kind, turnedDown, 'reject')
    const noFiles = await submit(kind, handle)
    await publish(['ranking'])
    invalidated.length = 0

    expect((await remove(kind, waiting, token)).status).toBe(200)
    expect((await remove(kind, turnedDown, admin)).status).toBe(200)
    expect((await remove(kind, noFiles, token)).status).toBe(200)
    for (const id of [waiting, turnedDown, noFiles]) {
      expect(await rowsOf(id)).toEqual({})
      expect(await filesIn('private', `uploads/items/${id}`)).toEqual([])
    }
    expect(await logged(turnedDown)).toMatchObject([{ detail: { status: 'rejected', by: handle } }])
    expect((await t.request('GET', `/api/me/${kind}s`, { token })).json).toEqual({ items: [] })
    const queue = await t.request('GET', '/api/admin/queue', { token: admin })
    expect(JSON.stringify(queue.json)).not.toContain(waiting)
    // Nothing to tell the CDN, no list to write again.
    const result = await publish()
    expect([invalidated, result.tasks, result.files.deleted]).toEqual([[], [], 0])
    expect((await t.db.query('SELECT 1 FROM outbox')).rowCount).toBe(0)
  })

  it('one that the admin took down: its creator can clear it away', async () => {
    const handle = newHandle()
    const id = await live(kind, handle, 1)
    await decide(kind, id, 'remove')
    // (Before the publisher has got to it.)
    expect((await remove(kind, id, await t.creator(handle))).status).toBe(200)
    await publish()
    expect(await rowsOf(id)).toEqual({})
    expect(await filesMentioning(id)).toEqual([])
    expect(await exists(FILE_PATHS.creator(handle))).toBe(false)
  })
})

describe.each(KINDS)('what goes with a deleted %s', (kind) => {
  it('every row that names it, and no other: not those of other items, not the site’s own numbers', async () => {
    const handle = newHandle()
    const id = await live(kind, handle, 2)
    const others = [await live(kind, handle, 1), await live(OTHER[kind], newHandle(), 1)]
    for (const each of [id, ...others]) await engage(each === others[1] ? OTHER[kind] : kind, each)
    await publish(['hourly', 'daily'])
    // Counted already, and (likes, copies, what was seen) still waiting to be.
    for (const each of [id, ...others]) await engage(each === others[1] ? OTHER[kind] : kind, each)
    const tables = Object.keys(await rowsOf(id))
    expect(tables).toEqual(
      kind === 'prompt'
        ? ['likes', 'prompt_images', 'prompt_related', 'prompt_stats', 'prompt_stats_daily', 'prompt_stats_hourly']
            .concat(['prompts', 'reports', 'seen_today', 'tallies'])
            .sort()
        : ['skill_images', 'skill_stats', 'skills'],
    )
    const everythingElse = async () => ({
      others: await Promise.all(others.map(rowsOf)),
      site: (await t.db.query('SELECT * FROM site_stats')).rows,
      visitors: (await t.db.query('SELECT * FROM visitors ORDER BY id')).rows,
      users: (await t.db.query('SELECT * FROM users ORDER BY id')).rows,
      uploads: (await t.db.query('SELECT * FROM uploads ORDER BY id')).rows,
      log: (await t.db.query('SELECT * FROM admin_log ORDER BY id')).rows,
    })
    const before = await everythingElse()
    const files = await filesIn('private')

    expect((await remove(kind, id, await t.creator(handle))).status).toBe(200)
    expect(await rowsOf(id)).toEqual({})
    expect(await everythingElse()).toEqual(before)
    // Its files are gone from private storage at once; nobody else's are.
    const mine = files.filter((key) => key.startsWith(`uploads/items/${id}/`))
    expect(mine).toHaveLength(4)
    expect(await filesIn('private')).toEqual(files.filter((key) => !mine.includes(key)))
    expect(await tombstone(id)).toEqual({ kind, deleted_by: 'author' })
    const { author_id } = (await one<{ author_id: string }>(`SELECT author_id FROM ${kind}s WHERE id = $1`, [
      others[0],
    ]))!
    expect(await events(id)).toEqual([
      {
        kind: kind === 'prompt' ? 'unpublish' : 'unskill',
        payload: { author: author_id, files: expect.arrayContaining(mine), public: true },
      },
    ])
  })

  it('everything on the site that showed it, and the CDN is told', async () => {
    const handle = newHandle()
    const id = await live(kind, handle, 2)
    const kept = await live(kind, handle)
    const result = await publish(['rebuild', 'ranking', 'hourly'])
    expect(result.rebuilding).toBe(false)
    const before = await filesMentioning(id)
    expect(before).toEqual(expect.arrayContaining([pageOf(kind, id), FILE_PATHS.og(id), FILE_PATHS.sitemap]))
    expect(before).toContain(FILE_PATHS.creator(handle))
    expect(before).toContain(kind === 'prompt' ? FILE_PATHS.feed('popular', 'all', 1) : FILE_PATHS.skills)
    expect(before).toContain(kind === 'prompt' ? FILE_PATHS.searchIndex : FILE_PATHS.skillStats)
    expect(before.filter((key) => key.startsWith(`img/${id}/`))).toHaveLength(4)
    invalidated.length = 0

    expect((await remove(kind, id, await t.creator(handle))).status).toBe(200)
    await publish()
    expect(await filesMentioning(id)).toEqual([])
    expect(invalidated).toEqual(
      expect.arrayContaining([
        `/${pageOf(kind, id)}`,
        `/${FILE_PATHS.og(id)}`,
        `/img/${id}/*`,
        `/${FILE_PATHS.sitemap}`,
        ...(kind === 'prompt' ? [`/${FILE_PATHS.searchIndex}`] : []),
      ]),
    )
    expect((await t.db.query(`SELECT 1 FROM published_files WHERE key LIKE '%' || $1 || '%'`, [id])).rowCount).toBe(0)
    expect((await t.db.query('SELECT 1 FROM outbox')).rowCount).toBe(0)
    // The other one is where it was.
    expect(await filesMentioning(kept)).toEqual(
      expect.arrayContaining([pageOf(kind, kept), FILE_PATHS.sitemap, FILE_PATHS.creator(handle)]),
    )
    if (kind === 'prompt') {
      // Nobody's "More like this" names it any more.
      const named = await t.db.query('SELECT 1 FROM prompt_related WHERE $1 = ANY(related_ids)', [id])
      expect(named.rowCount).toBe(0)
    }
  })

  it('its creator’s page, if it was all they had', async () => {
    const handle = newHandle()
    const id = await live(kind, handle)
    expect(await exists(FILE_PATHS.creator(handle))).toBe(true)
    expect((await remove(kind, id, admin)).status).toBe(200)
    await publish()
    expect(await exists(FILE_PATHS.creator(handle))).toBe(false)
    expect(await text(FILE_PATHS.sitemap)).not.toContain(`/u/${handle}`)
    expect(invalidated).toContain(`/${FILE_PATHS.creator(handle)}`)
  })

  it('one approved a moment ago, before the publisher has got to it', async () => {
    const handle = newHandle()
    const id = await submit(kind, handle, 1)
    await decide(kind, id, 'approve')
    expect((await remove(kind, id, await t.creator(handle))).status).toBe(200)
    const result = await publish()
    expect(result.ran).toBe(true)
    expect(await filesMentioning(id)).toEqual([])
    expect((await t.db.query('SELECT 1 FROM outbox')).rowCount).toBe(0)
  })

  it('files that storage would not delete just then: the publisher does', async () => {
    const handle = newHandle()
    const id = await live(kind, handle, 1)
    const files = await filesIn('private', `uploads/items/${id}`)
    expect(files).toHaveLength(2)
    stuck.add(files[0]!)
    // The API's own try fails for one of them. It is deleted all the same.
    const service = createDeletionService({ ...t.deps, storage })
    const identity = { sub: 'admin-sub', email: 'boss@example.com', name: 'Boss', isAdmin: true }
    expect(await service.remove(identity, kind, id)).toEqual({ ok: true })
    expect(await filesIn('private', `uploads/items/${id}`)).toEqual([files[0]])
    // Nor does it keep the publisher from its work.
    await publish()
    expect(await filesMentioning(id)).toEqual([])
    expect(await filesIn('private', `uploads/items/${id}`)).toEqual([files[0]])

    const waiting = await submit(kind, handle, 1)
    const [first] = await filesIn('private', `uploads/items/${waiting}`)
    stuck.add(first!)
    await service.remove(identity, kind, waiting)
    stuck.clear()
    expect(await filesIn('private', `uploads/items/${waiting}`)).toEqual([first])
    await publish()
    expect(await filesIn('private', `uploads/items/${waiting}`)).toEqual([])
  })

  it('once: the second time it is not there, and of two at the same moment one finds it', async () => {
    const handle = newHandle()
    const token = await t.creator(handle)
    const id = await live(kind, handle)
    expect((await remove(kind, id, token)).status).toBe(200)
    for (const who of [token, admin]) expect((await remove(kind, id, who)).status).toBe(404)
    const next = await live(kind, handle)
    const both = await Promise.all([remove(kind, next, token), remove(kind, next, admin)])
    expect(both.map(({ status }) => status).sort()).toEqual([200, 404])
    expect((await events(next)).length).toBe(1)
    // No edit brings it back, and no approval.
    const body = kind === 'prompt' ? promptInput() : skillInput()
    expect((await t.request('PATCH', path(kind, next), { token, body })).status).toBe(404)
    const approve = await t.request('POST', `/api/admin/${kind}s/${next}/approve`, { token: admin })
    expect(approve.status).toBe(409)
  })

  it('its ID, for good; and what old tabs still do with it comes to nothing', async () => {
    const id = await live(kind, newHandle())
    const visitor = await t.visitor()
    expect((await remove(kind, id, admin)).status).toBe(200)
    expect(await idTaken(t.db, id)).toBe(true)
    const body = { seen: [id], used: [id] }
    expect((await t.request('POST', '/api/presence', { visitor, body })).status).toBe(200)
    for (const [method, rest] of [
      ['PUT', 'like'],
      ['POST', 'copy'],
    ] as const) {
      expect((await t.request(method, `/api/prompts/${id}/${rest}`, { visitor })).status).toBe(404)
    }
    // A batch that was sent before, and waits to be counted.
    await t.db.query(
      `INSERT INTO tally_batches (kind, prompt_ids, created_at) VALUES ('used', ARRAY[$1, 'ZZZZZZZZZZ'], now())`,
      [id],
    )
    expect((await publish(['hourly', 'daily'])).ran).toBe(true)
    expect(await rowsOf(id)).toEqual({})
  })

  it('an event from before there was more to it than an ID (a deploy in progress) takes it off the site as well', async () => {
    const handle = newHandle()
    const id = await live(kind, handle, 1)
    await t.db.query(`DELETE FROM ${kind}s WHERE id = $1`, [id])
    await t.db.query('INSERT INTO outbox (kind, ref) VALUES ($1, $2)', [
      kind === 'prompt' ? 'unpublish' : 'unskill',
      id,
    ])
    await publish()
    expect((await filesMentioning(id)).filter((key) => key !== FILE_PATHS.creator(handle))).toEqual([])
    // Whose it was isn't in it: their page follows with the weekly rebuild.
    await publish(['rebuild'])
    expect(await filesMentioning(id)).toEqual([])
  })
})

it('a prompt that is deleted while the publisher works out what is like it leaves no trace of that', async () => {
  const id = await live('prompt', newHandle())
  await remove('prompt', id, admin)
  const { saveRelated } = await import('../src/db/sql/publishing')
  await saveRelated(t.db, id, [], t.now())
  expect(await rowsOf(id)).toEqual({})
  await publish()
})

it('deleting frees a place in the review queue, and the same text can be shared again', async () => {
  const handle = newHandle()
  const token = await t.creator(handle)
  const input = promptInput()
  const first = await t.request('POST', '/api/prompts', { token, body: input })
  await submit('skill', handle)
  await submit('prompt', handle)
  expect((await t.request('POST', '/api/skills', { token, body: skillInput() })).status).toBe(429)
  expect((await remove('prompt', first.json.id, token)).status).toBe(200)
  const again = await t.request('POST', '/api/prompts', { token, body: input })
  expect(again.status).toBe(201)
  expect(again.json.id).not.toBe(first.json.id)
})

it('a deletion that meets a publisher run (a deadlock) is tried again; anything else is not', async () => {
  const id = await submit('prompt', newHandle())
  let calls = 0
  const failing = (code: string, times: number) =>
    createDeletionService({
      ...t.deps,
      db: new Proxy(t.db, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target)
          if (prop !== 'tx') return typeof value === 'function' ? value.bind(target) : value
          return (...args: Parameters<typeof t.db.tx>) => {
            if (++calls <= times) throw Object.assign(new Error('Simulated'), { code })
            return target.tx(...args)
          }
        },
      }),
    })
  const identity = { sub: 'admin-sub', email: 'boss@example.com', name: 'Boss', isAdmin: true }
  await expect(failing('40P01', 3).remove(identity, 'prompt', id)).rejects.toThrow('Simulated')
  expect(calls).toBe(3)
  calls = 0
  await expect(failing('08006', 1).remove(identity, 'prompt', id)).rejects.toThrow('Simulated')
  expect(calls).toBe(1)
  calls = 0
  expect(await failing('40P01', 2).remove(identity, 'prompt', id)).toEqual({ ok: true })
  expect([calls, await rowsOf(id)]).toEqual([3, {}])
})
