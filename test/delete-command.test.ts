/** `npm run delete`: what the site's own account posted, and nothing else, from the command line and nowhere else. */
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ItemKind } from '../src/contract/catalog'
import { FILE_PATHS } from '../src/contract/files'
import { MINUTE } from '../src/core/time'
import { runPublisher } from '../src/publisher/run'
import { type DeleteRefused, type DeleteReply, isDeleteEvent, runDeleteCommand } from '../src/services/delete-command'
import { type ImportItemInput, importItems, importRequest } from '../src/services/imports'
import { OFFICIAL_ACCOUNT } from '../src/services/official'
import { createTestApp, promptInput, skillInput, type TestApp } from './helpers/app'

let t: TestApp

beforeAll(async () => {
  t = await createTestApp({ PUBLIC_BASE_URL: 'https://underrated.example' })
})
afterAll(async () => {
  await t.close()
})

const KINDS = ['prompt', 'skill'] as const
const TITLE = 'A throwaway, for a test'

let keys = 0
const imported = (kind: ItemKind, key = `test:throwaway-${keys++}`): ImportItemInput => {
  const shared = {
    key,
    type: 'other' as const,
    whatItDoes: 'Nothing. It is here to be deleted.',
    body: `A text that is only here to be deleted (${key}).`,
    credit: { authors: [{ name: 'Nobody' }], sourceUrl: 'https://www.example.org/nothing', license: 'CC0-1.0' },
    publishedAt: '2026-11-14T11:00:00.000Z',
  }
  return kind === 'prompt'
    ? { kind, ...shared, title: TITLE, tools: ['Any chatbot'] }
    : { kind, ...shared, name: TITLE, install: [{ label: 'By hand', text: 'Copy it.' }] }
}
const bring = async (item: ImportItemInput) => {
  const [result] = (await importItems(t.deps, importRequest.parse({ items: [item] }).items)).results
  return result!
}
async function publish() {
  t.advance(MINUTE)
  await runPublisher(t.deps, {})
}
const ask = async (command: unknown) => (await runDeleteCommand(t.deps, command)) as DeleteReply & DeleteRefused
const pageOf = (kind: ItemKind, id: string) => (kind === 'prompt' ? FILE_PATHS.prompt(id) : FILE_PATHS.skill(id))
const onSite = (kind: ItemKind, id: string) => stat(join(t.root, 'public', pageOf(kind, id))).then(Boolean, () => false)
const rows = async (sql: string, id: string) => (await t.db.query<Record<string, unknown>>(sql, [id])).rows
const inDatabase = async (kind: ItemKind, id: string) =>
  (await rows(`SELECT 1 FROM ${kind}s WHERE id = $1`, id)).length === 1

describe.each(KINDS)('deleting a %s from the command line', (kind) => {
  it('says what the ID belongs to, and deletes it only when its title is given', async () => {
    const { id } = await bring(imported(kind))
    await publish()
    expect(await onSite(kind, id!)).toBe(true)
    const item = { kind, id, title: TITLE, status: 'published' }
    expect(await ask({ kind, id })).toEqual({ item, deleted: false })
    for (const title of ['', 'Another', TITLE.toLowerCase(), `${TITLE} `]) {
      expect((await ask({ kind, id, title })).error.code).toBe('conflict')
    }
    expect(await inDatabase(kind, id!)).toBe(true)
    expect(await rows('SELECT 1 FROM deleted_items WHERE id = $1', id!)).toEqual([])

    expect(await ask({ kind, id, title: TITLE })).toEqual({ item, deleted: true })
    expect(await inDatabase(kind, id!)).toBe(false)
    // As its own author, so no admin did it.
    expect(await rows('SELECT deleted_by FROM deleted_items WHERE id = $1', id!)).toEqual([{ deleted_by: 'author' }])
    expect(await rows(`SELECT 1 FROM admin_log WHERE target_id = $1 AND action = 'delete'`, id!)).toEqual([])
    await publish()
    expect(await onSite(kind, id!)).toBe(false)
    expect((await ask({ kind, id, title: TITLE })).error.code).toBe('not_found')
  })

  it('keeps the next import from bringing it back', async () => {
    const item = imported(kind)
    const { id } = await bring(item)
    await ask({ kind, id, title: TITLE })
    expect((await bring(item)).outcome).toBe('removed')
    expect(await inDatabase(kind, id!)).toBe(false)
  })

  it('leaves alone what anybody else posted, an admin included, whatever state it is in', async () => {
    for (const token of [await t.creator('somebody'), await t.creator('the.boss', { admin: true })]) {
      const body = kind === 'prompt' ? promptInput() : skillInput()
      const { json } = await t.request('POST', `/api/${kind}s`, { token, body })
      for (const status of ['pending', 'published']) {
        if (status === 'published') {
          await t.request('POST', `/api/admin/${kind}s/${json.id}/approve`, { token: await t.admin() })
        }
        const title = json.title ?? json.name
        for (const command of [
          { kind, id: json.id },
          { kind, id: json.id, title },
        ]) {
          const { error } = await ask(command)
          expect(error.code).toBe('forbidden')
          expect(error.message).toContain(`Only what @${OFFICIAL_ACCOUNT.handle} posted`)
        }
        expect(await inDatabase(kind, json.id)).toBe(true)
      }
    }
  })

  it('knows its own kind only', async () => {
    const { id } = await bring(imported(kind))
    const other = kind === 'prompt' ? 'skill' : 'prompt'
    expect((await ask({ kind: other, id, title: TITLE })).error.code).toBe('not_found')
    expect(await inDatabase(kind, id!)).toBe(true)
  })
})

it('says what is wrong with a command that makes no sense', async () => {
  for (const command of [null, 'delete', {}, { kind: 'user', id: 'aaaaaaaaaa' }, { kind: 'prompt', id: 'x' }]) {
    expect((await ask(command)).error.code).toBe('validation')
  }
})

describe('it comes from the command line only', () => {
  it('nothing that came through the site is taken for one', () => {
    const command = { kind: 'prompt', id: 'aaaaaaaaaa' }
    expect(isDeleteEvent({ action: 'delete', command })).toBe(true)
    // As API Gateway sends a request, whatever is in it.
    const request = {
      version: '2.0',
      routeKey: 'ANY /api/{proxy+}',
      rawPath: '/api/me',
      headers: { action: 'delete' },
      queryStringParameters: { action: 'delete' },
      requestContext: { http: { method: 'POST', path: '/api/me' } },
      body: JSON.stringify({ action: 'delete', command }),
    }
    expect(isDeleteEvent(request)).toBe(false)
    expect(isDeleteEvent({ ...request, action: 'delete', command })).toBe(false)
    for (const event of [null, undefined, 'delete', [], {}, { action: 'images' }])
      expect(isDeleteEvent(event)).toBe(false)
  })

  it('it has no address on the site', async () => {
    const { id } = await bring(imported('prompt'))
    const body = { kind: 'prompt', id, title: TITLE }
    for (const path of ['/dev/delete', '/api/delete', '/api/admin/delete']) {
      const res = await t.request('POST', path, { token: await t.admin(), body })
      expect(res.status, path).toBe(404)
    }
    expect(await inDatabase('prompt', id!)).toBe(true)
  })
})
