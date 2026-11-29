/**
 * Creators' pictures: who may send one, what is accepted, whose files are touched, how often, how it gets onto the
 * site and off it again.
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { S3Client } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  type CreatorFile,
  creatorFileSchema,
  type FeedFile,
  FILE_PATHS,
  feedFileSchema,
  type PromptFile,
  promptFileSchema,
} from '../src/contract/files'
import { AVATAR_LIMITS } from '../src/contract/limits'
import { avatarSlotResponse, avatarsResponse, meResponse, profileSchema } from '../src/contract/schemas'
import { avatarFolder } from '../src/core/avatar'
import { RATE_LIMITS } from '../src/core/limits'
import { DAY, HOUR, MINUTE } from '../src/core/time'
import { type PublisherTask, runPublisher } from '../src/publisher/run'
import { S3Storage } from '../src/storage/s3'
import type { PutOptions, Storage } from '../src/storage/types'
import { createTestApp, promptInput, type TestApp } from './helpers/app'
import { jpegBytes, webpBytes } from './helpers/images'

const SIDE = AVATAR_LIMITS.side
const webp = (size = 2000) => webpBytes('VP8', SIDE, SIDE, { size })
const jpeg = (size = 2000) => jpegBytes(SIDE, SIDE, { size })
type ContentType = 'image/webp' | 'image/jpeg'

let t: TestApp
const invalidated: string[] = []
/** The cache rule each copied file went out with. */
const cacheRules = new Map<string, string>()

