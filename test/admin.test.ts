import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config'
import { meResponse, queueResponse, reportsResponse } from '../src/contract/schemas'
import { parseAdminEmails } from '../src/core/admins'
import { MINUTE } from '../src/core/time'
import { adminRule, identityFromClaims } from '../src/http/auth'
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
      ['GET', '/api/admin/avatars'],
      ['POST', '/api/admin/users/plain/remove-avatar'],
      ['POST', '/api/admin/users/plain/ban', {}],
      ['POST', '/api/admin/users/plain/unban'],
      ['GET', '/api/admin/choice'],
      ['PATCH', `/api/admin/prompts/${id}`, { adminChoice: true }],
      ['PATCH', '/api/admin/skills/ZZZZZZZZZZ', { adminChoice: true }],
      ['POST', '/api/admin/skills/ZZZZZZZZZZ/remove', { reason: 'nope nope' }],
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
    const long = await t.request('POST', `/api/admin/prompts/${id}/reject`, {
      token: admin,
      body: { reason: 'x'.repeat(301) },
    })
    expect(long.status).toBe(400)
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

  it('rejects without a reason too: the reason is optional', async () => {
    for (const body of [undefined, {}, { reason: '   ' }]) {
      const id = await submit('noreason')
      const res = await t.request('POST', `/api/admin/prompts/${id}/reject`, { token: admin, body })
      expect(res.status, JSON.stringify(body)).toBe(200)
      const mine = await t.request('GET', '/api/me/prompts', { token: await t.creator('noreason') })
      expect(mine.json.items.find((s: { id: string }) => s.id === id)).toMatchObject({
        status: 'rejected',
        rejectReason: null,
      })
      const queue = queueResponse.parse((await t.request('GET', '/api/admin/queue', { token: admin })).json)
      expect(queue.items.map((i) => i.submission.id)).not.toContain(id)
    }
  })
})

describe('who is an admin', () => {
  // How API Gateway hands the verified token's claims to the Lambda: every value as text.
  const claims = (email: string, extra: Record<string, unknown> = {}) => ({
    sub: `sub-${email}`,
    email,
    email_verified: 'true',
    token_use: 'id',
    ...extra,
  })
  const aws = adminRule(loadConfig({ AUTH_MODE: 'apigw', ADMIN_EMAILS: 'Owner@Gmail.com' }))

  it('in AWS, only a verified email on the admin list, in any letter case', () => {
    expect(identityFromClaims(claims('owner@gmail.com'), aws)?.isAdmin).toBe(true)
    expect(identityFromClaims(claims('OWNER@GMAIL.COM'), aws)?.isAdmin).toBe(true)
    expect(identityFromClaims(claims('owner@gmail.com', { email_verified: true }), aws)?.isAdmin).toBe(true)
    // The Cognito group alone grants nothing.
    expect(identityFromClaims(claims('someone@gmail.com', { 'cognito:groups': '[admin]' }), aws)?.isAdmin).toBe(false)
    // An unverified (or missing) email_verified claim isn't trusted.
    expect(identityFromClaims(claims('owner@gmail.com', { email_verified: 'false' }), aws)?.isAdmin).toBe(false)
    expect(identityFromClaims(claims('owner@gmail.com', { email_verified: undefined }), aws)?.isAdmin).toBe(false)
    // Look-alikes don't match.
    expect(identityFromClaims(claims('owner@gmail.com.evil.io'), aws)?.isAdmin).toBe(false)
    expect(identityFromClaims(claims('xowner@gmail.com'), aws)?.isAdmin).toBe(false)
  })

  it('in AWS without an admin list, nobody (the group does not count)', () => {
    const none = adminRule(loadConfig({ AUTH_MODE: 'apigw' }))
    expect(identityFromClaims(claims('owner@gmail.com', { 'cognito:groups': '[admin]' }), none)?.isAdmin).toBe(false)
  })

  it('refuses access tokens and tokens without an email', () => {
    expect(identityFromClaims(claims('owner@gmail.com', { token_use: 'access' }), aws)).toBeNull()
    expect(identityFromClaims(claims(''), aws)).toBeNull()
  })

  it('reads the list strictly', () => {
    expect(parseAdminEmails(' A@x.io, b@Y.io a@X.io ')).toEqual(['a@x.io', 'b@y.io'])
    expect(parseAdminEmails(undefined)).toEqual([])
    expect(() => parseAdminEmails('owner@gmail.com, not-an-email')).toThrow(/not-an-email/)
    expect(() => loadConfig({ ADMIN_EMAILS: 'owner@gmail' })).toThrow(/ADMIN_EMAILS/)
  })
})

