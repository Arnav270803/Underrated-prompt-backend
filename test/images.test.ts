/**
 * Example images of prompts and skills, from the upload form to the site and off it again: how many, which files, what
 * happens to them, and what the admin can change on what is published.
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { S3Client } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ItemKind } from '../src/contract/catalog'
import {
  creatorFileSchema,
  FILE_PATHS,
  feedFileSchema,
  promptFileSchema,
  searchIndexFileSchema,
  skillFileSchema,
  skillsFileSchema,
} from '../src/contract/files'
import { CONTENT_LIMITS, IMAGE_LIMITS } from '../src/contract/limits'
import {
  curationResponse,
  itemImagesResponse,
  mySkillsResponse,
  type PublicImage,
  queueResponse,
  skillSubmissionSchema,
  submissionSchema,
  uploadSlotResponse,
} from '../src/contract/schemas'
import { DAY, HOUR, MINUTE } from '../src/core/time'
import { deleteSkill } from '../src/db/sql/skills'
import { type PublisherTask, runPublisher } from '../src/publisher/run'
import { importItems, importRequest } from '../src/services/imports'
import { S3Storage } from '../src/storage/s3'
import type { Storage } from '../src/storage/types'
import { createTestApp, promptInput, skillInput, type TestApp } from './helpers/app'
import { jpegBytes, jpegSegment, webpBytes, webpChunk } from './helpers/images'

let t: TestApp
let admin: string
const invalidated: string[] = []
let storage: Storage

beforeAll(async () => {
  t = await createTestApp({ PUBLIC_BASE_URL: 'https://underrated.example' })
  admin = await t.admin()
  // The test storage, recording what the CDN is asked to forget.
  storage = new Proxy(t.storage as Storage, {
    get(target, prop) {
      if (prop === 'requestInvalidation') return async (paths: string[]) => void invalidated.push(...paths)
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
})
afterAll(async () => {
  await t.close()
})

/** A run of the publisher, a minute later. */
async function publish(force?: PublisherTask[]) {
  t.advance(MINUTE)
  return runPublisher({ ...t.deps, storage }, { force })
}
const json = async (key: string) => JSON.parse(await readFile(join(t.root, 'public', key), 'utf8'))
const exists = (key: string) => stat(join(t.root, 'public', key.replace(/^\//, ''))).then(Boolean, () => false)
async function filesIn(side: 'public' | 'private', folder: string): Promise<string[]> {
  const base = join(t.root, side)
  const entries = await readdir(join(base, folder), { recursive: true, withFileTypes: true }).catch(() => [])
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(base, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort()
}

let people = 0
/** Somebody who hasn't shared anything yet. */
const somebody = () => t.creator(`somebody${people++}`)

/** What the two share forms send. */
const FORMS: Record<ItemKind, { path: string; input: (images: unknown[]) => object }> = {
  prompt: { path: '/api/prompts', input: (images) => promptInput({ images: images as never }) },
  skill: { path: '/api/skills', input: (images) => skillInput({ images: images as never }) },
}
const KINDS = ['prompt', 'skill'] as const

async function uploads(token: string, count: number, options: Parameters<TestApp['upload']>[1] = {}) {
  const ids: string[] = []
  for (let i = 0; i < count; i++) ids.push(await t.upload(token, options))
  return ids
}
const submit = async (kind: ItemKind, token: string, images: unknown[]) =>
  t.request('POST', FORMS[kind].path, { token, body: FORMS[kind].input(images) })

/** Submits with fresh uploads of somebody's. */
async function submitWith(kind: ItemKind, count: number, options: Parameters<TestApp['upload']>[1] = {}) {
  const token = await somebody()
  const ids = await uploads(token, count, options)
  return {
    token,
    res: await submit(
      kind,
      token,
      ids.map((uploadId, i) => ({ uploadId, alt: `Image ${i + 1}` })),
    ),
  }
}

/** Published, with `count` images, and on the site. */
async function live(kind: ItemKind, count: number): Promise<string> {
  const { res } = await submitWith(kind, count)
  expect(res.status).toBe(201)
  const approved = await t.request('POST', `/api/admin/${kind}s/${res.json.id}/approve`, { token: admin })
  expect(approved.status).toBe(200)
  await publish()
  return res.json.id
}

const adminPath = (kind: ItemKind, id: string) => `/api/admin/${kind}s/${id}/images`
const imagesNow = async (kind: ItemKind, id: string): Promise<PublicImage[]> =>
  itemImagesResponse.parse((await t.request('GET', adminPath(kind, id), { token: admin })).json).images
const setImages = (kind: ItemKind, id: string, images: unknown[], before?: string[]) =>
  t.request('PUT', adminPath(kind, id), { token: admin, body: { images, before } })
const ids = (images: Array<{ id: string }>) => images.map(({ id }) => id)
const kept = (images: PublicImage[]) => images.map(({ id, role, alt }) => ({ imageId: id, role, alt }))

/** The images on its public page. */
async function pageImages(kind: ItemKind, id: string): Promise<PublicImage[]> {
  if (kind === 'prompt') return promptFileSchema.parse(await json(FILE_PATHS.prompt(id))).prompt.images
  return skillFileSchema.parse(await json(FILE_PATHS.skill(id))).skill.images ?? []
}
/** The images on its card: in the New feed, or in the list of skills. */
async function cardImages(kind: ItemKind, id: string): Promise<PublicImage[] | undefined> {
  if (kind === 'prompt') {
    const { items } = searchIndexFileSchema.parse(await json(FILE_PATHS.searchIndex))
    return items.find((card) => card.id === id)?.images
  }
  return skillsFileSchema.parse(await json(FILE_PATHS.skills)).items.find((card) => card.id === id)?.images
}

/* ---------------------------------------------------------------- how many */

describe.each(KINDS)('sharing a %s', (kind) => {
  const schema = kind === 'prompt' ? submissionSchema : skillSubmissionSchema

  it.each([0, 1, 2, 4])('with %i images', async (count) => {
    const { token, res } = await submitWith(kind, count)
    expect(res.status).toBe(201)
    const submission = schema.parse(res.json)
    expect(submission.status).toBe('pending')
    const images = submission.images ?? []
    expect(images.map(({ alt, role, width, height }) => [alt, role, width, height])).toEqual(
      Array.from({ length: count }, (_, i) => [`Image ${i + 1}`, 'result', 1200, 900]),
    )
    // Not public: shown through signed private links, to its creator and the admin.
    for (const image of images) {
      for (const url of [image.url, image.thumbUrl]) {
        expect(url).toMatch(/^\/dev-storage\/private\/uploads\/items\/.+\?exp=\d+&sig=/)
        expect((await t.storage.routes().request(url.replace('/dev-storage', ''))).status).toBe(200)
      }
    }
    expect(await filesIn('public', `img/${submission.id}`)).toEqual([])
    const mine = await t.request('GET', kind === 'prompt' ? '/api/me/prompts' : '/api/me/skills', { token })
    const [own] = mine.json.items as Array<{ id: string; images?: unknown[] }>
    expect([own!.id, own!.images?.length ?? 0]).toEqual([submission.id, count])
  })

  it('a fifth is refused, and nothing of it is kept', async () => {
    const { token, res } = await submitWith(kind, CONTENT_LIMITS.images + 1)
    expect(res.status).toBe(400)
    expect(res.json.error).toMatchObject({ code: 'validation', fields: { images: 'Up to 4 images' } })
    const mine = await t.request('GET', kind === 'prompt' ? '/api/me/prompts' : '/api/me/skills', { token })
    expect(mine.json.items).toEqual([])
  })

  it('without the field at all, as before', async () => {
    const { images: _, ...input } = FORMS[kind].input([]) as { images: unknown }
    const res = await t.request('POST', FORMS[kind].path, { token: await somebody(), body: input })
    expect(res.status).toBe(201)
    expect(res.json.images ?? []).toEqual([])
  })

  it('editing it keeps, reorders, adds and removes; and keeps to four', async () => {
    const { token, res } = await submitWith(kind, 2)
    const [first, second] = res.json.images as PublicImage[]
    const path = `${FORMS[kind].path}/${res.json.id}`
    const edit = (images: unknown[]) => t.request('PATCH', path, { token, body: FORMS[kind].input(images) })
    const [third, fourth, fifth] = await uploads(token, 3)

    const more = await edit([
      { imageId: second!.id, alt: 'now first' },
      { imageId: first!.id },
      { uploadId: third },
      { uploadId: fourth },
    ])
    expect(more.status).toBe(200)
    expect(ids(more.json.images).slice(0, 2)).toEqual([second!.id, first!.id])
    expect(more.json.images.map(({ alt }: PublicImage) => alt)).toEqual(['now first', '', '', ''])
    expect(await filesIn('private', `uploads/items/${res.json.id}`)).toHaveLength(8)

    const tooMany = await edit([...kept(more.json.images), { uploadId: fifth }])
    expect([tooMany.status, tooMany.json.error.fields]).toEqual([400, { images: 'Up to 4 images' }])
    const twice = await edit([{ imageId: first!.id }, { imageId: first!.id }])
    expect(twice.json.error.fields.images).toMatch(/added twice/)
    const notIts = await edit([{ imageId: 'ZZZZZZZZZZ' }])
    expect(notIts.json.error.fields.images).toMatch(/no longer exists/)
    // Refused: everything as it was.
    expect(await filesIn('private', `uploads/items/${res.json.id}`)).toHaveLength(8)

    const none = await edit([])
    expect(none.json.images ?? []).toEqual([])
    expect(await filesIn('private', `uploads/items/${res.json.id}`)).toEqual([])
  })

  it('withdrawing it deletes its files', async () => {
    const { token, res } = await submitWith(kind, 4)
    expect(await filesIn('private', `uploads/items/${res.json.id}`)).toHaveLength(8)
    expect((await t.request('DELETE', `${FORMS[kind].path}/${res.json.id}`, { token })).status).toBe(200)
    expect(await filesIn('private', `uploads/items/${res.json.id}`)).toEqual([])
    expect((await t.request('DELETE', `${FORMS[kind].path}/${res.json.id}`, { token })).status).toBe(404)
  })

  it("needs a sign-in, and an image of one's own", async () => {
    expect((await t.request('POST', FORMS[kind].path, { body: FORMS[kind].input([]) })).status).toBe(401)
    const [theirs] = await uploads(await somebody(), 1)
    const stolen = await submit(kind, await somebody(), [{ uploadId: theirs }])
    expect([stolen.status, Object.keys(stolen.json.error.fields)]).toEqual([400, ['images']])
    // Nor one the site's own account was given (for the admin), nor one that is in use.
    const site = await t.upload(admin, { admin: true })
    expect((await submit(kind, await somebody(), [{ uploadId: site }])).status).toBe(400)
    const { token, res } = await submitWith(kind, 1)
    const { rows } = await t.db.query<{ id: string }>(`SELECT id FROM uploads WHERE status = 'attached' LIMIT 1`)
    expect((await submit(kind, token, [{ uploadId: rows[0]!.id }])).status).toBe(400)
    // A new submission can't take over an image of another.
    const taken = await submit(kind, token, [{ imageId: res.json.images[0].id }])
    expect(taken.json.error.fields.images).toMatch(/as uploads/)
  })
})

/* ---------------------------------------------------------------- which files */

describe('what is in an upload is checked, not what it is called', () => {
  const tryWith = async (kind: ItemKind, options: Parameters<TestApp['upload']>[1]) => {
    const { res } = await submitWith(kind, 1, options)
    return [res.status, res.json?.error?.fields?.images ?? 'fine']
  }
  const text = (value: string) => new TextEncoder().encode(value.padEnd(200, ' '))
  const NOT_A_PICTURE = [400, 'One of the images isn’t a picture we can use. Try a JPG, PNG or WebP.']
  const TOO_LARGE = [400, 'One of the images is too large. Remove it and add it again.']
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...text('IHDR')])
  const gif = text('GIF89a')

  it.each(KINDS)('%s: only WebP and JPEG have an upload form', async () => {
    const token = await somebody()
    for (const contentType of ['image/png', 'image/gif', 'image/svg+xml', 'text/html', 'application/pdf', '']) {
      for (const [path, who] of [
        ['/api/uploads', token],
        ['/api/admin/uploads', admin],
      ] as const) {
        const res = await t.request('POST', path, { token: who, body: { contentType } })
        expect([res.status, res.json.error.fields], contentType).toEqual([
          400,
          { contentType: 'Images must be WebP or JPEG' },
        ])
      }
    }
  })

  it.each(KINDS)('%s: a file that isn’t what the form said is refused', async (kind) => {
    // Sent as image/webp, and not one.
    for (const full of [png, gif, text('<!doctype html><script>alert(1)</script>'), text('%PDF-1.7'), text('<svg/>')]) {
      expect(await tryWith(kind, { full })).toEqual(NOT_A_PICTURE)
    }
    expect(await tryWith(kind, { thumb: png })).toEqual(NOT_A_PICTURE)
    // A JPEG called WebP, and the other way round.
    expect(await tryWith(kind, { full: jpegBytes(1200, 900), thumb: jpegBytes(640, 480) })).toEqual(NOT_A_PICTURE)
    const swapped = { contentType: 'image/jpeg', full: webpBytes('VP8', 1200, 900), thumb: webpBytes('VP8', 640, 480) }
    expect(await tryWith(kind, swapped as never)).toEqual(NOT_A_PICTURE)
    // Moving pictures, and files that only begin like one.
    expect(await tryWith(kind, { full: webpBytes('VP8X', 1200, 900, { animated: true }) })).toEqual(NOT_A_PICTURE)
    const animation = webpBytes('VP8X', 1200, 900, { chunks: [webpChunk('ANIM', '123456')] })
    expect(await tryWith(kind, { full: animation })).toEqual(NOT_A_PICTURE)
    expect(await tryWith(kind, { full: webpBytes('VP8', 1200, 900, { size: 4000 }).slice(0, 3000) })).toEqual(
      NOT_A_PICTURE,
    )
    const jpeg = (full: Uint8Array) => tryWith(kind, { contentType: 'image/jpeg', full })
    expect(await jpeg(jpegBytes(1200, 900, { size: 4000 }).slice(0, 3000))).toEqual(NOT_A_PICTURE)
    const behind = new Uint8Array([...webpBytes('VP8', 1200, 900), ...text('<script>alert(1)</script>')])
    expect(await tryWith(kind, { full: behind })).toEqual(NOT_A_PICTURE)
    // What the header says and what the picture in it is.
    const lying = webpBytes('VP8X', 1200, 900)
    lying.set(webpBytes('VP8', 4000, 900).subarray(20, 30), 38)
    expect(await tryWith(kind, { full: lying })).toEqual(NOT_A_PICTURE)
  })

  it.each(KINDS)('%s: one that is too large is refused, in bytes and in pixels', async (kind) => {
    const { full, thumb } = IMAGE_LIMITS
    const bytes = (size: number) => webpBytes('VP8', 1200, 900, { size })
    expect(await tryWith(kind, { full: bytes(full.maxBytes + 1) })).toEqual(TOO_LARGE)
    expect(await tryWith(kind, { thumb: webpBytes('VP8', 640, 480, { size: thumb.maxBytes + 1 }) })).toEqual(TOO_LARGE)
    expect(await tryWith(kind, { full: webpBytes('VP8', full.maxSide + 1, 900) })).toEqual(TOO_LARGE)
    expect(await tryWith(kind, { thumb: webpBytes('VP8', 1200, 900) })).toEqual(TOO_LARGE)
    // Right at the limit it's fine.
    expect(await tryWith(kind, { full: bytes(full.maxBytes) })).toEqual([201, 'fine'])
  })

  it('one that never arrived, or whose thumbnail is another picture, is refused', async () => {
    const token = await somebody()
    const slot = await t.request('POST', '/api/uploads', { token })
    const missing = await submit('skill', token, [{ uploadId: slot.json.uploadId }])
    expect(missing.json.error.fields.images).toMatch(/didn’t arrive/)
    expect(await tryWith('skill', { thumb: webpBytes('VP8', 600, 600) })).toEqual([
      400,
      'One of the images didn’t upload properly. Remove it and add it again.',
    ])
  })

  it('JPEG is taken from browsers that can’t make WebP', async () => {
    for (const kind of KINDS) expect(await tryWith(kind, { contentType: 'image/jpeg' })).toEqual([201, 'fine'])
  })

  it('the form takes one file name, one type, and no more bytes than allowed', async () => {
    const token = await somebody()
    for (const [path, who] of [
      ['/api/uploads', token],
      ['/api/admin/uploads', admin],
    ] as const) {
      const res = await t.request('POST', path, { token: who, body: { contentType: 'image/webp' } })
      expect(res.status).toBe(201)
      const slot = uploadSlotResponse.parse(res.json)
      expect([slot.full.maxBytes, slot.thumb.maxBytes]).toEqual([1_500_000, 300_000])
      expect(slot.full.fields.key).toMatch(/^uploads\/[0-9a-f-]{36}\/[0-9A-Za-z]{16}\/full\.webp$/)
      const send = async (changes: Record<string, string>, size: number) => {
        const form = new FormData()
        for (const [key, value] of Object.entries({ ...slot.full.fields, ...changes })) form.append(key, value)
        form.append('file', new Blob([new Uint8Array(size)]))
        return (await t.storage.routes().request('/upload', { method: 'POST', body: form })).status
      }
      expect(await send({}, 1_500_001)).toBe(400)
      expect(await send({}, 0)).toBe(400)
      expect(await send({ 'Content-Type': 'text/html' }, 100)).toBe(403)
      expect(await send({ key: `uploads/items/AAAAAAAAAA/BBBBBBBBBB.webp` }, 100)).toBe(403)
      expect(await send({}, 1_500_000)).toBe(204)
      expect(slot.expiresAt).toBe(new Date(t.now().getTime() + 15 * MINUTE).toISOString())
    }
  })

  it('in AWS the form is a policy S3 enforces', async () => {
    const credentials = { accessKeyId: 'AKIATEST', secretAccessKey: 'secret' }
    const s3 = new S3Storage({
      publicBucket: 'public',
      privateBucket: 'private',
      region: 'us-east-1',
      client: new S3Client({ region: 'us-east-1', credentials }),
    })
    const { fields } = await s3.presignUpload('uploads/u/x/full.webp', {
      contentType: 'image/webp',
      maxBytes: IMAGE_LIMITS.full.maxBytes,
      expiresSeconds: 900,
    })
    const policy = JSON.parse(Buffer.from(fields.Policy!, 'base64').toString())
    expect(policy.conditions).toEqual(
      expect.arrayContaining([
        ['content-length-range', 1, 1_500_000],
        ['eq', '$Content-Type', 'image/webp'],
        { key: 'uploads/u/x/full.webp' },
        { bucket: 'private' },
      ]),
    )
    // Nothing about it makes the object public.
    expect(JSON.stringify(fields)).not.toMatch(/acl/i)
  })

  it('an upload is used within a day, or not at all', async () => {
    const token = await somebody()
    const [old] = await uploads(token, 1)
    t.advance(25 * HOUR)
    expect((await submit('skill', token, [{ uploadId: old }])).status).toBe(400)
  })
})

/* ---------------------------------------------------------------- what is stored */

describe('what is stored', () => {
  const stored = async (id: string) => {
    const [key] = (await filesIn('private', `uploads/items/${id}`)).filter((name) => !/-t\.\w+$/.test(name))
    return Buffer.from((await t.storage.readPrivate(key!))!.bytes).toString('latin1')
  }

  it.each(KINDS)('%s: the picture, without what else the file says', async (kind) => {
    const webp = webpBytes('VP8X', 1200, 900, {
      chunks: [webpChunk('EXIF', 'GPS 52.5200 N'), webpChunk('XMP ', '<x:xmpmeta/>'), webpChunk('ICCP', 'a profile')],
    })
    webp[20] = 0x2c // (it says so, too)
    const { res } = await submitWith(kind, 1, { full: webp })
    expect(res.status).toBe(201)
    const file = await stored(res.json.id)
    expect(file).not.toMatch(/GPS|xmpmeta|EXIF|XMP/)
    expect(file).toContain('a profile')
    expect(file.charCodeAt(20)).toBe(0x20)

    const jpeg = jpegBytes(1200, 900, {
      segments: [
        jpegSegment(0xe1, 'Exif\0\0GPS 52.5200 N'),
        jpegSegment(0xe2, 'ICC_PROFILE\0a profile'),
        jpegSegment(0xe2, 'MPF\0another picture'),
        jpegSegment(0xed, 'Photoshop 3.0 IPTC'),
        jpegSegment(0xee, 'Adobe colours'),
        jpegSegment(0xfe, 'a comment'),
      ],
    })
    const behind = new Uint8Array([...jpeg, ...new TextEncoder().encode('a second picture')])
    const { res: second } = await submitWith(kind, 1, { contentType: 'image/jpeg', full: behind })
    expect(second.status).toBe(201)
    const photo = await stored(second.json.id)
    expect(photo).not.toMatch(/GPS|MPF|IPTC|comment|second picture/)
    expect(photo).toMatch(/JFIF.*ICC_PROFILE.*Adobe colours/s)
    expect(photo.endsWith('\xff\xd9')).toBe(true)
  })

  it('a form that is still valid can’t swap an image after it was checked; the upload itself is gone', async () => {
    const token = await somebody()
    const slot = (await t.request('POST', '/api/uploads', { token })).json
    await t.storage.putPrivate(slot.full.fields.key, webpBytes('VP8', 1200, 900, { size: 5000 }), 'image/webp')
    await t.storage.putPrivate(slot.thumb.fields.key, webpBytes('VP8', 640, 480), 'image/webp')
    const res = await submit('prompt', token, [{ uploadId: slot.uploadId }])
    expect(res.status).toBe(201)
    for (const { key } of [slot.full.fields, slot.thumb.fields]) expect(await t.storage.headPrivate(key)).toBeNull()

    // The same form again, with something else.
    await t.storage.putPrivate(slot.full.fields.key, new TextEncoder().encode('<script>'), 'image/webp')
    const approved = await t.request('POST', `/api/admin/prompts/${res.json.id}/approve`, { token: admin })
    expect(approved.status).toBe(200)
    await publish()
    const [image] = await pageImages('prompt', res.json.id)
    const file = await readFile(join(t.root, 'public', image!.url))
    expect([file.length, file.subarray(0, 4).toString()]).toEqual([5000, 'RIFF'])
  })

  it('one that isn’t put to use leaves no file behind', async () => {
    const body = 'Write a limerick about {{topic}} that is already on the site, word for word.'
    expect(
      (await t.request('POST', '/api/prompts', { token: await somebody(), body: promptInput({ body }) })).status,
    ).toBe(201)
    const before = await filesIn('private', 'uploads/items')
    const token = await somebody()
    const [uploadId] = await uploads(token, 1)
    const duplicate = await t.request('POST', '/api/prompts', {
      token,
      body: promptInput({ body, images: [{ uploadId }] }),
    })
    expect(duplicate.status).toBe(409)
    expect(await filesIn('private', 'uploads/items')).toEqual(before)
    // It can still be used for something else.
    expect((await submit('prompt', token, [{ uploadId }])).status).toBe(201)
  })

  it('two submissions at once can’t both use one upload', async () => {
    const token = await somebody()
    const [uploadId] = await uploads(token, 1)
    const results = await Promise.all([submit('prompt', token, [{ uploadId }]), submit('skill', token, [{ uploadId }])])
    expect(results.map(({ status }) => status).sort()).toEqual([201, 400])
    const refused = results.find(({ status }) => status === 400)!
    expect(refused.json.error.fields.images).toBeTruthy()
  })
})

/* ---------------------------------------------------------------- skills that creators share */

describe('skills that creators share', () => {
  it('wait for review, are on no public file, and can’t be what only the admin makes them', async () => {
    const token = await somebody()
    const extra = { adminChoice: true, credit: { authors: [{ name: 'x' }] }, status: 'published', caveats: ['y'] }
    const res = await t.request('POST', '/api/skills', { token, body: { ...skillInput(), ...extra } })
    expect(res.status).toBe(201)
    expect(res.json).toMatchObject({ status: 'pending', caveats: [], rejectReason: null })
    expect([res.json.adminChoice, res.json.credit]).toEqual([undefined, undefined])
    await publish(['rebuild'])
    expect(await exists(FILE_PATHS.skill(res.json.id))).toBe(false)
    const list = skillsFileSchema.parse(await json(FILE_PATHS.skills))
    expect(ids(list.items)).not.toContain(res.json.id)
  })

  it('say how to install it: what was given, or by hand', async () => {
    const token = await somebody()
    const given = await t.request('POST', '/api/skills', { token, body: skillInput({ command: 'npx skills add a/b' }) })
    expect([given.json.command, given.json.install]).toEqual([
      'npx skills add a/b',
      [{ label: 'Install', command: 'npx skills add a/b' }],
    ])
    const none = await t.request('POST', '/api/skills', { token, body: skillInput({ command: '', name: 'My Skill' }) })
    expect(none.json.command).toBeUndefined()
    expect(none.json.install).toEqual([
      { label: 'By hand', text: 'Save the SKILL.md below as my-skill/SKILL.md in your agent’s skills folder.' },
    ])
  })

  it('keep to the limits of the form', async () => {
    const token = await somebody()
    const bad = await t.request('POST', '/api/skills', {
      token,
      body: { name: 'x', type: 'nope', whatItDoes: 'short', body: 'too short', command: 'x'.repeat(401) },
    })
    expect(bad.status).toBe(400)
    expect(Object.keys(bad.json.error.fields).sort()).toEqual(['body', 'command', 'name', 'type', 'whatItDoes'])
    const longest = skillInput({ body: '字'.repeat(16_000) })
    expect((await t.request('POST', '/api/skills', { token, body: longest })).status).toBe(201)
    const longer = skillInput({ body: 'x'.repeat(16_001) })
    expect((await t.request('POST', '/api/skills', { token, body: longer })).json.error.fields.body).toMatch(/16,000/)
  })

  it('are there once: the same text is refused, whoever posts it', async () => {
    const input = skillInput()
    expect((await t.request('POST', '/api/skills', { token: await somebody(), body: input })).status).toBe(201)
    const copy = { ...skillInput(), body: `  ${input.body.toUpperCase().replace(/ /g, '\n ')} ` }
    const res = await t.request('POST', '/api/skills', { token: await somebody(), body: copy })
    expect(res.status).toBe(409)
    expect(res.json.error.fields.body).toBe(`This exact skill is already on the site: “${input.name}”.`)
    // Editing one's own is no copy of itself.
    const token = await somebody()
    const own = await t.request('POST', '/api/skills', { token, body: skillInput() })
    const again = await t.request('PATCH', `/api/skills/${own.json.id}`, {
      token,
      body: { ...skillInput(), body: own.json.body },
    })
    expect(again.status).toBe(200)
  })

  it('count together with prompts: three waiting, five a day', async () => {
    const token = await somebody()
    const prompt = () => t.request('POST', '/api/prompts', { token, body: promptInput() })
    const skill = () => t.request('POST', '/api/skills', { token, body: skillInput() })
    const first = await prompt()
    const second = await skill()
    expect([first.status, second.status, (await skill()).status]).toEqual([201, 201, 201])
    for (const refused of [await prompt(), await skill()]) {
      expect(refused.status).toBe(429)
      expect(refused.json.error.message).toMatch(/3 prompts and skills waiting/)
    }
    await t.request('DELETE', `/api/skills/${second.json.id}`, { token })
    await t.request('DELETE', `/api/prompts/${first.json.id}`, { token })
    expect([(await skill()).status, (await prompt()).status]).toEqual([201, 201])
    await t.request(
      'POST',
      `/api/admin/skills/${(await t.request('GET', '/api/me/skills', { token })).json.items[0].id}/reject`,
      { token: admin },
    )
    const sixth = await skill()
    expect([sixth.status, sixth.json.error.message]).toEqual([
      429,
      'You can share up to 5 prompts and skills a day. Try again tomorrow.',
    ])
  })

  it('are their creator’s: nobody else sees, edits or deletes them, and a banned creator shares none', async () => {
    const token = await somebody()
    const { json: skill } = await t.request('POST', '/api/skills', { token, body: skillInput() })
    const other = await t.creator('other.one')
    const path = `/api/skills/${skill.id}`
    expect((await t.request('PATCH', path, { token: other, body: skillInput() })).status).toBe(404)
    expect((await t.request('DELETE', path, { token: other })).status).toBe(404)
    expect((await t.request('GET', '/api/me/skills', { token: other })).json).toEqual({ items: [] })
    expect((await t.request('GET', '/api/me/skills')).status).toBe(401)
    await t.request('POST', '/api/admin/users/other.one/ban', { token: admin, body: {} })
    const banned = await t.request('POST', '/api/skills', { token: other, body: skillInput() })
    expect([banned.status, banned.json.error.code]).toEqual([403, 'banned'])
    const noProfile = await t.token('nobody.yet@example.com')
    const res = await t.request('POST', '/api/skills', { token: noProfile, body: skillInput() })
    expect(res.json.error.code).toBe('profile_required')
  })

  it('are reviewed: approved, or turned down with or without a reason, edited and sent again', async () => {
    const token = await somebody()
    const { json: skill } = await t.request('POST', '/api/skills', { token, body: skillInput() })
    const path = `/api/admin/skills/${skill.id}`
    for (const action of ['approve', 'reject']) {
      expect((await t.request('POST', `${path}/${action}`, { token })).status).toBe(403)
      expect((await t.request('POST', `${path}/${action}`)).status).toBe(401)
    }
    const reason = 'Say what it needs'
    expect((await t.request('POST', `${path}/reject`, { token: admin, body: { reason } })).status).toBe(200)
    expect((await t.request('POST', `${path}/approve`, { token: admin })).status).toBe(409)
    const [own] = mySkillsResponse.parse((await t.request('GET', '/api/me/skills', { token })).json).items
    expect(own).toMatchObject({ status: 'rejected', rejectReason: reason })

    const edited = await t.request('PATCH', `/api/skills/${skill.id}`, { token, body: skillInput({ name: 'better' }) })
    expect(edited.json).toMatchObject({ name: 'better', status: 'pending', rejectReason: null })
    await t.db.query('DELETE FROM outbox')
    const results = await Promise.all([
      t.request('POST', `${path}/approve`, { token: admin }),
      t.request('POST', `${path}/approve`, { token: admin }),
    ])
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409])
    expect((await t.db.query('SELECT kind, ref FROM outbox')).rows).toEqual([{ kind: 'skill', ref: skill.id }])
    const locked = await t.request('PATCH', `/api/skills/${skill.id}`, { token, body: skillInput() })
    expect(locked.status).toBe(409)
    // Nor can it be withdrawn by a request that still saw it waiting.
    expect(await deleteSkill(t.db, skill.id)).toBe(false)
    const { rows } = await t.db.query<{ action: string }>(
      `SELECT action FROM admin_log WHERE target_id = $1 AND target_type = 'skill' ORDER BY id`,
      [skill.id],
    )
    expect(rows.map(({ action }) => action)).toEqual(['reject', 'approve'])

    await publish()
    const { skill: page } = skillFileSchema.parse(await json(FILE_PATHS.skill(skill.id)))
    expect(page).toMatchObject({ name: 'better', author: own!.author })
    expect(page).not.toHaveProperty('images')
    // Deleted by its creator: gone from the site.
    expect((await t.request('DELETE', `/api/skills/${skill.id}`, { token })).status).toBe(200)
    await publish()
    expect(await exists(FILE_PATHS.skill(skill.id))).toBe(false)
    expect((await t.request('GET', '/api/me/skills', { token })).json.items).toEqual([])
  })
})

