/** `npm run images`: what goes where, what becomes of a file, and what the server does with it. */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  fromFolder,
  fromManifest,
  idOf,
  planAdd,
  planAlt,
  planOrder,
  planRemove,
  planReplace,
  planSet,
} from '../scripts/images/plan'
import { hashOfImage, prepare } from '../scripts/images/prepare'
import { FILE_PATHS, promptFileSchema, skillFileSchema } from '../src/contract/files'
import { IMAGE_LIMITS } from '../src/contract/limits'
import { cleanImage } from '../src/core/clean'
import { readImageInfo } from '../src/core/image'
import { MINUTE } from '../src/core/time'
import { runPublisher } from '../src/publisher/run'
import {
  type ImagesCommand,
  type ImagesListed,
  type ImagesRefused,
  type ImagesShown,
  isImagesEvent,
  runImagesCommand,
} from '../src/services/image-commands'
import { createTestApp, promptInput, type TestApp } from './helpers/app'

let dir: string
let t: TestApp

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'up-images-'))
  t = await createTestApp()
})
afterAll(async () => {
  await t.close()
  await rm(dir, { recursive: true, force: true })
})

/** A picture that isn't flat, so that its size says something. */
function picture(width: number, height: number, seed = 1) {
  const raw = Buffer.alloc(width * height * 3)
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 7 * seed + (i >> 5) * 13 + (i >> 11) * seed) & 0xff
  return sharp(raw, { raw: { width, height, channels: 3 } })
}
async function file(name: string, bytes: Buffer | string): Promise<string> {
  const path = join(dir, name)
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, bytes)
  return path
}

/* ---------------------------------------------------------------- what becomes of a file */

