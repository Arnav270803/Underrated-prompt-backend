import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  meResponse,
  mySubmissionsResponse,
  profileSchema,
  submissionSchema,
  uploadSlotResponse,
} from '../src/contract/schemas'
import { DAY, HOUR } from '../src/core/time'
import { createTestApp, promptInput, type TestApp } from './helpers/app'
import { jpegBytes, webpBytes } from './helpers/images'

let t: TestApp

beforeAll(async () => {
  t = await createTestApp()
})
afterAll(async () => {
  await t.close()
})

describe('profile', () => {
  it('needs a sign-in', async () => {
    expect((await t.request('GET', '/api/me')).status).toBe(401)
    const forged = await t.request('GET', '/api/me', { headers: { authorization: 'Bearer abc.def.ghi' } })
    expect(forged.status).toBe(401)
  })

  it('reports no profile yet, then creates one', async () => {
    const token = await t.token('ana@example.com', { name: 'Ana' })
    const before = await t.request('GET', '/api/me', { token })
    expect(meResponse.parse(before.json)).toEqual({ profile: null, isAdmin: false, banned: false })

    const created = await t.request('POST', '/api/me', {
      token,
      body: { handle: 'Ana.Draws', displayName: 'Ana', bio: 'I draw', links: ['https://ana.example.com'] },
    })
    expect(created.status).toBe(201)
    expect(profileSchema.parse(created.json)).toMatchObject({ handle: 'ana.draws', displayName: 'Ana' })

    const again = await t.request('POST', '/api/me', { token, body: { handle: 'ana2', displayName: 'Ana' } })
    expect(again.status).toBe(409)
  })

  it('refuses taken, reserved and malformed handles', async () => {
    const token = await t.token('ben@example.com')
    const taken = await t.request('POST', '/api/me', { token, body: { handle: 'ana.draws', displayName: 'Ben' } })
    expect(taken.status).toBe(409)
    expect(taken.json.error.fields.handle).toMatch(/taken/)
    const reserved = await t.request('POST', '/api/me', { token, body: { handle: 'admin', displayName: 'Ben' } })
    expect(reserved.json.error.fields.handle).toMatch(/reserved/)
    const bad = await t.request('POST', '/api/me', { token, body: { handle: '9lives', displayName: 'Ben' } })
    expect(bad.status).toBe(400)
    const link = await t.request('POST', '/api/me', {
      token,
      body: { handle: 'ben', displayName: 'Ben', links: ['javascript:alert(1)'] },
    })
    expect(link.json.error.fields.links).toBeTruthy()
  })

  it('checks whether a handle is free', async () => {
    const token = await t.token('cara@example.com')
    const check = async (handle: string) => (await t.request('GET', `/api/handles/${handle}`, { token })).json
    expect(await check('ana.draws')).toEqual({ handle: 'ana.draws', available: false })
    expect(await check('Cara')).toEqual({ handle: 'cara', available: true })
    expect(await check('admin')).toEqual({ handle: 'admin', available: false })
    expect((await check('x')).available).toBe(false)
  })

  it('lets a handle change once every 14 days', async () => {
    const token = await t.creator('dana')
    const rename = (handle: string) => t.request('PATCH', '/api/me', { token, body: { handle, displayName: 'Dana' } })
    expect((await rename('dana.new')).json.handle).toBe('dana.new')
    const tooSoon = await rename('dana.newer')
    expect(tooSoon.status).toBe(400)
    expect(tooSoon.json.error.fields.handle).toMatch(/again on/)
    t.advance(15 * DAY)
    expect((await rename('dana.newer')).status).toBe(200)
  })

  it('asks the publisher to rewrite pages when a creator with published prompts changes their name', async () => {
    await t.publish({}, 'eli')
    const token = await t.creator('eli')
    await t.db.query('DELETE FROM outbox')
    const patch = (body: object) => t.request('PATCH', '/api/me', { token, body: { handle: 'eli', ...body } })
    const outbox = async () => {
      const { rows } = await t.db.query<{ kind: string; payload: object }>('SELECT kind, payload FROM outbox')
      await t.db.query('DELETE FROM outbox')
      return rows
    }
    await patch({ displayName: 'Eli Renamed' })
    expect(await outbox()).toEqual([{ kind: 'author', payload: { oldHandle: 'eli', cards: true } }])
    await patch({ displayName: 'Eli Renamed', bio: 'Now with a bio' })
    expect(await outbox()).toEqual([{ kind: 'author', payload: { oldHandle: 'eli', cards: false } }])
    await patch({ displayName: 'Eli Renamed', bio: 'Now with a bio' })
    expect(await outbox()).toEqual([])
  })
})