/* ---------------------------------------------------------------- the review queue */

describe('the review queue', () => {
  it('has prompts and skills, each with all of its images', async () => {
    await t.db.query(`UPDATE prompts SET status = 'rejected' WHERE status = 'pending'`)
    await t.db.query(`UPDATE skills SET status = 'rejected' WHERE status = 'pending'`)
    const prompt = (await submitWith('prompt', 4)).res.json
    t.advance(MINUTE)
    const skill = (await submitWith('skill', 3)).res.json
    t.advance(MINUTE)
    const plain = (await submitWith('skill', 0)).res.json
    const queue = queueResponse.parse((await t.request('GET', '/api/admin/queue', { token: admin })).json)
    expect(queue.items.map(({ submission }) => submission.id)).toEqual([prompt.id])
    expect(queue.skills.map(({ submission }) => submission.id)).toEqual([skill.id, plain.id])
    expect(queue.items[0]!.submission.images).toHaveLength(4)
    expect(queue.skills.map(({ submission }) => submission.images?.length)).toEqual([3, undefined])
    expect(queue.skills[0]!.author).toMatchObject({ banned: false, approvedCount: 0 })
    for (const { url } of [...queue.items[0]!.submission.images, ...queue.skills[0]!.submission.images!]) {
      expect((await t.storage.routes().request(url.replace('/dev-storage', ''))).status).toBe(200)
    }
    // Both count in the note about what is waiting.
    t.advance(DAY)
    await publish(['daily'])
    const note = await t.storage.readPrivate(`ops/digest/${t.now().toISOString().slice(0, 10)}.json`)
    expect(JSON.parse(new TextDecoder().decode(note!.bytes))).toMatchObject({ pending: 3 })
  })
})