/** The test storage, recording what the CDN is asked to forget, and how long it may keep what it gets. */
const recording = (base: Storage): Storage =>
  new Proxy(base, {
    get(target, prop) {
      if (prop === 'requestInvalidation') return async (paths: string[]) => void invalidated.push(...paths)
      if (prop === 'copyToPublic') {
        return (from: string, to: string, options: PutOptions) => {
          cacheRules.set(to, options.cacheControl)
          return target.copyToPublic(from, to, options)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

const publish = (force?: PublisherTask[]) => runPublisher({ ...t.deps, storage: recording(t.storage) }, { force })

const askForForm = (token: string | undefined, contentType?: string) =>
  t.request('POST', '/api/me/avatar', { token, body: contentType ? { contentType } : {} })
const putToUse = (token: string | undefined, contentType?: string) =>
  t.request('PUT', '/api/me/avatar', { token, body: contentType ? { contentType } : {} })
const takeAway = (token: string | undefined) => t.request('DELETE', '/api/me/avatar', { token })

const userId = async (handle: string) =>
  (await t.db.query<{ id: string }>('SELECT id FROM users WHERE handle = $1', [handle])).rows[0]!.id
const avatarOf = async (handle: string) =>
  (
    await t.db.query<{ avatar: string | null; avatar_live: string | null }>(
      'SELECT avatar, avatar_live FROM users WHERE handle = $1',
      [handle],
    )
  ).rows[0]!

/** Takes a form and puts the file where it says, as the browser would. */
async function send(token: string, bytes: Uint8Array, contentType: ContentType = 'image/webp'): Promise<string> {
  const slot = await askForForm(token, contentType)
  if (slot.status !== 201) throw new Error(`no form: ${slot.status} ${JSON.stringify(slot.json)}`)
  const key = slot.json.upload.fields.key as string
  await t.storage.putPrivate(key, bytes, contentType)
  return key
}

/** The whole thing: a creator with this picture. */
async function setAvatar(token: string, bytes: Uint8Array = webp(), contentType: ContentType = 'image/webp') {
  await send(token, bytes, contentType)
  const res = await putToUse(token, contentType)
  if (res.status !== 200) throw new Error(`not set: ${res.status} ${JSON.stringify(res.json)}`)
  return profileSchema.parse(res.json)
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join('/'))
    .sort()
}
const privateFiles = async (handle: string) =>
  filesUnder(join(t.root, 'private', 'uploads', await userId(handle), 'avatar'))
const publicFiles = async (handle: string) =>
  filesUnder(join(t.root, 'public', 'img', 'avatars', avatarFolder(await userId(handle))))
const publicBytes = async (url: string) => new Uint8Array(await readFile(join(t.root, 'public', url)))
const exists = (key: string) =>
  stat(join(t.root, 'public', key)).then(
    () => true,
    () => false,
  )

const read = async <T>(key: string, schema: { parse(value: unknown): T }) =>
  schema.parse(JSON.parse(await readFile(join(t.root, 'public', key), 'utf8')))
const creatorFile = (handle: string): Promise<CreatorFile> => read(FILE_PATHS.creator(handle), creatorFileSchema)

/** Every place on the site that shows this creator's picture: its address there (or undefined). */
async function shownEverywhere(handle: string): Promise<Array<string | null | undefined>> {
  const file = await creatorFile(handle)
  const feed: FeedFile = await read(FILE_PATHS.feed('new', 'all', 1), feedFileSchema)
  const pages: PromptFile[] = await Promise.all(
    file.prompts.map((p) => read<PromptFile>(FILE_PATHS.prompt(p.id), promptFileSchema)),
  )
  return [
    file.profile.avatarUrl ?? undefined,
    ...file.prompts.map((p) => p.author.avatarUrl),
    ...feed.items.filter((c) => c.author.handle === handle).map((c) => c.author.avatarUrl),
    ...pages.map((p) => p.prompt.author.avatarUrl),
  ]
}

beforeAll(async () => {
  t = await createTestApp()
})
afterAll(async () => {
  await t.close()
})
// Each test starts in a new hour, with fresh limits.
beforeEach(() => {
  t.advance(HOUR)
  invalidated.length = 0
})

describe('who may have a picture', () => {
  it('only someone signed in', async () => {
    for (const call of [askForForm, putToUse, takeAway]) {
      expect((await call(undefined)).status).toBe(401)
      expect((await call('abc.def.ghi')).status).toBe(401)
    }
  })

  it('only with a profile', async () => {
    const token = await t.token('noprofile@example.com')
    for (const call of [askForForm, putToUse, takeAway]) {
      const res = await call(token)
      expect(res.status).toBe(403)
      expect(res.json.error.code).toBe('profile_required')
    }
  })

  it('not while banned (but a banned creator may take theirs down)', async () => {
    const token = await t.creator('banned.one')
    await setAvatar(token)
    const admin = await t.admin()
    await t.request('POST', '/api/admin/users/banned.one/ban', { token: admin, body: { reason: 'spam' } })
    for (const call of [askForForm, putToUse]) expect((await call(token)).json.error.code).toBe('banned')
    expect((await takeAway(token)).status).toBe(200)
    expect(await avatarOf('banned.one')).toEqual({ avatar: null, avatar_live: null })
  })
})

describe('the upload form', () => {
  it('fixes where the file goes (the own folder), its type and its biggest size, for 15 minutes', async () => {
    const token = await t.creator('form.ana')
    const slot = avatarSlotResponse.parse((await askForForm(token)).json)
    expect(slot.contentType).toBe('image/webp')
    expect(slot.upload.fields.key).toBe(`uploads/${await userId('form.ana')}/avatar/incoming.webp`)
    expect(slot.upload.fields['Content-Type']).toBe('image/webp')
    expect(slot.upload.maxBytes).toBe(60_000)
    expect(slot.upload.maxSide).toBe(256)
    expect(Date.parse(slot.expiresAt) - t.now().getTime()).toBe(15 * MINUTE)
    const jpegSlot = avatarSlotResponse.parse((await askForForm(token, 'image/jpeg')).json)
    expect(jpegSlot.upload.fields.key).toBe(`uploads/${await userId('form.ana')}/avatar/incoming.jpg`)
  })

  it('is only for WebP and JPEG', async () => {
    const token = await t.creator('form.ben')
    for (const type of [
      'image/png',
      'image/gif',
      'image/svg+xml',
      'text/html',
      'image/webp; charset=x',
      'IMAGE/WEBP',
    ]) {
      for (const call of [askForForm, putToUse]) {
        const res = await call(token, type)
        expect(res.status, type).toBe(400)
        expect(res.json.error.fields.contentType, type).toBeTruthy()
      }
    }
  })

  it('refuses another name, another type, too much or nothing, and a changed policy', async () => {
    const token = await t.creator('form.cy')
    const victim = await userId('form.ana')
    const { upload } = avatarSlotResponse.parse((await askForForm(token)).json)
    const post = async (change: Record<string, string>, file: Uint8Array = webp()) => {
      const form = new FormData()
      for (const [key, value] of Object.entries({ ...upload.fields, ...change })) form.append(key, value)
      form.append('file', new Blob([new Uint8Array(file)]))
      return (await t.storage.routes().request('/upload', { method: 'POST', body: form })).status
    }
    const policy = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(upload.fields.policy!, 'base64url').toString()),
        key: `uploads/${victim}/avatar/incoming.webp`,
      }),
    ).toString('base64url')
    expect(await post({ key: `uploads/${victim}/avatar/incoming.webp` })).toBe(403)
    expect(await post({ key: `uploads/${victim}/avatar/incoming.webp`, policy })).toBe(403)
    expect(await post({ 'Content-Type': 'text/html' })).toBe(403)
    expect(await post({}, webp(AVATAR_LIMITS.maxBytes + 1))).toBe(400)
    expect(await post({}, new Uint8Array(0))).toBe(400)
    expect(await privateFiles('form.ana')).toEqual([])
    expect(await post({}, webp(AVATAR_LIMITS.maxBytes))).toBe(204)
    expect(await privateFiles('form.cy')).toEqual(['incoming.webp'])
  })

  it('in AWS, is a policy S3 enforces: that name, that type, at most 60,000 bytes, 15 minutes', async () => {
    const storage = new S3Storage({
      publicBucket: 'public-bucket',
      privateBucket: 'private-bucket',
      region: 'us-east-1',
      client: new S3Client({
        region: 'us-east-1',
        credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'example' },
      }),
    })
    const key = 'uploads/6f1c/avatar/incoming.webp'
    const { url, fields } = await storage.presignUpload(key, {
      contentType: 'image/webp',
      maxBytes: AVATAR_LIMITS.maxBytes,
      expiresSeconds: 900,
    })
    expect(url).toContain('private-bucket')
    const policy = JSON.parse(Buffer.from(fields.Policy!, 'base64').toString()) as {
      expiration: string
      conditions: unknown[]
    }
    expect(policy.conditions).toContainEqual(['content-length-range', 1, 60_000])
    expect(policy.conditions).toContainEqual(['eq', '$Content-Type', 'image/webp'])
    expect(policy.conditions).toContainEqual({ key })
    expect(policy.conditions).toContainEqual({ bucket: 'private-bucket' })
    const minutes = (Date.parse(policy.expiration) - Date.now()) / MINUTE
    expect(minutes).toBeGreaterThan(14)
    expect(minutes).toBeLessThanOrEqual(15)
  })

  it('is handed out six times an hour and fifteen times a day', async () => {
    const { hour, day } = RATE_LIMITS.avatarsPerUser
    const token = await t.creator('form.dee')
    t.setNow(new Date('2026-12-05T01:00:00Z'))
    const statuses = async (count: number) => {
      const all: number[] = []
      for (let i = 0; i < count; i++) all.push((await askForForm(token)).status)
      return all
    }
    expect(await statuses(hour + 1)).toEqual([...Array(hour).fill(201), 429])
    // The limit is each creator's own.
    expect((await askForForm(await t.creator('form.eve'))).status).toBe(201)
    t.advance(HOUR)
    expect(await statuses(hour + 1)).toEqual([...Array(hour).fill(201), 429])
    // Only those handed out count: twelve so far, so three more today.
    t.advance(HOUR)
    const left = day - 2 * hour
    expect(await statuses(left + 1)).toEqual([...Array(left).fill(201), 429])
    t.advance(DAY)
    expect((await askForForm(token)).status).toBe(201)
  })
})