describe('a file', () => {
  it('of every kind we take becomes two WebP files within the limits, the right way up', async () => {
    const kinds = {
      'a.jpg': picture(3000, 2000).jpeg().toBuffer(),
      'a.png': picture(900, 1200).png().toBuffer(),
      'a.webp': picture(1600, 1600).webp().toBuffer(),
      'a.avif': picture(400, 300).avif({ effort: 0 }).toBuffer(),
      // With a phone's note that it lies on its side.
      'turned.jpg': picture(2000, 1000).withMetadata({ orientation: 6 }).jpeg().toBuffer(),
      // See-through.
      'alpha.png': picture(800, 600).ensureAlpha(0.5).png().toBuffer(),
    }
    const sizes: Record<string, Array<[number, number]>> = {}
    for (const [name, bytes] of Object.entries(kinds)) {
      const path = await file(name, await bytes)
      expect(await hashOfImage(path)).toMatch(/^[0-9a-f]{64}$/)
      const made = await prepare(path)
      sizes[name] = (['full', 'thumb'] as const).map((size) => {
        expect(made[size].length, name).toBeLessThanOrEqual(IMAGE_LIMITS[size].maxBytes)
        const info = readImageInfo(made[size])
        expect([info?.format, info?.animated], name).toEqual(['webp', false])
        // It stands the closest look, and there is nothing to take out of it.
        expect(Buffer.from(cleanImage(made[size], 'webp')!).equals(made[size]), name).toBe(true)
        return [info!.width, info!.height]
      })
    }
    expect(sizes).toEqual({
      'a.jpg': [
        [1600, 1067],
        [640, 427],
      ],
      'a.png': [
        [900, 1200],
        [480, 640],
      ],
      'a.webp': [
        [1600, 1600],
        [640, 640],
      ],
      'a.avif': [
        [400, 300],
        [400, 300],
      ],
      'turned.jpg': [
        [800, 1600],
        [320, 640],
      ],
      'alpha.png': [
        [800, 600],
        [640, 480],
      ],
    })
  })

  it('leaves behind where it was taken', async () => {
    const exif = { IFD0: { Copyright: 'SOMEBODY', ImageDescription: 'AT HOME' } }
    const path = await file('gps.jpg', await picture(800, 600).withExif(exif).jpeg().toBuffer())
    expect((await readFile(path)).toString('latin1')).toContain('SOMEBODY')
    const { full, thumb } = await prepare(path)
    for (const made of [full, thumb]) expect(made.toString('latin1')).not.toMatch(/SOMEBODY|AT HOME|Exif|EXIF/)
  })

  it('that isn’t one, whatever it’s called, is said to be no picture', async () => {
    const notOne = {
      'fake.png': 'not a picture at all',
      'page.jpg': '<!doctype html><script>alert(1)</script>',
      'drawing.png': '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
      'empty.webp': '',
      'moving.gif': await sharp(Buffer.alloc(20 * 20 * 3), { raw: { width: 20, height: 20, channels: 3 } })
        .gif()
        .toBuffer(),
    }
    for (const [name, bytes] of Object.entries(notOne)) {
      await expect(hashOfImage(await file(name, bytes)), name).rejects.toThrow('not a JPEG, PNG, WebP or AVIF image')
    }
    await expect(hashOfImage(join(dir, 'nowhere.png'))).rejects.toThrow('not found')
    const frames = [1, 2].map((seed) => picture(40, 40, seed).raw().toBuffer())
    const animated = await sharp(Buffer.concat(await Promise.all(frames)), {
      raw: { width: 40, height: 80, channels: 3, pageHeight: 40 },
    })
      .webp({ loop: 0, delay: [100, 100] })
      .toBuffer()
    await expect(hashOfImage(await file('animated.webp', animated))).rejects.toThrow('animated')
    // Cut off: its header is fine.
    const whole = await picture(800, 600).png().toBuffer()
    const cut = await file('cut.png', whole.subarray(0, 4000))
    await hashOfImage(cut)
    await expect(prepare(cut)).rejects.toThrow()
  })

  it('its check takes real pictures, and what they say besides the picture out of them', async () => {
    const exif = { IFD0: { Copyright: 'SOMEBODY' } }
    const kinds = {
      jpeg: await picture(700, 500).withExif(exif).jpeg({ quality: 80 }).toBuffer(),
      progressive: await picture(700, 500).withExif(exif).jpeg({ progressive: true }).toBuffer(),
      lossy: await picture(700, 500).withExif(exif).webp().toBuffer(),
      lossless: await picture(700, 500).withExif(exif).webp({ lossless: true }).toBuffer(),
      alpha: await picture(700, 500).ensureAlpha(0.4).withExif(exif).webp().toBuffer(),
      profile: await picture(700, 500).withExif(exif).withIccProfile('p3').jpeg().toBuffer(),
      odd: await picture(701, 499).withExif(exif).webp({ quality: 61 }).toBuffer(),
    }
    for (const [name, bytes] of Object.entries(kinds)) {
      expect(bytes.toString('latin1'), name).toContain('SOMEBODY')
      const format = bytes[0] === 0xff ? 'jpeg' : 'webp'
      const clean = Buffer.from(cleanImage(bytes, format)!)
      expect(clean.toString('latin1'), name).not.toContain('SOMEBODY')
      // Every pixel is as it was, and so are its colours.
      const [before, after] = await Promise.all([bytes, clean].map((b) => sharp(b).raw().toBuffer()))
      expect(before!.equals(after!), name).toBe(true)
      const meta = await sharp(clean).metadata()
      expect([meta.width, meta.height, Boolean(meta.icc), meta.exif], name).toEqual([
        ...(name === 'odd' ? [701, 499] : [700, 500]),
        name === 'profile',
        undefined,
      ])
      // Nothing more to take out; and not a byte may be missing.
      expect(Buffer.from(cleanImage(clean, format)!).equals(clean), name).toBe(true)
      for (const cut of [1, 2, 10, 500]) expect(cleanImage(bytes.subarray(0, -cut), format), name).toBeNull()
      expect(cleanImage(bytes, format === 'jpeg' ? 'webp' : 'jpeg'), name).toBeNull()
    }
  })
})

/* ---------------------------------------------------------------- what goes where */