/* ---------------------------------------------------------------- on the site */

describe.each(KINDS)('on the site: a %s', (kind) => {
  it.each([1, 2, 4])('with %i images has them on its card and its page, the files first', async (count) => {
    const { res } = await submitWith(kind, count)
    const id = res.json.id
    await t.request('POST', `/api/admin/${kind}s/${id}/approve`, { token: admin })
    const result = await publish()
    expect(result.files.images).toBe(2 * count)
    const images = await pageImages(kind, id)
    expect(images).toHaveLength(count)
    expect(await cardImages(kind, id)).toEqual(images)
    for (const image of images) {
      expect(image.url).toBe(`/img/${id}/${image.id}.webp`)
      expect(image.thumbUrl).toBe(`/img/${id}/${image.id}-t.webp`)
      expect([await exists(image.url), await exists(image.thumbUrl)]).toEqual([true, true])
    }
    expect(await filesIn('public', `img/${id}`)).toHaveLength(2 * count)
    // The link preview shows the first one.
    const preview = await readFile(join(t.root, 'public', FILE_PATHS.og(id)), 'utf8')
    expect(preview).toContain(`og:image" content="https://underrated.example/img/${id}/${images[0]!.id}.webp"`)
    expect(preview).toContain('summary_large_image')
    // And its creator's page.
    const creator = creatorFileSchema.parse(await json(FILE_PATHS.creator(res.json.author.handle)))
    const cards = [...creator.prompts, ...(creator.skills ?? [])]
    expect(cards.find((card) => card.id === id)?.images).toEqual(images)
    // A run with nothing new writes nothing.
    expect((await publish(['ranking', 'hourly'])).written).toEqual([])
  })

  it('without images is published exactly as before images: no trace of them', async () => {
    const { res } = await submitWith(kind, 0)
    const id = res.json.id
    await t.request('POST', `/api/admin/${kind}s/${id}/approve`, { token: admin })
    expect((await publish()).files.images).toBe(0)
    const page = await json(kind === 'prompt' ? FILE_PATHS.prompt(id) : FILE_PATHS.skill(id))
    expect(await filesIn('public', `img/${id}`)).toEqual([])
    if (kind === 'prompt') {
      expect(Object.keys(page.prompt)).toEqual([
        ...['id', 'slug', 'title', 'type', 'whatItDoes', 'body', 'variables', 'tools', 'tags', 'images'],
        ...['author', 'publishedAt'],
      ])
      expect(page.prompt.images).toEqual([])
    } else {
      expect(Object.keys(page.skill)).toEqual([
        ...['id', 'slug', 'name', 'type', 'whatItDoes', 'command', 'author', 'publishedAt'],
        ...['body', 'install', 'caveats'],
      ])
      const { items } = await json(FILE_PATHS.skills)
      const card = items.find((item: { id: string }) => item.id === id)
      expect(Object.keys(card)).toEqual([
        ...['id', 'slug', 'name', 'type', 'whatItDoes', 'command', 'author', 'publishedAt'],
      ])
    }
    const preview = await readFile(join(t.root, 'public', FILE_PATHS.og(id)), 'utf8')
    expect(preview).not.toContain('og:image')
    expect(preview).toContain('name="twitter:card" content="summary"')
  })

  it('taken down: its images go with it, from the CDN as well', async () => {
    const id = await live(kind, 2)
    invalidated.length = 0
    const path = `/api/admin/${kind}s/${id}/remove`
    expect((await t.request('POST', path, { token: admin, body: { reason: 'Test' } })).status).toBe(200)
    await publish()
    expect(await filesIn('public', `img/${id}`)).toEqual([])
    expect(invalidated).toContain(`/img/${id}/*`)
  })

  it('the weekly rebuild keeps them, and clears away what should not be there', async () => {
    const id = await live(kind, 2)
    const files = await filesIn('public', `img/${id}`)
    const result = await publish(['rebuild', 'hourly', 'daily', 'ranking'])
    expect(result.tasks).toContain('sweep')
    expect(await filesIn('public', `img/${id}`)).toEqual(files)
    expect(await pageImages(kind, id)).toHaveLength(2)
  })

  it('an hourly check puts back what is missing: not copied yet, or swept away by older code', async () => {
    const id = await live(kind, 2)
    const files = await filesIn('public', `img/${id}`)
    // Applied by a publisher that knew nothing of these images, and swept by it.
    await t.db.query(`UPDATE ${kind}_images SET published_at = NULL WHERE ${kind}_id = $1`, [id])
    await t.db.query(`DELETE FROM published_files WHERE key LIKE 'img/' || $1 || '/%'`, [id])
    for (const key of files) await t.storage.deletePublic(key)
    await publish(['rebuild'])
    expect(await pageImages(kind, id)).toEqual([])
    await publish(['hourly'])
    expect(await filesIn('public', `img/${id}`)).toEqual(files)
    expect(await pageImages(kind, id)).toHaveLength(2)
    expect((await cardImages(kind, id))?.length).toBe(2)
  })
})