describe('with an admin list', () => {
  let s: TestApp
  beforeAll(async () => {
    s = await createTestApp({ ADMIN_EMAILS: 'Owner@Example.com' })
  })
  afterAll(async () => {
    await s.close()
  })

  it('lets the listed owner in (any letter case), and nobody else, even with the admin group', async () => {
    const creator = await s.creator('maker')
    const res = await s.request('POST', '/api/prompts', { token: creator, body: promptInput() })
    expect(res.status).toBe(201)
    const id = res.json.id as string

    const owner = await s.token('owner@example.com')
    const ownerUpper = await s.token('OWNER@EXAMPLE.COM')
    const groupOnly = await s.token('someone@example.com', { admin: true })
    const unverified = await s.token('owner@example.com', { emailVerified: false })

    for (const [token, admin] of [
      [owner, true],
      [ownerUpper, true],
      [groupOnly, false],
      [unverified, false],
      [creator, false],
    ] as const) {
      expect(meResponse.parse((await s.request('GET', '/api/me', { token })).json).isAdmin).toBe(admin)
      expect((await s.request('GET', '/api/admin/queue', { token })).status).toBe(admin ? 200 : 403)
    }
    expect((await s.request('GET', '/api/admin/queue')).status).toBe(401)

    // Every admin route, for each kind of caller that isn't the owner.
    const routes: Array<[string, string, unknown?]> = [
      ['GET', '/api/admin/queue'],
      ['POST', `/api/admin/prompts/${id}/approve`],
      ['POST', `/api/admin/prompts/${id}/reject`, {}],
      ['POST', `/api/admin/prompts/${id}/remove`, { reason: 'nope nope' }],
      ['GET', '/api/admin/reports'],
      ['POST', '/api/admin/reports/1/resolve', { action: 'dismiss' }],
      ['GET', '/api/admin/avatars'],
      ['POST', '/api/admin/users/maker/remove-avatar'],
      ['POST', '/api/admin/users/maker/ban', {}],
      ['POST', '/api/admin/users/maker/unban'],
    ]
    for (const [method, path, body] of routes) {
      for (const token of [groupOnly, unverified, creator]) {
        expect((await s.request(method, path, { token, body })).status, `${method} ${path}`).toBe(403)
      }
      expect((await s.request(method, path, { body })).status, `${method} ${path} signed out`).toBe(401)
    }
    const { rows } = await s.db.query<{ status: string }>('SELECT status FROM prompts WHERE id = $1', [id])
    expect(rows[0]!.status).toBe('pending')
    expect((await s.db.query('SELECT 1 FROM admin_log')).rowCount).toBe(0)

    // The owner reviews it.
    const queue = queueResponse.parse((await s.request('GET', '/api/admin/queue', { token: ownerUpper })).json)
    expect(queue.items.map((i) => i.submission.id)).toEqual([id])
    expect((await s.request('POST', `/api/admin/prompts/${id}/approve`, { token: owner })).status).toBe(200)
    const log = await s.db.query<{ action: string; actor_sub: string }>('SELECT action, actor_sub FROM admin_log')
    expect(log.rows).toEqual([{ action: 'approve', actor_sub: expect.stringMatching(/^dev-/) }])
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