describe('putting a picture to use', () => {
  it('keeps the checked file under a new name, shows it to its creator at once, and clears the upload', async () => {
    const token = await t.creator('use.ana')
    const bytes = webp(3000)
    const profile = await setAvatar(token, bytes)
    // Not on the site yet: shown through a signed private link, which works.
    expect(profile.avatarUrl).toMatch(
      /^\/dev-storage\/private\/uploads\/.+\/avatar\/[0-9A-Za-z]{10}\.webp\?exp=\d+&sig=/,
    )
    const shown = await t.storage.routes().request(profile.avatarUrl!.replace('/dev-storage', ''))
    expect(shown.status).toBe(200)
    expect(new Uint8Array(await shown.arrayBuffer())).toEqual(bytes)

    const { avatar, avatar_live } = await avatarOf('use.ana')
    expect(avatar).toMatch(/^[0-9A-Za-z]{10}\.webp$/)
    expect(avatar_live).toBeNull()
    expect(await privateFiles('use.ana')).toEqual([avatar])
    const me = meResponse.parse((await t.request('GET', '/api/me', { token })).json)
    expect(me.profile!.avatarUrl).toContain(avatar!)
    // A profile edit keeps it.
    const edited = await t.request('PATCH', '/api/me', {
      token,
      body: { handle: 'use.ana', displayName: 'Ana', bio: 'x' },
    })
    expect(profileSchema.parse(edited.json).avatarUrl).toContain(avatar!)
  })

  it('takes JPEG from browsers that cannot make WebP', async () => {
    const token = await t.creator('use.safari')
    await setAvatar(token, jpeg(), 'image/jpeg')
    expect((await avatarOf('use.safari')).avatar).toMatch(/\.jpg$/)
  })

  it('needs an upload, and uses it once', async () => {
    const token = await t.creator('use.ben')
    const none = await putToUse(token)
    expect(none.status).toBe(400)
    expect(none.json.error.fields.avatar).toMatch(/didn’t arrive/)
    await setAvatar(token)
    const before = await avatarOf('use.ben')
    expect((await putToUse(token)).status).toBe(400)
    expect(await avatarOf('use.ben')).toEqual(before)
  })

  it('refuses anything but a whole, still, 256 × 256 picture of the announced type, within the size limit', async () => {
    const token = await t.creator('use.cy')
    await setAvatar(token)
    const before = await avatarOf('use.cy')
    const cut = webp(2000).subarray(0, 1500)
    const padded = new Uint8Array([...webp(2000), ...new TextEncoder().encode('<script>alert(1)</script>')])
    const endless = jpeg(2000)
    endless.set([0, 0], endless.length - 2)
    const bad: Array<[what: string, bytes: Uint8Array, type?: ContentType]> = [
      ['text', new TextEncoder().encode('<!doctype html><title>not a picture at all</title><p>just text')],
      ['a PNG', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)])],
      ['an SVG', new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"></svg>')],
      ['a JPEG announced as WebP', jpeg()],
      ['a WebP announced as JPEG', webp(), 'image/jpeg'],
      ['an animation', webpBytes('VP8X', SIDE, SIDE, { animated: true, size: 2000 })],
      ['a file cut short', cut],
      ['something behind the picture', padded],
      ['a JPEG without an end', endless, 'image/jpeg'],
      ['a thin one', webpBytes('VP8', SIDE, SIDE - 1, { size: 2000 })],
      ['a bigger one', webpBytes('VP8', 512, 512, { size: 2000 })],
      ['a smaller one', webpBytes('VP8L', 128, 128, { size: 2000 })],
      ['too many bytes', webp(AVATAR_LIMITS.maxBytes + 1)],
      ['far too many bytes', webp(400_000)],
      ['almost nothing', new Uint8Array([1])],
    ]
    for (const [what, bytes, type] of bad) {
      t.advance(HOUR) // not a test of the rate limit
      if (t.now().getUTCHours() % 12 === 0) t.advance(DAY)
      const key = await send(token, bytes, type)
      const res = await putToUse(token, type)
      expect(res.status, what).toBe(400)
      expect(res.json.error.fields.avatar, what).toBeTruthy()
      // The bad file is gone, and the picture from before still there.
      expect(await t.storage.headPrivate(key), what).toBeNull()
      expect(await avatarOf('use.cy'), what).toEqual(before)
      expect(await privateFiles('use.cy'), what).toEqual([before.avatar])
    }
    t.advance(DAY)
    for (const bytes of [webp(AVATAR_LIMITS.maxBytes), webpBytes('VP8L', SIDE, SIDE), webpBytes('VP8X', SIDE, SIDE)]) {
      await setAvatar(token, bytes)
    }
  })

  it("never uses, shows or touches another creator's file", async () => {
    const owner = await t.creator('own.ana')
    const other = await t.creator('own.ben')
    const key = await send(owner, webp(2222))
    // Ben has sent nothing: Ana's upload isn't his to use, whatever he asks for.
    for (const body of [{}, { contentType: 'image/webp', key }, { uploadId: key, userId: await userId('own.ana') }]) {
      const res = await t.request('PUT', '/api/me/avatar', { token: other, body })
      expect(res.status).toBe(400)
    }
    expect(await avatarOf('own.ben')).toEqual({ avatar: null, avatar_live: null })
    expect((await t.storage.headPrivate(key))?.size).toBe(2222)
    expect((await takeAway(other)).status).toBe(200)
    expect((await t.storage.headPrivate(key))?.size).toBe(2222)

    // Each has their own place, and their own folder on the site.
    const bensKey = await send(other, webp(3333))
    expect(bensKey).not.toBe(key)
    expect(bensKey).toContain(await userId('own.ben'))
    expect(avatarFolder(await userId('own.ana'))).not.toBe(avatarFolder(await userId('own.ben')))
    expect((await putToUse(owner)).status).toBe(200)
    expect((await t.storage.headPrivate(bensKey))?.size).toBe(3333)
    expect((await putToUse(other)).status).toBe(200)
    const [ana] = await privateFiles('own.ana')
    const [ben] = await privateFiles('own.ben')
    expect((await t.storage.headPrivate(`uploads/${await userId('own.ana')}/avatar/${ana}`))?.size).toBe(2222)
    expect((await t.storage.headPrivate(`uploads/${await userId('own.ben')}/avatar/${ben}`))?.size).toBe(3333)
  })

  it('a form that is still valid cannot swap the picture afterwards', async () => {
    const token = await t.creator('use.dee')
    const key = await send(token, webp(2000))
    expect((await putToUse(token)).status).toBe(200)
    const { avatar } = await avatarOf('use.dee')
    await t.storage.putPrivate(key, new TextEncoder().encode('something else entirely'), 'image/webp')
    expect((await t.storage.headPrivate(`uploads/${await userId('use.dee')}/avatar/${avatar}`))?.size).toBe(2000)
    // And what was sent there since is checked like any other.
    expect((await putToUse(token)).status).toBe(400)
    expect((await avatarOf('use.dee')).avatar).toBe(avatar)
  })

  it('leaves one file per creator: the one before is deleted', async () => {
    const token = await t.creator('use.eve')
    const names = new Set<string>()
    for (let i = 0; i < 3; i++) {
      await setAvatar(token, webp(1000 + i))
      const { avatar } = await avatarOf('use.eve')
      names.add(avatar!)
      expect(await privateFiles('use.eve')).toEqual([avatar])
    }
    expect(names.size).toBe(3)
    const gone = await takeAway(token)
    expect(profileSchema.parse(gone.json).avatarUrl).toBeNull()
    expect(await privateFiles('use.eve')).toEqual([])
    expect((await takeAway(token)).status).toBe(200) // nothing left to take away
  })

  it('two at once leave one picture, and no file behind', async () => {
    const token = await t.creator('use.fay')
    await setAvatar(token)
    await send(token, webp(), 'image/webp')
    await send(token, jpeg(), 'image/jpeg')
    const results = await Promise.all([putToUse(token, 'image/webp'), putToUse(token, 'image/jpeg')])
    expect(results.map((r) => r.status)).toEqual([200, 200])
    expect(await privateFiles('use.fay')).toEqual([(await avatarOf('use.fay')).avatar])
  })

  it('works six times an hour', async () => {
    const token = await t.creator('use.gus')
    const statuses: number[] = []
    for (let i = 0; i < RATE_LIMITS.avatarsPerUser.hour + 1; i++) {
      // (Straight to where the form would send it: the form has a limit of its own.)
      await t.storage.putPrivate(`uploads/${await userId('use.gus')}/avatar/incoming.webp`, webp(), 'image/webp')
      statuses.push((await putToUse(token)).status)
    }
    expect(statuses).toEqual([...Array(RATE_LIMITS.avatarsPerUser.hour).fill(200), 429])
  })
})