/* ---------------------------------------------------------------- the admin */

describe('who may change the images of what is published', () => {
  it('the admin, and nobody else: not even whoever made it', async () => {
    const promptId = await t.publish({}, 'its.maker')
    const skillId = await t.publishSkill({}, 'its.maker')
    const maker = await t.creator('its.maker')
    for (const [method, path, body] of [
      ['POST', '/api/admin/uploads', {}],
      ['GET', adminPath('prompt', promptId), undefined],
      ['PUT', adminPath('prompt', promptId), { images: [] }],
      ['GET', adminPath('skill', skillId), undefined],
      ['PUT', adminPath('skill', skillId), { images: [] }],
    ] as const) {
      expect((await t.request(method, path, { body })).status, `${method} ${path} signed out`).toBe(401)
      expect((await t.request(method, path, { token: maker, body })).status, `${method} ${path}`).toBe(403)
      expect((await t.request(method, path, { token: admin, body })).status, `${method} ${path} admin`).toBeLessThan(
        300,
      )
    }
  })

  it('with an admin list, only whoever is on it (as in AWS)', async () => {
    const listed = await createTestApp({ ADMIN_EMAILS: 'owner@example.com' })
    try {
      const id = await listed.publish({}, 'maker').catch(() => null)
      expect(id).toBeNull() // (the test's "boss" isn't on this list: nothing gets approved by them)
      const path = '/api/admin/uploads'
      const boxTicked = await listed.token('someone@example.com', { admin: true })
      expect((await listed.request('POST', path, { token: boxTicked })).status).toBe(403)
      const unverified = await listed.token('owner@example.com', { emailVerified: false })
      expect((await listed.request('POST', path, { token: unverified })).status).toBe(403)
      const owner = await listed.token('Owner@Example.com')
      expect((await listed.request('POST', path, { token: owner })).status).toBe(201)
    } finally {
      await listed.close()
    }
  })

  it('needs no profile, and creators’ upload limits don’t apply', async () => {
    expect((await t.request('GET', '/api/me', { token: admin })).json.profile).toBeNull()
    for (let i = 0; i < 30; i++) await t.upload(admin, { admin: true })
  })
})