describe('uploads', () => {
  it('needs a profile', async () => {
    const token = await t.token('noprofile@example.com')
    const res = await t.request('POST', '/api/uploads', { token })
    expect(res.status).toBe(403)
    expect(res.json.error.code).toBe('profile_required')
  })

  it('hands out a slot for both image sizes, restricted to WebP', async () => {
    const token = await t.creator('fay')
    const res = await t.request('POST', '/api/uploads', { token })
    expect(res.status).toBe(201)
    const slot = uploadSlotResponse.parse(res.json)
    expect(slot.full.fields.key).toMatch(/^uploads\/[0-9a-f-]+\/[A-Za-z0-9]{16}\/full\.webp$/)
    expect(slot.thumb.fields.key).toMatch(/thumb\.webp$/)
    expect(slot.full.maxBytes).toBe(1_500_000)
  })

  it('limits slots to 20 an hour', async () => {
    const token = await t.creator('gus')
    const statuses: number[] = []
    for (let i = 0; i < 21; i++) statuses.push((await t.request('POST', '/api/uploads', { token })).status)
    expect(statuses.filter((s) => s === 201).length).toBe(20)
    expect(statuses[20]).toBe(429)
  })
})

describe('submitting', () => {
  it('submits a prompt with an image; it waits for review', async () => {
    const token = await t.creator('hana')
    const uploadId = await t.upload(token)
    const res = await t.request('POST', '/api/prompts', {
      token,
      body: promptInput({ images: [{ uploadId, role: 'result', alt: 'A bottle on slate' }] }),
    })
    expect(res.status).toBe(201)
    const submission = submissionSchema.parse(res.json)
    expect(submission.status).toBe('pending')
    expect(submission.variables).toEqual(['product', 'mood'])
    expect(submission.images).toHaveLength(1)
    expect(submission.images[0]).toMatchObject({ width: 1200, height: 900, role: 'result', alt: 'A bottle on slate' })
    // Not public yet: shown through a signed private link.
    expect(submission.images[0]!.url).toMatch(/^\/dev-storage\/private\/uploads\/.+\?exp=\d+&sig=/)

    const reuse = await t.request('POST', '/api/prompts', {
      token,
      body: promptInput({ images: [{ uploadId, role: 'result' }] }),
    })
    expect(reuse.status).toBe(400)
    expect(reuse.json.error.fields.images).toBeTruthy()
  })

  it('refuses bad image files', async () => {
    const token = await t.creator('ivan')
    const tryWith = async (options: Parameters<TestApp['upload']>[1]) => {
      const uploadId = await t.upload(token, options)
      return t.request('POST', '/api/prompts', { token, body: promptInput({ images: [{ uploadId, role: 'result' }] }) })
    }
    const notWebp = new TextEncoder().encode('\x89PNG\r\n\x1a\n not a webp at all, just some bytes here')
    expect((await tryWith({ full: notWebp })).status).toBe(400)
    expect((await tryWith({ full: webpBytes('VP8X', 3000, 2000) })).status).toBe(400)
    expect((await tryWith({ full: webpBytes('VP8X', 800, 600, { animated: true }) })).status).toBe(400)
    // The card-size file must be the same picture: same shape.
    expect((await tryWith({ width: 1200, height: 900, thumb: webpBytes('VP8', 600, 600) })).status).toBe(400)
    // A thumbnail larger than the card size.
    expect((await tryWith({ width: 1200, height: 900, thumb: webpBytes('VP8', 1200, 900) })).status).toBe(400)
  })

  it('accepts JPEG from browsers that cannot make WebP, but only in a JPEG slot', async () => {
    const token = await t.creator('safari')
    const uploadId = await t.upload(token, { contentType: 'image/jpeg' })
    const res = await t.request('POST', '/api/prompts', {
      token,
      body: promptInput({ images: [{ uploadId, role: 'result' }] }),
    })
    expect(res.status).toBe(201)
    expect(res.json.images[0]).toMatchObject({ width: 1200, height: 900 })
    // A WebP slot holding a JPEG (or the other way round) is refused.
    const mixed = await t.upload(token, { full: jpegBytes(1200, 900), thumb: jpegBytes(640, 480) })
    const refused = await t.request('POST', '/api/prompts', {
      token,
      body: promptInput({ images: [{ uploadId: mixed, role: 'result' }] }),
    })
    expect(refused.status).toBe(400)
    const png = await t.request('POST', '/api/uploads', { token, body: { contentType: 'image/png' } })
    expect(png.status).toBe(400)
  })

  it("refuses another creator's upload and expired uploads", async () => {
    const owner = await t.creator('jade')
    const thief = await t.creator('kurt')
    const uploadId = await t.upload(owner)
    const stolen = await t.request('POST', '/api/prompts', {
      token: thief,
      body: promptInput({ images: [{ uploadId, role: 'result' }] }),
    })
    expect(stolen.status).toBe(400)

    const old = await t.upload(owner)
    t.advance(25 * HOUR)
    const expired = await t.request('POST', '/api/prompts', {
      token: owner,
      body: promptInput({ images: [{ uploadId: old, role: 'result' }] }),
    })
    expect(expired.status).toBe(400)
  })

  it('refuses exact duplicates of a live prompt, ignoring case and spacing', async () => {
    const token = await t.creator('lena')
    const body = 'Write a haiku about {{topic}} that ends with an unexpected twist about time.'
    expect((await t.request('POST', '/api/prompts', { token, body: promptInput({ body }) })).status).toBe(201)
    const copy = await t.request('POST', '/api/prompts', {
      token: await t.creator('milo'),
      body: promptInput({ body: `  ${body.toUpperCase().replace(/ /g, '   ')}  ` }),
    })
    expect(copy.status).toBe(409)
    expect(copy.json.error.fields.body).toMatch(/already on the site/)
  })

  it('allows 3 prompts waiting for review and 5 submissions a day', async () => {
    const token = await t.creator('nora')
    const submit = () => t.request('POST', '/api/prompts', { token, body: promptInput() })
    const ids: string[] = []
    for (let i = 0; i < 3; i++) ids.push((await submit()).json.id)
    const fourth = await submit()
    expect(fourth.status).toBe(429)
    expect(fourth.json.error.message).toMatch(/3 prompts waiting/)

    // Withdrawing frees a review slot, but the daily limit still counts them.
    for (const id of ids) expect((await t.request('DELETE', `/api/prompts/${id}`, { token })).status).toBe(200)
    expect((await submit()).status).toBe(201)
    expect((await submit()).status).toBe(201)
    const sixth = await submit()
    expect(sixth.status).toBe(429)
    expect(sixth.json.error.message).toMatch(/5 prompts a day/)
  })

  it('validates the form fields', async () => {
    const token = await t.creator('omar')
    const res = await t.request('POST', '/api/prompts', {
      token,
      body: { title: 'Hi', body: 'short', type: 'poetry', whatItDoes: '', tools: [] },
    })
    expect(res.status).toBe(400)
    expect(Object.keys(res.json.error.fields).sort()).toEqual(['body', 'title', 'tools', 'type', 'whatItDoes'])
  })
})