describe('an ID', () => {
  it('is found at the end of an address, a path or a name', () => {
    for (const value of [
      'k7Qp2xRm4T',
      ' k7Qp2xRm4T ',
      'cinematic-travel-portrait-k7Qp2xRm4T',
      '/p/cinematic-travel-portrait-k7Qp2xRm4T',
      'https://www.example.com/skills/logo-design-k7Qp2xRm4T/',
      'p/k7Qp2xRm4T',
    ]) {
      expect(idOf(value), value).toBe('k7Qp2xRm4T')
    }
    for (const value of ['', 'k7Qp2xRm4', 'k7Qp2xRm4T5', 'logo-design', 'k7Qp2xRm4T.png']) {
      expect(idOf(value), value).toBeNull()
    }
  })
})

describe('many at once', () => {
  it('from a folder: one folder per item, or files named by it, in the order of their names', async () => {
    const at = (name: string) => file(`folder/${name}`, 'x')
    for (const name of [
      'cinematic-portrait-AAAAAAAAA1/10.png',
      'cinematic-portrait-AAAAAAAAA1/2.jpg',
      'cinematic-portrait-AAAAAAAAA1/notes.md',
      'AAAAAAAAA2.png',
      'AAAAAAAAA3-1.webp',
      'AAAAAAAAA3-2.png',
      'my-skill-AAAAAAAAA4_2.jpeg',
      'my-skill-AAAAAAAAA4_1.jpeg',
      'not an id/1.png',
      'nobody.png',
    ]) {
      await at(name)
    }
    await file('folder/cinematic-portrait-AAAAAAAAA1/2.txt', '  A coast\nfrom above ')
    const { jobs, problems } = await fromFolder(join(dir, 'folder'))
    const short = (path: string) => path.slice(join(dir, 'folder').length + 1).replaceAll('\\', '/')
    expect(Object.fromEntries(jobs.map(({ id, files }) => [id, files.map((f) => [short(f.path), f.alt])]))).toEqual({
      AAAAAAAAA1: [
        ['cinematic-portrait-AAAAAAAAA1/2.jpg', 'A coast from above'],
        ['cinematic-portrait-AAAAAAAAA1/10.png', ''],
      ],
      AAAAAAAAA2: [['AAAAAAAAA2.png', '']],
      AAAAAAAAA3: [
        ['AAAAAAAAA3-1.webp', ''],
        ['AAAAAAAAA3-2.png', ''],
      ],
      AAAAAAAAA4: [
        ['my-skill-AAAAAAAAA4_1.jpeg', ''],
        ['my-skill-AAAAAAAAA4_2.jpeg', ''],
      ],
    })
    expect(problems).toEqual(['nobody.png: its name doesn’t have an ID', 'not an id: its name doesn’t end with an ID'])
  })

  it('from a manifest, whose files are beside it', async () => {
    const path = await file(
      'list/images.json',
      JSON.stringify({
        items: [
          {
            id: '/p/one-AAAAAAAAA1',
            images: [
              { file: 'a.png', alt: 'A' },
              { file: '../b.png', role: 'input' },
            ],
          },
          { id: 'BBBBBBBBB2', images: ['c.png'] },
          { id: 'nobody', images: [] },
        ],
      }),
    )
    const { jobs, problems } = await fromManifest(path)
    expect(jobs).toEqual([
      {
        id: 'AAAAAAAAA1',
        files: [
          { path: join(dir, 'list', 'a.png'), alt: 'A', role: 'result' },
          { path: join(dir, 'b.png'), alt: '', role: 'input' },
        ],
      },
      { id: 'BBBBBBBBB2', files: [{ path: join(dir, 'list', 'c.png'), alt: '', role: 'result' }] },
    ])
    expect(problems).toEqual(['nobody: not an ID'])
  })

  it.each([
    ['{"items":[{"id":"x"}]}', 'items.0.images: '],
    ['{"items":[{"id":"x","images":[{"alt":"A"}]}]}', 'items.0.images.0.file: '],
    ['[]', 'all of it: '],
    ['{"items"', 'not JSON ('],
  ])('a manifest that is wrong says where: %s', async (content, message) => {
    await expect(fromManifest(await file('list/bad.json', content))).rejects.toThrow(message)
  })
})