describe.each(KINDS)('the admin and a published %s', (kind) => {
  it('adds images, the site follows within a run, and other pages that show its card do', async () => {
    const id = await live(kind, 0)
    expect(await imagesNow(kind, id)).toEqual([])
    const [one, two] = await uploads(admin, 2, { admin: true })
    const res = await setImages(kind, id, [{ uploadId: one, alt: 'The first' }, { uploadId: two }], [])
    expect(res.status).toBe(200)
    const now = itemImagesResponse.parse(res.json).images
    expect(now.map(({ alt }) => alt)).toEqual(['The first', ''])
    // Not on the site yet: private links for the admin, and nothing public names them.
    expect(now.every(({ url }) => url.startsWith('/dev-storage/private/'))).toBe(true)
    expect(await pageImages(kind, id)).toEqual([])
    await publish()
    expect(ids(await pageImages(kind, id))).toEqual(ids(now))
    expect(ids((await cardImages(kind, id))!)).toEqual(ids(now))
    expect((await imagesNow(kind, id)).map(({ url }) => url)).toEqual(now.map((image) => `/img/${id}/${image.id}.webp`))
    const log = await t.db.query<{ action: string; detail: object }>(
      'SELECT action, detail FROM admin_log WHERE target_id = $1 ORDER BY id DESC LIMIT 1',
      [id],
    )
    expect(log.rows[0]).toEqual({ action: 'images', detail: { images: ids(now), added: 2, removed: 0 } })
  })

  it('up to four; a fifth is refused and changes nothing', async () => {
    const id = await live(kind, 3)
    const before = await imagesNow(kind, id)
    const [four, five] = await uploads(admin, 2, { admin: true })
    const tooMany = await setImages(kind, id, [...kept(before), { uploadId: four }, { uploadId: five }])
    expect([tooMany.status, tooMany.json.error.fields]).toEqual([400, { images: 'Up to 4 images' }])
    expect(await imagesNow(kind, id)).toEqual(before)
    const all = await setImages(kind, id, [...kept(before), { uploadId: four }])
    expect([all.status, all.json.images.length]).toEqual([200, 4])
    const again = await setImages(kind, id, [...kept(all.json.images), { uploadId: five }])
    expect(again.status).toBe(400)
  })

  it('reorders them and changes what they say; the first is the cover', async () => {
    const id = await live(kind, 3)
    const [a, b, c] = await imagesNow(kind, id)
    const res = await setImages(kind, id, [
      { imageId: c!.id, alt: 'C' },
      { imageId: a!.id, alt: 'A', role: 'input' },
      { imageId: b!.id, alt: b!.alt },
    ])
    expect(res.status).toBe(200)
    const result = await publish()
    expect(result.files.images).toBe(0) // the same files
    const images = await pageImages(kind, id)
    expect(images.map(({ id, alt, role }) => [id, alt, role])).toEqual([
      [c!.id, 'C', 'result'],
      [a!.id, 'A', 'input'],
      [b!.id, 'Image 2', 'result'],
    ])
    expect((await cardImages(kind, id))![0]!.id).toBe(c!.id)
    expect(await filesIn('public', `img/${id}`)).toHaveLength(6)
  })

  it('replaces one: the new file is out before the old one goes, from the CDN as well', async () => {
    const id = await live(kind, 2)
    const [a, b] = await imagesNow(kind, id)
    const [uploadId] = await uploads(admin, 1, { admin: true, width: 800, height: 1000 })
    invalidated.length = 0
    const res = await setImages(kind, id, [{ uploadId, alt: 'Instead' }, kept([b!])[0]], ids([a!, b!]))
    expect(res.status).toBe(200)
    const [fresh] = res.json.images as PublicImage[]
    expect(fresh!.id).not.toBe(a!.id)
    // The old private files are gone at once; the public one until the pages are written without it.
    expect((await filesIn('private', `uploads/items/${id}`)).filter((key) => key.includes(a!.id))).toEqual([])
    expect(await exists(a!.url)).toBe(true)
    await publish()
    expect(await pageImages(kind, id)).toMatchObject([
      { id: fresh!.id, alt: 'Instead', width: 800, height: 1000 },
      { id: b!.id },
    ])
    expect([await exists(a!.url), await exists(a!.thumbUrl)]).toEqual([false, false])
    expect([await exists(`/img/${id}/${fresh!.id}.webp`), await exists(b!.url)]).toEqual([true, true])
    expect(invalidated).toEqual([`/img/${id}/*`])
  })

  it('removes them, one and all: it looks as it did before it had any', async () => {
    const id = await live(kind, 2)
    const [a, b] = await imagesNow(kind, id)
    expect((await setImages(kind, id, kept([b!]))).status).toBe(200)
    await publish()
    expect(ids(await pageImages(kind, id))).toEqual([b!.id])
    expect(await exists(a!.url)).toBe(false)

    expect((await setImages(kind, id, [])).json).toEqual({ images: [] })
    await publish()
    expect(await filesIn('public', `img/${id}`)).toEqual([])
    expect(await filesIn('private', `uploads/items/${id}`)).toEqual([])
    if (kind === 'prompt') expect(await cardImages(kind, id)).toEqual([])
    else expect(await cardImages(kind, id)).toBeUndefined()
    const preview = await readFile(join(t.root, 'public', FILE_PATHS.og(id)), 'utf8')
    expect(preview).not.toContain('og:image')
  })

  it('two editors at once: the second is told, and loses nothing of the first', async () => {
    const id = await live(kind, 1)
    const before = await imagesNow(kind, id)
    const [mine, theirs] = await uploads(admin, 2, { admin: true })
    expect((await setImages(kind, id, [...kept(before), { uploadId: mine }], ids(before))).status).toBe(200)
    const late = await setImages(kind, id, [{ uploadId: theirs }], ids(before))
    expect([late.status, late.json.error.code]).toEqual([409, 'conflict'])
    expect(await imagesNow(kind, id)).toHaveLength(2)
    // Having another look, the same upload still works.
    const seen = await imagesNow(kind, id)
    expect((await setImages(kind, id, [...kept(seen), { uploadId: theirs }], ids(seen))).status).toBe(200)

    const now = await imagesNow(kind, id)
    const both = await Promise.all([
      setImages(kind, id, kept(now.slice(0, 1)), ids(now)),
      setImages(kind, id, kept(now.slice(1)), ids(now)),
    ])
    expect(both.map(({ status }) => status).sort()).toEqual([200, 409])
  })

  it('checks their files like anyone’s', async () => {
    const id = await live(kind, 1)
    const before = await imagesNow(kind, id)
    const bad = await t.upload(admin, { admin: true, full: new TextEncoder().encode('not a picture '.repeat(20)) })
    const res = await setImages(kind, id, [...kept(before), { uploadId: bad }])
    expect([res.status, res.json.error.fields.images]).toEqual([
      400,
      'One of the images isn’t a picture we can use. Try a JPG, PNG or WebP.',
    ])
    // A creator's upload isn't the admin's to use, nor is another item's image.
    const creators = await t.upload(await somebody())
    expect((await setImages(kind, id, [{ uploadId: creators }])).status).toBe(400)
    const [foreign] = await imagesNow(kind, await live(kind, 1))
    expect((await setImages(kind, id, [{ imageId: foreign!.id }])).status).toBe(400)
    expect(await imagesNow(kind, id)).toEqual(before)
  })

  it('only what is published: not what is waiting, was turned down or taken down, or isn’t there', async () => {
    const { res } = await submitWith(kind, 1)
    const gone = await live(kind, 1)
    await t.request('POST', `/api/admin/${kind}s/${gone}/remove`, { token: admin, body: { reason: 'Test' } })
    // (And each kind by its own route.)
    const other = await live(kind === 'prompt' ? 'skill' : 'prompt', 1)
    for (const id of [res.json.id, gone, other, 'ZZZZZZZZZZ', 'not-an-id']) {
      expect((await t.request('GET', adminPath(kind, id), { token: admin })).status, id).toBe(404)
      expect((await setImages(kind, id, [])).status, id).toBe(404)
    }
    expect(await imagesNow(kind === 'prompt' ? 'skill' : 'prompt', other)).toHaveLength(1)
  })

  it('the admin’s list shows what it has', async () => {
    const id = await live(kind, 2)
    const found = await t.request('GET', `/api/admin/choice?q=${id}`, { token: admin })
    const [item] = curationResponse.parse(found.json).items
    expect([item!.kind, ids(item!.images)]).toEqual([kind, ids(await pageImages(kind, id))])
  })
})

