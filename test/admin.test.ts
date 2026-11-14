import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { queueResponse, reportsResponse } from '../src/contract/schemas'
import { MINUTE } from '../src/core/time'
import { createTestApp, promptInput, type TestApp } from './helpers/app'

let t: TestApp
let admin: string

beforeAll(async () => {
  t = await createTestApp()
  admin = await t.admin()
})
afterAll(async () => {
  await t.close()
})

async function submit(handle: string, input = promptInput()) {
  const res = await t.request('POST', '/api/prompts', { token: await t.creator(handle), body: input })
  if (res.status !== 201) throw new Error(JSON.stringify(res.json))
  return res.json.id as string
}

async function log() {
  const { rows } = await t.db.query<{ action: string; target_id: string }>(
    'SELECT action, target_id FROM admin_log ORDER BY id',
  )
  return rows
}

describe('access', () => {
  it('refuses everyone but admins', async () => {
    const creator = await t.creator('plain')
    const id = await submit('plain')
    const checks: Array<[string, string, unknown?]> = [
      ['GET', '/api/admin/queue'],
      ['POST', `/api/admin/prompts/${id}/approve`],
      ['POST', `/api/admin/prompts/${id}/reject`, { reason: 'nope nope' }],
      ['POST', `/api/admin/prompts/${id}/remove`, { reason: 'nope nope' }],
      ['GET', '/api/admin/reports'],
      ['POST', '/api/admin/reports/1/resolve', { action: 'dismiss' }],
      ['POST', '/api/admin/users/plain/ban', {}],
      ['POST', '/api/admin/users/plain/unban'],
    ]
    for (const [method, path, body] of checks) {
      expect((await t.request(method, path, { token: creator, body })).status, `${method} ${path}`).toBe(403)
      expect((await t.request(method, path, { body })).status, `${method} ${path} signed out`).toBe(401)
    }
    expect(await log()).toEqual([])
  })
})

describe('review queue', () => {
  it('lists waiting prompts oldest first and flags near-copies of published prompts', async () => {
    await t.db.query(`UPDATE prompts SET status = 'rejected' WHERE status = 'pending'`)
    const original = await t.publish(
      {
        body: 'Act as a senior copywriter. Rewrite {{text}} into three punchy headlines for a landing page, each under ten words.',
      },
      'orig',
    )
    const unrelated = await submit(
      'fresh',
      promptInput({ body: 'Generate a watercolor map of an imaginary island with {{feature}} labels.' }),
    )
    t.advance(MINUTE)
    const nearCopy = await submit(
      'copycat',
      promptInput({
        body: 'Act as a senior copywriter. Rewrite {{text}} into three punchy headlines for a landing page, each under 10 words!',
      }),
    )
    const res = await t.request('GET', '/api/admin/queue', { token: admin })
    expect(res.status).toBe(200)
    const queue = queueResponse.parse(res.json)
    expect(queue.items.map((i) => i.submission.id)).toEqual([unrelated, nearCopy])
    expect(queue.items[0]!.similar).toEqual([])
    const flagged = queue.items[1]!
    expect(flagged.similar[0]!.prompt.id).toBe(original)
    expect(flagged.similar[0]!.similarity).toBeGreaterThan(0.7)
    expect(flagged.author).toMatchObject({ handle: 'copycat', banned: false, approvedCount: 0 })
  })
})

describe('approve and reject', () => {
  it('publishes once even when two admins approve at the same moment', async () => {
    const id = await submit('twice')
    await t.db.query('DELETE FROM outbox')
    const results = await Promise.all([
      t.request('POST', `/api/admin/prompts/${id}/approve`, { token: admin }),
      t.request('POST', `/api/admin/prompts/${id}/approve`, { token: admin }),
    ])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    const outbox = await t.db.query<{ kind: string; ref: string }>('SELECT kind, ref FROM outbox')
    expect(outbox.rows).toEqual([{ kind: 'publish', ref: id }])
    const stats = await t.db.query('SELECT 1 FROM prompt_stats WHERE prompt_id = $1', [id])
    expect(stats.rowCount).toBe(1)
  })

  it('rejects with a reason the creator can read', async () => {
    const id = await submit('rejected')
    const bad = await t.request('POST', `/api/admin/prompts/${id}/reject`, { token: admin, body: { reason: '' } })
    expect(bad.status).toBe(400)
    expect(
      (
        await t.request('POST', `/api/admin/prompts/${id}/reject`, {
          token: admin,
          body: { reason: 'Too similar to an existing prompt' },
        })
      ).status,
    ).toBe(200)
    const again = await t.request('POST', `/api/admin/prompts/${id}/approve`, { token: admin })
    expect(again.status).toBe(409)
    const mine = await t.request('GET', '/api/me/prompts', { token: await t.creator('rejected') })
    expect(mine.json.items[0]).toMatchObject({
      id,
      status: 'rejected',
      rejectReason: 'Too similar to an existing prompt',
    })
  })
})