describe('on the site', () => {
  it('appears with the next publisher run: on the page, on every card, the file first', async () => {
    const promptId = await t.publish({}, 'site.ana')
    await publish()
    expect(await shownEverywhere('site.ana')).toEqual([undefined, undefined, undefined, undefined])

    const token = await t.creator('site.ana')
    const bytes = webp(4321)
    await setAvatar(token, bytes)
    expect(await publicFiles('site.ana')).toEqual([])
    const result = await publish()
    expect(result.files.images).toBe(1)

    const { avatar, avatar_live } = await avatarOf('site.ana')
    expect(avatar_live).toBe(avatar)
    const url = `/${FILE_PATHS.avatar(avatarFolder(await userId('site.ana')), avatar!)}`
    expect(await shownEverywhere('site.ana')).toEqual([url, url, url, url])
    expect(await publicBytes(url)).toEqual(bytes)
    // Its creator sees the public one now.
    expect(meResponse.parse((await t.request('GET', '/api/me', { token })).json).profile!.avatarUrl).toBe(url)
    // Nothing private gives itself away: the folder is a hash.
    const page = await readFile(join(t.root, 'public', FILE_PATHS.prompt(promptId)), 'utf8')
    for (const secret of [await userId('site.ana'), 'site.ana@example.com']) expect(page).not.toContain(secret)

    // A quiet run changes nothing.
    t.advance(MINUTE)
    expect((await publish()).written).toEqual([])
  })

  it('gives way to a new one, and the old file is deleted; the CDN needs no telling (that can cost money)', async () => {
    const token = await t.creator('site.ana')
    const [old] = await publicFiles('site.ana')
    await setAvatar(token, jpeg(), 'image/jpeg')
    await publish()
    const { avatar } = await avatarOf('site.ana')
    const folder = FILE_PATHS.avatarFolder(avatarFolder(await userId('site.ana')))
    expect(await publicFiles('site.ana')).toEqual([avatar])
    expect(new Set(await shownEverywhere('site.ana'))).toEqual(new Set([`/${folder}${avatar}`]))
    expect(avatar).not.toBe(old)
    expect(invalidated).toEqual([])
    // It keeps a picture for an hour, so one that is gone here is soon gone there.
    expect(cacheRules.get(`${folder}${avatar}`)).toBe('public, max-age=86400, s-maxage=3600')
  })

  it('a changed handle keeps it', async () => {
    const token = await t.creator('site.ana')
    const before = await publicFiles('site.ana')
    const renamed = await t.request('PATCH', '/api/me', { token, body: { handle: 'site.anna', displayName: 'Anna' } })
    expect(renamed.status).toBe(200)
    await publish()
    expect(await publicFiles('site.anna')).toEqual(before)
    expect(new Set(await shownEverywhere('site.anna')).size).toBe(1)
    expect(
      await t.request('PATCH', '/api/me', { token, body: { handle: 'site.anna', displayName: 'Anna' } }),
    ).toMatchObject({
      status: 200,
    })
  })

  it('a weekly rebuild keeps it, and clears away what should not be there', async () => {
    const before = await publicFiles('site.anna')
    const stray = FILE_PATHS.avatar(avatarFolder(await userId('site.anna')), 'Stray00000.webp')
    await t.storage.putPublic(stray, 'x', { contentType: 'image/webp', cacheControl: '' })
    await t.db.query('INSERT INTO published_files (key, hash) VALUES ($1, $2)', [stray, 'x'])
    const result = await publish(['rebuild'])
    expect(result.tasks).toContain('sweep')
    expect(await publicFiles('site.anna')).toEqual(before)
    expect(invalidated).toContain(`/${stray}`)
  })

  it('goes when its creator takes it away', async () => {
    expect(await publicFiles('site.anna')).toHaveLength(1)
    const token = await t.creator('site.ana') // (the same account, under its first handle)
    expect((await takeAway(token)).status).toBe(200)
    await publish()
    expect(await publicFiles('site.anna')).toEqual([])
    expect(new Set(await shownEverywhere('site.anna'))).toEqual(new Set([undefined]))
    expect(invalidated).toEqual([])
    expect(await avatarOf('site.anna')).toEqual({ avatar: null, avatar_live: null })
  })

  it('stays private until something of theirs is on the site, and leaves with the last of it', async () => {
    const token = await t.creator('site.new')
    await setAvatar(token)
    await publish()
    expect(await publicFiles('site.new')).toEqual([])
    expect(await exists(FILE_PATHS.creator('site.new'))).toBe(false)

    // Waiting for review changes nothing; approval brings the picture along, before any list shows the prompt.
    const { json } = await t.request('POST', '/api/prompts', { token, body: promptInput() })
    await publish()
    expect(await publicFiles('site.new')).toEqual([])
    await t.request('POST', `/api/admin/prompts/${json.id}/approve`, { token: await t.admin() })
    await publish()
    const [file] = await publicFiles('site.new')
    expect(file).toBe((await avatarOf('site.new')).avatar)
    expect(new Set(await shownEverywhere('site.new')).size).toBe(1)

    // Their only prompt is removed: no page, no picture. (They keep it, for next time.)
    await t.request('DELETE', `/api/prompts/${json.id}`, { token })
    await publish()
    expect(await publicFiles('site.new')).toEqual([])
    expect(await exists(FILE_PATHS.creator('site.new'))).toBe(false)
    expect(await avatarOf('site.new')).toEqual({ avatar: file, avatar_live: null })
    await t.publish({}, 'site.new')
    await publish()
    expect(await publicFiles('site.new')).toEqual([file])
    expect((await creatorFile('site.new')).profile.avatarUrl).toContain(file!)
  })

  it('a picture whose file is missing does not stop the publisher: the pass shows the mark', async () => {
    const token = await t.creator('site.lost')
    await t.publish({}, 'site.lost')
    await setAvatar(token)
    const { avatar } = await avatarOf('site.lost')
    await t.storage.deletePrivate(`uploads/${await userId('site.lost')}/avatar/${avatar}`)
    const result = await publish()
    expect(result.ran).toBe(true)
    expect((await creatorFile('site.lost')).profile.avatarUrl).toBeNull()
    expect((await t.db.query('SELECT 1 FROM outbox')).rowCount).toBe(0)
  })

  it('a run that fails after the picture is out is completed by the next one', async () => {
    const token = await t.creator('site.fail')
    await t.publish({}, 'site.fail')
    await setAvatar(token, webp(1111))
    await publish()
    await setAvatar(token, webp(1112))
    const failing = new Proxy(recording(t.storage), {
      get(target, prop) {
        if (prop === 'putPublic') return () => Promise.reject(new Error('Simulated S3 failure'))
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    await expect(runPublisher({ ...t.deps, storage: failing })).rejects.toThrow(/Simulated/)
    await publish()
    const { avatar } = await avatarOf('site.fail')
    expect(await publicFiles('site.fail')).toEqual([avatar])
    expect(new Set(await shownEverywhere('site.fail')).size).toBe(1)
  })
})

describe('the admin', () => {
  it('sees them, newest first, and can take one down; nobody else can', async () => {
    const admin = await t.admin()
    const maker = await t.creator('mod.ana')
    await t.publish({}, 'mod.ana')
    await setAvatar(await t.creator('mod.ben'))
    t.advance(MINUTE)
    await setAvatar(maker)
    await publish()
    const [file] = await publicFiles('mod.ana')
    const path = '/api/admin/users/mod.ana/remove-avatar'

    for (const [method, route] of [
      ['GET', '/api/admin/avatars'],
      ['POST', path],
    ] as const) {
      expect((await t.request(method, route)).status).toBe(401)
      expect((await t.request(method, route, { token: maker })).status).toBe(403)
    }
    expect(await publicFiles('mod.ana')).toEqual([file])

    const list = avatarsResponse.parse((await t.request('GET', '/api/admin/avatars', { token: admin })).json)
    expect(list.items.slice(0, 2).map((i) => i.handle)).toEqual(['mod.ana', 'mod.ben'])
    expect(list.items[0]!.avatarUrl).toContain(`/img/avatars/`)
    expect(list.items[1]!.avatarUrl).toContain('/dev-storage/private/') // nothing of Ben's is on the site

    const removed = await t.request('POST', path, { token: admin })
    expect(removed.status).toBe(200)
    // For its creator at once; for everyone with the next run.
    expect(meResponse.parse((await t.request('GET', '/api/me', { token: maker })).json).profile!.avatarUrl).toBeNull()
    expect(await privateFiles('mod.ana')).toEqual([])
    await publish()
    expect(await publicFiles('mod.ana')).toEqual([])
    expect(new Set(await shownEverywhere('mod.ana'))).toEqual(new Set([undefined]))
    // Taken down, it is to be gone from the CDN at once: the whole folder, whichever picture the admin saw.
    const folder = `/${FILE_PATHS.avatarFolder(avatarFolder(await userId('mod.ana')))}*`
    expect(invalidated).toEqual([folder])

    const { rows } = await t.db.query<{ action: string; target_id: string; detail: object }>(
      `SELECT action, target_id, detail FROM admin_log WHERE action = 'remove-avatar'`,
    )
    expect(rows).toEqual([{ action: 'remove-avatar', target_id: 'mod.ana', detail: { avatar: file } }])

    // Nothing left to remove, nobody by that name; and the creator may choose another.
    expect((await t.request('POST', path, { token: admin })).status).toBe(409)
    expect((await t.request('POST', '/api/admin/users/nobody.here/remove-avatar', { token: admin })).status).toBe(404)
    await setAvatar(maker)
    await publish()
    expect(await publicFiles('mod.ana')).toHaveLength(1)

    // Replaced by its creator and taken down before either got to the publisher: still told to the CDN.
    invalidated.length = 0
    await setAvatar(maker)
    expect((await t.request('POST', path, { token: admin })).status).toBe(200)
    await publish()
    expect(await publicFiles('mod.ana')).toEqual([])
    expect(invalidated).toEqual([folder])
  })
})