/* ---------------------------------------------------------------- what the import posted, and the order of things */

describe('what the import posted', () => {
  const source = { sourceUrl: 'https://github.com/ann/things/blob/main/x.md', license: 'MIT' }
  const shared = {
    type: 'coding' as const,
    whatItDoes: 'Does one thing well.',
    publishedAt: '2026-11-10T00:00:00.000Z',
  }
  const items = () =>
    importRequest.parse({
      items: [
        {
          ...shared,
          kind: 'prompt',
          key: 'p',
          title: 'Imported',
          body: 'An imported prompt, word for word.',
          credit: { authors: [{ name: 'ann' }], ...source },
        },
        {
          ...shared,
          kind: 'skill',
          key: 's',
          name: 'imported',
          body: 'An imported skill, word for word.',
          install: [{ label: 'CLI', command: 'x' }],
          credit: { authors: [{ name: 'ann' }], ...source },
        },
      ],
    }).items

  it('gets images from the admin like anything else, and another import leaves them alone', async () => {
    const { results } = await importItems(t.deps, items())
    await publish()
    const skills = await readFile(join(t.root, 'public', FILE_PATHS.skill(results[1]!.id!)), 'utf8')
    expect(skills).not.toContain('"images"')
    for (const { kind, id } of results) {
      const [uploadId] = await uploads(admin, 1, { admin: true })
      expect((await setImages(kind, id!, [{ uploadId, alt: 'Example' }], [])).status).toBe(200)
    }
    await publish()
    for (const { kind, id } of results) expect(await pageImages(kind, id!)).toMatchObject([{ alt: 'Example' }])

    const again = await importItems(t.deps, items())
    expect(again.results.map(({ outcome }) => outcome)).toEqual(['unchanged', 'unchanged'])
    const changed = items().map((item) => ({ ...item, whatItDoes: 'Does one thing even better.' }))
    const update = await importItems(t.deps, changed)
    expect(update.results.map(({ outcome }) => outcome)).toEqual(['updated', 'updated'])
    await publish()
    for (const { kind, id } of results) expect(await pageImages(kind, id!)).toMatchObject([{ alt: 'Example' }])
    // On the Admin choice list as well.
    const feed = feedFileSchema.parse(await json(FILE_PATHS.feed('popular', 'choice', 1)))
    expect(feed.items.find(({ id }) => id === results[0]!.id)?.images).toHaveLength(1)
  })
})