describe('reports and removal', () => {
  it('lists open reports, and removing the prompt closes them', async () => {
    const id = await t.publish({}, 'reported')
    for (const reason of ['Spam or self-promotion', 'Copied from someone else']) {
      const visitor = await t.visitor()
      expect((await t.request('POST', '/api/reports', { visitor, body: { promptId: id, reason } })).status).toBe(200)
    }
    const reports = reportsResponse.parse((await t.request('GET', '/api/admin/reports', { token: admin })).json)
    const mine = reports.items.filter((r) => r.prompt.id === id)
    expect(mine).toHaveLength(2)
    expect(mine[0]).toMatchObject({
      openReportsOnPrompt: 2,
      prompt: { status: 'published', author: { handle: 'reported' } },
    })

    await t.db.query('DELETE FROM outbox')
    const removed = await t.request('POST', `/api/admin/prompts/${id}/remove`, {
      token: admin,
      body: { reason: 'Copied from a paid course' },
    })
    expect(removed.status).toBe(200)
    const outbox = await t.db.query<{ kind: string }>('SELECT kind FROM outbox WHERE ref = $1', [id])
    expect(outbox.rows).toEqual([{ kind: 'unpublish' }])
    const after = reportsResponse.parse((await t.request('GET', '/api/admin/reports', { token: admin })).json)
    expect(after.items.filter((r) => r.prompt.id === id)).toEqual([])

    // The creator sees why it was removed.
    const list = await t.request('GET', '/api/me/prompts', { token: await t.creator('reported') })
    expect(list.json.items[0]).toMatchObject({ id, status: 'removed', removedReason: 'Copied from a paid course' })
    // Only published prompts can be removed.
    expect(
      (await t.request('POST', `/api/admin/prompts/${id}/remove`, { token: admin, body: { reason: 'again' } })).status,
    ).toBe(409)
    expect(
      (await t.request('POST', '/api/admin/prompts/ZZZZZZZZZZ/remove', { token: admin, body: { reason: 'gone' } }))
        .status,
    ).toBe(404)
  })

  it('dismisses a report', async () => {
    const id = await t.publish({}, 'dismissed')
    const visitor = await t.visitor()
    await t.request('POST', '/api/reports', { visitor, body: { promptId: id, reason: "Doesn't work" } })
    const reports = reportsResponse.parse((await t.request('GET', '/api/admin/reports', { token: admin })).json)
    const report = reports.items.find((r) => r.prompt.id === id)!
    const resolve = () =>
      t.request('POST', `/api/admin/reports/${report.id}/resolve`, { token: admin, body: { action: 'dismiss' } })
    expect((await resolve()).status).toBe(200)
    expect((await resolve()).status).toBe(404)
    expect(
      (await t.request('POST', '/api/admin/reports/abc/resolve', { token: admin, body: { action: 'dismiss' } })).status,
    ).toBe(404)
  })
})

describe('bans', () => {
  it('stops a banned creator from submitting or uploading, until unbanned', async () => {
    const token = await t.creator('troll')
    expect(
      (await t.request('POST', '/api/admin/users/troll/ban', { token: admin, body: { reason: 'spam' } })).status,
    ).toBe(200)
    expect((await t.request('GET', '/api/me', { token })).json.banned).toBe(true)
    const submitted = await t.request('POST', '/api/prompts', { token, body: promptInput() })
    expect(submitted.status).toBe(403)
    expect(submitted.json.error.code).toBe('banned')
    expect((await t.request('POST', '/api/uploads', { token })).json.error.code).toBe('banned')

    expect((await t.request('POST', '/api/admin/users/troll/unban', { token: admin })).status).toBe(200)
    expect((await t.request('POST', '/api/prompts', { token, body: promptInput() })).status).toBe(201)
    expect((await t.request('POST', '/api/admin/users/nobody/ban', { token: admin, body: {} })).status).toBe(404)
  })
})

describe('action log', () => {
  it('records every admin action', async () => {
    const actions = (await log()).map((r) => r.action)
    for (const action of ['approve', 'reject', 'remove', 'report-dismiss', 'ban', 'unban']) {
      expect(actions).toContain(action)
    }
  })
})