describe('what that makes of the images it has', () => {
  const image = (id: string, sourceHash: string | null = null, alt = '') =>
    ({ id, role: 'result', alt, width: 1, height: 1, url: null, sourceHash }) satisfies ImagesShown['images'][number]
  const fileOf = (hash: string, alt = '') => ({ path: `${hash}.png`, alt, role: 'result' as const, hash })
  const a = image('A', 'ha', 'Alt A')
  const b = image('B')
  const brief = ({ next, added, removed, unchanged }: ReturnType<typeof planAdd>) => [
    next.map((one) => ('imageId' in one ? one.imageId : one.file.hash)),
    added,
    removed,
    unchanged,
  ]

  it('add: after them; not a file that is there already, nor one twice', () => {
    expect(brief(planAdd([a, b], [fileOf('hc')]))).toEqual([['A', 'B', 'hc'], 1, 0, false])
    expect(brief(planAdd([a, b], [fileOf('ha'), fileOf('hc'), fileOf('hc')]))).toEqual([['A', 'B', 'hc'], 1, 0, false])
    expect(brief(planAdd([a, b], [fileOf('ha')]))).toEqual([['A', 'B'], 0, 0, true])
    // What it shows may be said later.
    expect(brief(planAdd([a, b], [fileOf('ha', 'New')]))).toEqual([['A', 'B'], 0, 0, false])
    expect(planAdd([a, b], [fileOf('ha', 'New')]).next).toMatchObject([{ alt: 'New' }, { alt: '' }])
    expect(planAdd([a, b], [fileOf('hc', 'C')]).next).toMatchObject([{ alt: 'Alt A' }, { alt: '' }, {}])
    expect(() => planAdd([a, b, b, b], [fileOf('hc')])).toThrow('that would be 5 images, and 4 is the most')
  })

  it('set: these and no others; a file that is there already isn’t sent again', () => {
    expect(brief(planSet([a, b], [fileOf('hc'), fileOf('ha')]))).toEqual([['hc', 'A'], 1, 1, false])
    expect(brief(planSet([a], [fileOf('ha')]))).toEqual([['A'], 0, 0, true])
    expect(planSet([a], [fileOf('ha')]).next[0]).toMatchObject({ alt: 'Alt A' })
    expect(planSet([a], [fileOf('ha', 'New')]).next[0]).toMatchObject({ alt: 'New' })
    expect(planSet([a], [fileOf('ha', 'New')]).unchanged).toBe(false)
    const five = ['1', '2', '3', '4', '5'].map((hash) => fileOf(hash))
    expect(() => planSet([], five)).toThrow('that would be 5 images')
  })

  it('replace, order, remove, describe: one it has', () => {
    expect(brief(planReplace([a, b], 'A', fileOf('hc')))).toEqual([['hc', 'B'], 1, 1, false])
    expect(planReplace([a, b], 'A', fileOf('hc')).next[0]).toMatchObject({ file: { alt: 'Alt A' } })
    expect(brief(planOrder([a, b], ['B']))).toEqual([['B', 'A'], 0, 0, false])
    expect(brief(planOrder([a, b], ['A', 'B']))).toEqual([['A', 'B'], 0, 0, true])
    expect(brief(planOrder([a, b], ['B', 'B']))).toEqual([['B', 'A'], 0, 0, false])
    expect(brief(planRemove([a, b], ['A']))).toEqual([['B'], 0, 1, false])
    expect(brief(planRemove([a, b], ['A', 'B']))).toEqual([[], 0, 2, false])
    expect(planAlt([a, b], 'B', 'Now').next[1]).toMatchObject({ imageId: 'B', alt: 'Now' })
    for (const nothing of [
      () => planReplace([a], 'Z', fileOf('h')),
      () => planOrder([a], ['Z']),
      () => planRemove([a], ['Z']),
      () => planAlt([a], 'Z', 'x'),
    ]) {
      expect(nothing).toThrow('it has no image Z')
    }
  })
})