describe('in the right order', () => {
  it('a change that commits in the middle of a run isn’t shown before its files are there', async () => {
    const id = await live('skill', 1)
    const [uploadId] = await uploads(admin, 1, { admin: true })
    const before = await imagesNow('skill', id)
    // Right after the run has read what there is to do, with the first file it writes: the counters.
    await t.visitor()
    let waiting = true
    const slow = new Proxy(storage, {
      get(target, prop) {
        if (prop === 'putPublic' && waiting) {
          waiting = false
          return async (...args: Parameters<Storage['putPublic']>) => {
            expect((await setImages('skill', id, [{ uploadId }, ...kept(before)])).status).toBe(200)
            return target.putPublic(...args)
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    t.advance(MINUTE)
    await runPublisher({ ...t.deps, storage: slow }, { force: ['rebuild', 'ranking'] })
    expect(waiting).toBe(false)
    expect(ids(await pageImages('skill', id))).toEqual(ids(before))
    for (const { url } of (await cardImages('skill', id))!) expect(await exists(url)).toBe(true)
    await publish()
    expect(await pageImages('skill', id)).toHaveLength(2)
  })

  it('a run that fails before the pages are written keeps the images they show; the next one finishes', async () => {
    const id = await live('prompt', 2)
    const [a] = await imagesNow('prompt', id)
    expect((await setImages('prompt', id, [])).status).toBe(200)
    const broken = new Proxy(storage, {
      get(target, prop) {
        if (prop === 'putPublic') {
          return async (key: string, ...rest: [string, { contentType: string; cacheControl: string }]) => {
            if (key === FILE_PATHS.prompt(id)) throw new Error('Simulated failure')
            return target.putPublic(key, ...rest)
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    t.advance(MINUTE)
    await expect(runPublisher({ ...t.deps, storage: broken })).rejects.toThrow(/Simulated/)
    expect(await exists(a!.url)).toBe(true)
    await publish()
    expect(await filesIn('public', `img/${id}`)).toEqual([])
    expect(await pageImages('prompt', id)).toEqual([])
  })

  it('an image whose file is missing doesn’t stop the publisher: it is published without it', async () => {
    const { res } = await submitWith('skill', 2)
    const [first] = await filesIn('private', `uploads/items/${res.json.id}`)
    await t.storage.deletePrivate(first!)
    await t.request('POST', `/api/admin/skills/${res.json.id}/approve`, { token: admin })
    await publish()
    expect(await pageImages('skill', res.json.id)).toHaveLength(1)
  })
})