describe('editing and deleting', () => {
  it('edits a waiting prompt: keeps, re-orders and replaces images', async () => {
    const token = await t.creator('pia')
    const first = await t.upload(token)
    const second = await t.upload(token, { width: 800, height: 1000 })
    const created = await t.request('POST', '/api/prompts', {
      token,
      body: promptInput({
        images: [
          { uploadId: first, role: 'result' },
          { uploadId: second, role: 'input' },
        ],
      }),
    })
    const [keep, drop] = created.json.images as Array<{ id: string }>
    const dropped = await t.db.query<{ full_key: string }>('SELECT full_key FROM prompt_images WHERE id = $1', [
      drop!.id,
    ])
    const third = await t.upload(token, { width: 1000, height: 1000 })
    const edited = await t.request('PATCH', `/api/prompts/${created.json.id}`, {
      token,
      body: promptInput({
        title: 'A better title',
        images: [
          { uploadId: third, role: 'result', alt: 'new first' },
          { imageId: keep!.id, role: 'result', alt: 'kept' },
        ],
      }),
    })
    expect(edited.status).toBe(200)
    expect(edited.json.title).toBe('A better title')
    expect(edited.json.images.map((i: { alt: string }) => i.alt)).toEqual(['new first', 'kept'])
    expect(await t.storage.headPrivate(dropped.rows[0]!.full_key)).toBeNull()
  })

  it("can't touch another creator's prompt", async () => {
    const owner = await t.creator('quinn')
    const other = await t.creator('rosa')
    const created = await t.request('POST', '/api/prompts', { token: owner, body: promptInput() })
    const id = created.json.id
    expect((await t.request('PATCH', `/api/prompts/${id}`, { token: other, body: promptInput() })).status).toBe(404)
    expect((await t.request('DELETE', `/api/prompts/${id}`, { token: other })).status).toBe(404)
    const mine = await t.request('GET', '/api/me/prompts', { token: other })
    expect(mine.json.items.map((i: { id: string }) => i.id)).not.toContain(id)
  })

  it('sends a rejected prompt back to review when edited; published prompts are locked', async () => {
    const token = await t.creator('sam')
    const admin = await t.admin()
    const created = await t.request('POST', '/api/prompts', { token, body: promptInput() })
    const id = created.json.id
    await t.request('POST', `/api/admin/prompts/${id}/reject`, { token: admin, body: { reason: 'Too vague' } })
    const list = mySubmissionsResponse.parse((await t.request('GET', '/api/me/prompts', { token })).json)
    expect(list.items.find((i) => i.id === id)).toMatchObject({ status: 'rejected', rejectReason: 'Too vague' })

    const edited = await t.request('PATCH', `/api/prompts/${id}`, { token, body: promptInput() })
    expect(edited.json).toMatchObject({ status: 'pending', rejectReason: null })

    await t.request('POST', `/api/admin/prompts/${id}/approve`, { token: admin })
    const locked = await t.request('PATCH', `/api/prompts/${id}`, { token, body: promptInput() })
    expect(locked.status).toBe(409)
  })

  it('deleting a published prompt takes it down and queues the unpublish', async () => {
    const id = await t.publish({}, 'tara')
    const token = await t.creator('tara')
    await t.db.query('DELETE FROM outbox')
    expect((await t.request('DELETE', `/api/prompts/${id}`, { token })).status).toBe(200)
    const { rows } = await t.db.query<{ status: string; removed_by: string }>(
      'SELECT status, removed_by FROM prompts WHERE id = $1',
      [id],
    )
    expect(rows[0]).toEqual({ status: 'removed', removed_by: 'author' })
    const outbox = await t.db.query<{ kind: string; ref: string }>('SELECT kind, ref FROM outbox')
    expect(outbox.rows).toEqual([{ kind: 'unpublish', ref: id }])
    // Hidden from their list, and gone for good from their point of view.
    const mine = await t.request('GET', '/api/me/prompts', { token })
    expect(mine.json.items.map((i: { id: string }) => i.id)).not.toContain(id)
    expect((await t.request('DELETE', `/api/prompts/${id}`, { token })).status).toBe(404)
  })

  it('deleting a waiting prompt removes it and its files', async () => {
    const token = await t.creator('uma')
    const uploadId = await t.upload(token)
    const created = await t.request('POST', '/api/prompts', {
      token,
      body: promptInput({ images: [{ uploadId, role: 'result' }] }),
    })
    const { rows } = await t.db.query<{ full_key: string; thumb_key: string }>(
      'SELECT full_key, thumb_key FROM prompt_images WHERE prompt_id = $1',
      [created.json.id],
    )
    expect((await t.request('DELETE', `/api/prompts/${created.json.id}`, { token })).status).toBe(200)
    expect(await t.storage.headPrivate(rows[0]!.full_key)).toBeNull()
    expect(await t.storage.headPrivate(rows[0]!.thumb_key)).toBeNull()
    expect((await t.db.query('SELECT 1 FROM prompts WHERE id = $1', [created.json.id])).rowCount).toBe(0)
  })
})