/* ---------------------------------------------------------------- what the server does with it */

describe('commands', () => {
  const ask = async <T>(command: ImagesCommand) =>
    (await runImagesCommand(t.deps, command)) as T & Partial<ImagesRefused>
  const show = (id: string) => ask<ImagesShown>({ op: 'show', id })
  const upload = async (path: string) => {
    const { contentType, full, thumb } = await prepare(path)
    const [a, b] = [full.toString('base64'), thumb.toString('base64')]
    return (await ask<{ uploadId: string }>({ op: 'upload', contentType, full: a, thumb: b })).uploadId
  }
  const publish = async () => {
    t.advance(MINUTE)
    return runPublisher(t.deps)
  }

  it('put real pictures on a prompt and a skill, all the way to the site', async () => {
    const promptId = await t.publish({ title: 'Coast from above' })
    const skillId = await t.publishSkill({ name: 'storyboard-first' })
    const photo = await file('photo.jpg', await picture(2400, 1600).jpeg().toBuffer())
    const screenshot = await file('screenshot.png', await picture(900, 1500, 3).png().toBuffer())
    const hashes = [await hashOfImage(photo), await hashOfImage(screenshot)]
    for (const [kind, id] of [
      ['prompt', promptId],
      ['skill', skillId],
    ] as const) {
      const before = await show(id)
      expect([before.item.kind, before.item.images, before.images]).toEqual([kind, 0, []])
      const set = await ask<ImagesShown>({
        op: 'set',
        id,
        images: [
          { uploadId: await upload(photo), alt: 'A coast', sourceHash: hashes[0] },
          { uploadId: await upload(screenshot), sourceHash: hashes[1] },
        ],
        before: [],
      })
      expect(
        set.images.map(({ width, height, alt, sourceHash, url }) => [width, height, alt, sourceHash, url]),
      ).toEqual([
        [1600, 1067, 'A coast', hashes[0], null],
        [900, 1500, '', hashes[1], null],
      ])
      await publish()
      const page =
        kind === 'prompt'
          ? promptFileSchema.parse(JSON.parse(await readFile(join(t.root, 'public', FILE_PATHS.prompt(id)), 'utf8')))
              .prompt
          : skillFileSchema.parse(JSON.parse(await readFile(join(t.root, 'public', FILE_PATHS.skill(id)), 'utf8')))
              .skill
      expect(page.images).toHaveLength(2)
      for (const { url, thumbUrl, width, height } of page.images!) {
        const full = await sharp(join(t.root, 'public', url)).metadata()
        const thumb = await sharp(join(t.root, 'public', thumbUrl)).metadata()
        expect([full.format, full.width, full.height]).toEqual(['webp', width, height])
        expect(Math.max(thumb.width!, thumb.height!)).toBe(640)
      }
      const after = await show(id)
      expect(after.images.map(({ url }) => url)).toEqual(page.images!.map(({ url }) => url))
      // Nothing that is there is uploaded again.
      const again = planAdd(after.images, [{ path: photo, alt: '', role: 'result', hash: hashes[0]! }])
      expect(again.unchanged).toBe(true)
    }
    const { items } = await ask<ImagesListed>({ op: 'list' })
    expect(items.map(({ id, kind, title, images }) => [id, kind, title, images])).toEqual([
      [promptId, 'prompt', 'Coast from above', 2],
      [skillId, 'skill', 'storyboard-first', 2],
    ])
    const log = await t.db.query<{ actor_sub: string; action: string }>(
      `SELECT actor_sub, action FROM admin_log WHERE action = 'images' ORDER BY id`,
    )
    expect(log.rows).toEqual([
      { actor_sub: 'site:underrated', action: 'images' },
      { actor_sub: 'site:underrated', action: 'images' },
    ])
  })

  it('refuse what any upload is refused for, and say why', async () => {
    const id = await t.publish()
    const base64 = (bytes: Uint8Array | string) => Buffer.from(bytes).toString('base64')
    const good = await prepare(await file('good.png', await picture(800, 600).png().toBuffer()))
    const png = base64(await picture(800, 600).png().toBuffer())
    const send = (full: string, thumb = base64(good.thumb)) =>
      ask({ op: 'upload', contentType: 'image/webp', full, thumb })
    const refused = async (reply: Promise<Partial<ImagesRefused>>) => (await reply).error?.message
    expect(await refused(send(png))).toMatch(/isn’t a picture we can use/)
    expect(await refused(send(base64('<script>alert(1)</script>')))).toMatch(/isn’t a picture we can use/)
    expect(await refused(send(base64(good.full), png))).toMatch(/isn’t a picture we can use/)
    const other = await prepare(await file('other.png', await picture(300, 600).png().toBuffer()))
    expect(await refused(send(base64(good.full), base64(other.thumb)))).toMatch(/didn’t upload properly/)
    expect(await refused(send(base64(new Uint8Array(1_500_001))))).toMatch(/too large/)
    expect(await refused(ask({ op: 'upload', contentType: 'image/png' as never, full: png, thumb: png }))).toMatch(
      /contentType/,
    )

    const ids = await Promise.all(Array.from({ length: 5 }, () => upload(join(dir, 'good.png'))))
    const all = ids.map((uploadId) => ({ uploadId }))
    expect(await refused(ask({ op: 'set', id, images: all }))).toMatch(/Up to 4 images/)
    expect(await refused(ask({ op: 'set', id: 'ZZZZZZZZZZ', images: [] }))).toMatch(/Nothing published has the ID/)
    expect(await refused(ask({ op: 'show', id: 'nope' }))).toMatch(/Not a valid/)
    expect(await refused(ask({ op: 'drop' } as never))).toBeTruthy()
    expect((await show(id)).images).toEqual([])

    // Four are fine; with what it had when somebody looked, and not after.
    const four = await ask<ImagesShown>({ op: 'set', id, images: all.slice(0, 4), before: [] })
    expect(four.images).toHaveLength(4)
    const late = ask({ op: 'set', id, images: [], before: [] })
    expect((await late).error).toMatchObject({ code: 'conflict' })
    expect((await show(id)).images).toHaveLength(4)
  })

  it('are only what is published, and nothing waiting', async () => {
    const token = await t.creator('waiting')
    const { json } = await t.request('POST', '/api/prompts', { token, body: promptInput() })
    expect((await show(json.id)).error?.code).toBe('not_found')
    const { items } = await ask<ImagesListed>({ op: 'list' })
    expect(items.map(({ id }) => id)).not.toContain(json.id)
  })

  it('come from the command line only: nothing that came through the site is taken for one', () => {
    const command = { op: 'list' }
    expect(isImagesEvent({ action: 'images', command })).toBe(true)
    // As API Gateway sends a request, whatever is in it.
    const request = {
      version: '2.0',
      routeKey: 'ANY /api/{proxy+}',
      rawPath: '/api/me',
      headers: { action: 'images' },
      queryStringParameters: { action: 'images' },
      requestContext: { http: { method: 'POST', path: '/api/me' } },
      body: JSON.stringify({ action: 'images', command }),
    }
    expect(isImagesEvent(request)).toBe(false)
    expect(isImagesEvent({ ...request, action: 'images', command })).toBe(false)
    for (const event of [null, undefined, 'images', [], {}, { action: 'kill' }])
      expect(isImagesEvent(event)).toBe(false)
  })

  it('have no address on the site', async () => {
    for (const path of ['/dev/images', '/api/images', '/api/admin/images']) {
      const res = await t.request('POST', path, { token: await t.admin(), body: { op: 'list' } })
      expect(res.status, path).toBe(404)
    }
  })
})
