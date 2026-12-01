/**
 * End-to-end smoke test over HTTP, against the local backend or a deployed site:
 *
 *   npm run smoke                                   local dev server (http://localhost:8787)
 *   npm run smoke -- --base https://example.com     a deployed site (signed-in steps need SMOKE_TOKEN
 *                                                   and SMOKE_ADMIN_TOKEN: ID tokens copied from the browser)
 *     [--api-url https://<id>.execute-api.us-east-1.amazonaws.com]   also check the raw API refuses direct calls
 *
 * It reads the public files (the skills' too), registers a browser, reports an impression and a use (which must not
 * count), likes and copies, checks the picture upload and the admin API refuse anonymous callers, then signs in,
 * creates a profile, uploads images (one that isn't an image is refused, and so is a fifth), submits a prompt, checks it
 * stays off every public file and that the creator can't use the admin API, approves it, waits for the publisher, checks
 * it's live everywhere, likes it, checks the counter, makes it an Admin choice with a credit, changes its images, and
 * finally removes it again (then its creator deletes what is left of it). A skill goes the same way, and is deleted by its
 * creator while it is live. A second prompt is rejected without a reason and deleted as well. Along the way the creator
 * sends a picture: locally it goes all the way onto the site and off again; on a deployed site it stops at the upload, so
 * it never touches the real picture of whoever's token it runs with.
 *
 * Its browser says it's the smoke test (TEST_CLIENT_TOKEN in its user agent): the server registers it, so the like
 * and copy routes can be tried, but never counts it as a visitor, as live, or in a prompt's impressions, uses and
 * copies. (Locally it also checks that a browser that doesn't say so is counted, once.)
 */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { AVATAR_LIMITS, CONTENT_LIMITS, IMAGE_LIMITS } from '../src/contract/limits'
import { VISITOR_COOKIE } from '../src/contract/visitor'
import { TEST_CLIENT_TOKEN } from '../src/core/ip'
import { webpBytes } from '../test/helpers/images'

const args = process.argv.slice(2)
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const base = (flag('base') ?? 'http://localhost:8787').replace(/\/+$/, '')
const local = /^http:\/\/(localhost|127\.0\.0\.1)/.test(base)
const visitor = randomUUID()
const UA = `Mozilla/5.0 (${TEST_CLIENT_TOKEN}; smoke test) AppleWebKit/537.36 Chrome/142.0 Safari/537.36`
/** What an ordinary browser says. Only used locally. */
const ORDINARY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0 Safari/537.36'

let failures = 0
const started = Date.now()

function check(ok: boolean, label: string, detail?: unknown) {
  console.log(`${ok ? '  ok ' : 'FAIL '} ${label}${!ok && detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`)
  if (!ok) failures++
  return ok
}

async function call(
  method: string,
  path: string,
  options: { body?: unknown; token?: string; anonymous?: boolean; ordinary?: string } = {},
) {
  const headers: Record<string, string> = { 'user-agent': options.ordinary ? ORDINARY_UA : UA }
  if (!options.anonymous) headers['x-visitor-id'] = options.ordinary ?? visitor
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  if (options.token) headers.authorization = `Bearer ${options.token}`
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await res.text()
  // biome-ignore lint/suspicious/noExplicitAny: reading arbitrary JSON replies
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = text
  }
  return { status: res.status, json, cookies: res.headers.getSetCookie() }
}

// biome-ignore lint/suspicious/noExplicitAny: public files are checked loosely here
async function file(path: string): Promise<any> {
  const res = await fetch(`${base}/${path}?t=${Date.now()}`)
  return res.ok ? res.json() : null
}

async function waitFor<T>(label: string, probe: () => Promise<T | null | undefined | false>, seconds: number) {
  const deadline = Date.now() + seconds * 1000
  while (Date.now() < deadline) {
    if (local) await call('POST', '/dev/publish')
    const value = await probe()
    if (value) return value
    await new Promise((r) => setTimeout(r, local ? 500 : 5000))
  }
  check(false, `${label} (waited ${seconds}s)`)
  return null
}

async function token(kind: 'creator' | 'admin'): Promise<string | undefined> {
  if (!local) return process.env[kind === 'admin' ? 'SMOKE_ADMIN_TOKEN' : 'SMOKE_TOKEN']
  const email = kind === 'admin' ? 'smoke-admin@example.com' : `smoke-${Date.now()}@example.com`
  const res = await call('POST', '/dev-auth/sign-in', { body: { email, name: 'Smoke Test', admin: kind === 'admin' } })
  return res.json?.idToken
}

console.log(`Smoke test against ${base}\n`)

/* ---------------------------------------------------------------- reading */
const health = await call('GET', '/api/health')
check(health.status === 200 && health.json?.ok === true, 'API health')
if (!local) {
  // Per-IP limits must see each visitor's address, not CloudFront's (docs/RUNBOOK.md, "Visitor IP").
  check(
    health.json?.ipSource === 'cloudfront-viewer-address',
    'visitor IPs come from CloudFront',
    health.json?.ipSource,
  )
  const apiUrl = flag('api-url')
  if (apiUrl) {
    // The raw API address must refuse requests that didn't come through CloudFront (and its firewall).
    const direct = await fetch(`${apiUrl.replace(/\/+$/, '')}/api/health`).catch(() => null)
    check(direct?.status === 403, 'the API refuses direct calls', direct?.status)
  }
}
const site = await file('data/stats/site.json')
check(typeof site?.visitors === 'number', 'site counters file', site)
// The home page: All, by popularity. Every live prompt is on it: the counters file lists every live prompt, and
// both files come from the same publisher run (the CDN may hold either a few seconds longer, hence the wait).
const feed = await file('data/feed/popular/all/1.json')
check(Array.isArray(feed?.items), 'home feed file (All, Popular)', feed)
const allListed = await waitFor(
  'All lists every live prompt',
  async () => {
    const [home, counters] = await Promise.all([file('data/feed/popular/all/1.json'), file('data/stats/prompts.json')])
    return home && counters && home.total === Object.keys(counters.prompts).length
  },
  local ? 30 : 90,
)
check(Boolean(allListed), 'All lists every live prompt')
check(Array.isArray((await file('data/feed/trending/all/1.json'))?.items), 'trending feed file')
// [likes, copies, used, impressions] for every live prompt.
const counters = (await file('data/stats/prompts.json'))?.prompts as Record<string, number[]> | undefined
check(
  Object.values(counters ?? {}).every((row) => row.length === 4 && row.every((n) => Number.isInteger(n) && n >= 0)),
  'counters file: likes, copies, used and impressions per prompt',
)
const first = feed?.items?.[0]
if (first) check((await file(`data/p/${first.id}.json`))?.prompt?.id === first.id, 'prompt page file')
// A new site has no prompts yet: its feeds exist, empty.
else console.log('       (no prompts live yet: the prompt page, like and copy checks need one)')
check(Array.isArray((await file('data/search/index.json'))?.items), 'search index')
// The admin's choice: a list of its own, out of the prompts on All.
type Listed = { id: string; adminChoice?: true }
const choice = await file('data/feed/popular/choice/1.json')
check(
  Array.isArray(choice?.items) &&
    choice.items.every((item: Listed) => item.adminChoice === true) &&
    choice.total <= (feed?.total ?? 0),
  'Admin choice feed file',
  choice?.total,
)
// Skills: the list, a page, and [used, impressions] for every one of them.
const skills = await file('data/skills/index.json')
check(Array.isArray(skills?.items), 'skills list file', skills)
const skillsCounted = await waitFor(
  'counters file: used and impressions per skill',
  async () => {
    const [list, tally] = await Promise.all([file('data/skills/index.json'), file('data/stats/skills.json')])
    const rows = Object.values((tally?.skills ?? {}) as Record<string, number[]>)
    const whole = rows.every((row) => row.length === 2 && row.every((n) => Number.isInteger(n) && n >= 0))
    return list && tally && rows.length === list.items.length && whole
  },
  local ? 30 : 90,
)
check(Boolean(skillsCounted), 'counters file: used and impressions per skill')
const firstSkill = skills?.items?.[0] as { id: string; slug: string; name: string } | undefined
if (firstSkill) {
  const page = (await file(`data/skills/${firstSkill.id}.json`))?.skill
  check(page?.id === firstSkill.id && page.body.length > 0 && page.install.length > 0, 'skill page file', page?.id)
  if (!local) {
    // What a chat app sees of it (the router in front of the site sends its preview bots there).
    const agent = { 'user-agent': `facebookexternalhit/1.1 (${TEST_CLIENT_TOKEN})` }
    const preview = await fetch(`${base}/skills/${firstSkill.slug}-${firstSkill.id}`, { headers: agent })
    check((await preview.text()).includes('property="og:title"'), 'skill link preview', preview.status)
  }
} else console.log('       (no skills live yet: the skill page checks need one)')
if (first) {
  // The creator's pass: totals over all their approved prompts, what they make, badges.
  const creator = await file(`data/u/${first.author.handle}.json`)
  const { totals, makes, badges, prompts } = creator ?? {}
  check(
    ['prompts', 'likes', 'copies', 'impressions', 'used'].every((key) => Number.isInteger(totals?.[key])) &&
      totals.prompts === prompts?.length,
    'creator file: totals of their approved prompts',
    totals,
  )
  // (Somebody whose every prompt is credited to others makes nothing themselves.)
  const own = prompts?.some((prompt: { credit?: unknown }) => !prompt.credit)
  check(
    makes?.reduce((sum: number, share: { percent: number }) => sum + share.percent, 0) === (own ? 100 : 0) &&
      Array.isArray(badges) &&
      badges.length <= 3,
    'creator file: what they make, badges',
    { makes, badges },
  )
  const pictures = [creator?.profile?.avatarUrl, first.author.avatarUrl].filter(Boolean)
  for (const url of new Set(pictures)) check((await fetch(`${base}${url}`)).ok, 'their picture is public', url)
}

/* ---------------------------------------------------------------- anonymous */
// Locally nothing else visits, so the Visitors total must be the same before and after the smoke test's heartbeat.
// (On a deployed site real visitors may arrive meanwhile, so it isn't checked there.)
const visitorsNow = async () => {
  await call('POST', '/dev/publish')
  return (await file('data/stats/site.json'))?.visitors as number | undefined
}
// So must the counters of the prompt and the skill it says it saw and used.
const countersNow = async () => [
  first && (await file('data/stats/prompts.json'))?.prompts?.[first.id],
  firstSkill && (await file('data/stats/skills.json'))?.skills?.[firstSkill.id],
]
const visitorsBefore = local ? await visitorsNow() : undefined
const countersBefore = local ? await countersNow() : undefined
const shown: string[] = [first?.id, firstSkill?.id].filter(Boolean)
const did = { seen: shown, used: shown }
const beat = await call('POST', '/api/presence', { body: did })
check(beat.status === 200 && typeof beat.json?.next === 'number', 'heartbeat with an impression and a use', beat)
// Its reply backs up the browser's ID in a cookie (on a deployed site: through API Gateway and CloudFront).
check(
  beat.cookies.some((c) => c.startsWith(`${VISITOR_COOKIE.name}=${visitor};`) && (local || /; secure/i.test(c))),
  "the heartbeat's reply sets the visitor cookie",
  beat.cookies,
)
// A browser that keeps no ID has no use for one.
const passing = await call('POST', '/api/presence', { body: { temporary: true } })
check(passing.status === 200 && !passing.cookies.length, 'a browser that keeps no ID gets no cookie', passing)
// What a closing page sends (a beacon): no header, the browser's ID in the body, no reply.
const beacon = await call('POST', '/api/presence', {
  anonymous: true,
  body: { ...did, visitorId: visitor, leaving: true },
})
check(beacon.status === 204, 'beacon from a closing page', beacon)
const tooMany = Array.from({ length: 51 }, (_, i) => `A${String(i).padStart(9, '0')}`)
const refused = await call('POST', '/api/presence', { body: { seen: tooMany } })
check(refused.status === 400, 'a batch of more than 50 is refused', refused.status)
if (local) {
  const visitorsAfter = await visitorsNow()
  check(visitorsAfter === visitorsBefore, 'the smoke test is not counted as a visitor', {
    visitorsBefore,
    visitorsAfter,
  })
  const countersAfter = await countersNow()
  check(
    JSON.stringify(countersAfter) === JSON.stringify(countersBefore),
    "the smoke test's impression and use are not counted",
    { countersBefore, countersAfter },
  )
  // An ordinary browser is: at once, and once, however often it checks in.
  const ordinary = randomUUID()
  const replies = [visitorsAfter]
  for (let visit = 0; visit < 3; visit++) {
    replies.push((await call('POST', '/api/presence', { body: {}, ordinary })).json?.visitors)
  }
  for (let load = 0; load < 3; load++) {
    const body = { temporary: true }
    replies.push((await call('POST', '/api/presence', { body, ordinary: randomUUID() })).json?.visitors)
  }
  const counted = (visitorsAfter ?? 0) + 1
  check(
    replies.slice(1).every((n) => n === counted) && (await visitorsNow()) === counted,
    'a browser is counted once, and one that keeps no ID never',
    replies,
  )
}
if (first) {
  check((await call('PUT', `/api/prompts/${first.id}/like`)).json?.liked === true, 'like')
  check((await call('DELETE', `/api/prompts/${first.id}/like`)).json?.liked === false, 'unlike')
  check((await call('POST', `/api/prompts/${first.id}/copy`)).status === 200, 'copy')
}
// A creator's picture needs sign-in, and the admin API a signed-in admin: anonymous callers get 401 (from API Gateway
// in AWS).
for (const [method, path] of [
  ['POST', '/api/me/avatar'],
  ['PUT', '/api/me/avatar'],
  ['DELETE', '/api/me/avatar'],
  ['GET', '/api/admin/queue'],
  ['POST', '/api/admin/prompts/ZZZZZZZZZZ/approve'],
  ['GET', '/api/admin/reports'],
  ['GET', '/api/admin/avatars'],
  ['POST', '/api/admin/users/nobody.here/remove-avatar'],
  ['GET', '/api/admin/choice'],
  ['PATCH', '/api/admin/prompts/ZZZZZZZZZZ'],
  ['PATCH', '/api/admin/skills/ZZZZZZZZZZ'],
  ['POST', '/api/admin/skills/ZZZZZZZZZZ/remove'],
  ['POST', '/api/skills'],
  ['GET', '/api/me/skills'],
  ['DELETE', '/api/prompts/ZZZZZZZZZZ'],
  ['DELETE', '/api/skills/ZZZZZZZZZZ'],
  ['POST', '/api/admin/skills/ZZZZZZZZZZ/approve'],
  ['POST', '/api/admin/uploads'],
  ['GET', '/api/admin/prompts/ZZZZZZZZZZ/images'],
  ['PUT', '/api/admin/prompts/ZZZZZZZZZZ/images'],
  ['PUT', '/api/admin/skills/ZZZZZZZZZZ/images'],
] as const) {
  const res = await call(method, path)
  check(res.status === 401, `${method} ${path} refused when signed out`, res.status)
}

/* ---------------------------------------------------------------- creator and admin */
const creator = await token('creator')
const admin = await token('admin')
if (!creator || !admin) {
  console.log('\nSkipping the signed-in steps (set SMOKE_TOKEN and SMOKE_ADMIN_TOKEN to run them).')
} else {
  const me = await call('GET', '/api/me', { token: creator })
  check(me.status === 200, 'signed in', me)
  if (!me.json?.profile) {
    const handle = `smoke${Date.now().toString(36)}`
    const created = await call('POST', '/api/me', { token: creator, body: { handle, displayName: 'Smoke Test' } })
    check(created.status === 201, 'profile created', created.json)
  }

  /** Sends a file through a signed upload form. */
  const post = async (target: { url: string; fields: Record<string, string> }, bytes: Uint8Array) => {
    const form = new FormData()
    for (const [key, value] of Object.entries(target.fields)) form.append(key, value)
    form.append('file', new Blob([new Uint8Array(bytes)]))
    const url = target.url.startsWith('http') ? target.url : `${base}${target.url}`
    return (await fetch(url, { method: 'POST', body: form })).status
  }
  const sent = (status: number) => status === 204 || status === 201 || status === 200

  // Their picture: the form takes one of the right size and refuses one that is too large.
  const form = await call('POST', '/api/me/avatar', { token: creator })
  if (check(form.status === 201, 'picture upload form', form.json)) {
    const { side, maxBytes } = AVATAR_LIMITS
    const large = await post(form.json.upload, webpBytes('VP8', side, side, { size: maxBytes + 1 }))
    check(large >= 400, 'a picture over the size limit is refused by the form', large)
    const status = await post(form.json.upload, webpBytes('VP8', side, side, { size: 4000 }))
    check(sent(status), 'picture uploaded', status)
  }

  const image = new Uint8Array(
    await readFile(new URL('../src/dev/seed/images/cinematic-portrait.webp', import.meta.url)),
  )
  /** An image, through the forms of an upload slot. */
  const upload = async (token: string, path = '/api/uploads', full = image): Promise<string> => {
    const slot = await call('POST', path, { token })
    if (!check(slot.status === 201, `upload slot (${path})`, slot.json)) return ''
    for (const [size, bytes] of [
      ['full', full],
      ['thumb', image],
    ] as const) {
      const status = await post(slot.json[size], bytes)
      if (!sent(status)) check(false, `upload ${size} image`, status)
    }
    return slot.json.uploadId
  }
  const form1 = await call('POST', '/api/uploads', { token: creator })
  const tooLarge = await post(form1.json.full, new Uint8Array(IMAGE_LIMITS.full.maxBytes + 1))
  check(tooLarge >= 400, 'an image over the size limit is refused by the form', tooLarge)
  const asHtml = { ...form1.json.full, fields: { ...form1.json.full.fields, 'Content-Type': 'text/html' } }
  const otherType = await post(asHtml, image)
  check(otherType >= 400, 'another type than the one announced is refused by the form', otherType)

  const uploaded: string[] = []
  for (let i = 0; i <= CONTENT_LIMITS.images; i++) uploaded.push(await upload(creator))
  check(uploaded.every(Boolean), `${uploaded.length} images uploaded`)
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Uint8Array(500)])
  const spoofed = await upload(creator, '/api/uploads', png)
  const submit = (uploadIds: string[]) =>
    call('POST', '/api/prompts', {
      token: creator,
      body: {
        title: `Smoke test prompt ${new Date().toISOString()}`,
        body: `Smoke test ${randomUUID()}: describe {{thing}} in exactly three vivid sentences for a curious reader.`,
        type: 'writing',
        whatItDoes: 'Checks that the whole publishing pipeline works.',
        tools: ['ChatGPT'],
        tags: ['smoke-test'],
        images: uploadIds.map((uploadId, i) => ({ uploadId, role: 'result', alt: `smoke test image ${i + 1}` })),
      },
    })
  const five = await submit(uploaded)
  check(five.status === 400 && Boolean(five.json?.error?.fields?.images), 'a fifth image is refused', five)
  const fake = await submit([spoofed])
  check(fake.status === 400 && Boolean(fake.json?.error?.fields?.images), 'a file that is no image is refused', fake)
  const submitted = await submit(uploaded.slice(0, CONTENT_LIMITS.images))
  check(submitted.status === 201 && submitted.json?.status === 'pending', 'prompt submitted', submitted.json)
  check(submitted.json?.images?.length === CONTENT_LIMITS.images, 'with four images', submitted.json?.images?.length)
  const id = submitted.json?.id as string

  // Waiting for review: on no public file, even after a publisher run.
  if (local) await call('POST', '/dev/publish')
  check(!(await file(`data/p/${id}.json`)), 'waiting prompt has no public page')
  const listed = async (path: string) => Boolean((await file(path))?.items?.some((c: { id: string }) => c.id === id))
  check(!(await listed('data/feed/new/all/1.json')), 'waiting prompt is not in the New feed')
  check(!(await listed('data/feed/popular/all/1.json')), 'waiting prompt is not on the home feed (All)')
  check(!(await listed('data/feed/popular/writing/1.json')), 'waiting prompt is not in its category')
  check(!(await listed('data/search/index.json')), 'waiting prompt is not in search')
  const asCreator = await call('GET', '/api/admin/queue', { token: creator })
  check(asCreator.status === 403, 'the admin API refuses a creator who is not an admin', asCreator.status)
  const pick = { adminChoice: true }
  const ownPick = await call('PATCH', `/api/admin/prompts/${id}`, { token: creator, body: pick })
  check(ownPick.status === 403, "a creator can't make their own prompt an Admin choice", ownPick.status)

  const queue = await call('GET', '/api/admin/queue', { token: admin })
  check(
    queue.json?.items?.some((i: { submission: { id: string } }) => i.submission.id === id),
    'in the review queue',
  )
  check((await call('POST', `/api/admin/prompts/${id}/approve`, { token: admin })).status === 200, 'approved')

  type Shown = { id: string; url: string; thumbUrl: string }
  const live = await waitFor('published', async () => await file(`data/p/${id}.json`), local ? 30 : 180)
  if (check(Boolean(live), 'prompt page published')) {
    const shownImages = live.prompt.images as Shown[]
    const urls = shownImages.flatMap(({ url, thumbUrl }) => [url, thumbUrl])
    const public_ = await Promise.all(urls.map(async (url) => (await fetch(`${base}${url}`)).ok))
    check(urls.length === 2 * CONTENT_LIMITS.images && public_.every(Boolean), 'its images are public', urls)
    const inFeed = await waitFor(
      'in the New feed',
      async () => (await file('data/feed/new/all/1.json'))?.items?.some((c: { id: string }) => c.id === id),
      local ? 30 : 360,
    )
    check(Boolean(inFeed), 'in the New feed')
    // All has every live prompt, on one of its pages; and its category lists it too.
    const pages = async (sort: string, type: string) => {
      const ids: string[] = []
      for (let page = 1; ; page++) {
        const list = await file(`data/feed/${sort}/${type}/${page}.json`)
        ids.push(...(list?.items ?? []).map((c: { id: string }) => c.id))
        if (!list || page >= list.pages) return ids
      }
    }
    check((await pages('popular', 'all')).includes(id), 'in All (the home feed)')
    check((await pages('popular', 'writing')).includes(id), 'in its category (Writing)')
    await call('PUT', `/api/prompts/${id}/like`)
    const counted = await waitFor(
      'like counted',
      async () => (await file('data/stats/prompts.json'))?.prompts?.[id]?.[0] === 1,
      local ? 30 : 180,
    )
    check(Boolean(counted), 'like shows in the counters file')

    // The admin's flag and a credit: on the prompt's page, in the Admin choice list, and still on All.
    const credit = { authors: [{ name: 'Smoke Test' }], sourceUrl: 'https://example.com/smoke', license: 'MIT' }
    const picked = await call('PATCH', `/api/admin/prompts/${id}`, { token: admin, body: { ...pick, credit } })
    check(picked.status === 200, 'made an Admin choice, with a credit', picked)
    const shownPick = await waitFor(
      'Admin choice on its page',
      async () => {
        const page = (await file(`data/p/${id}.json`))?.prompt
        return page?.adminChoice === true && page?.credit?.license === 'MIT'
      },
      local ? 30 : 180,
    )
    check(Boolean(shownPick), 'Admin choice and credit on its page')
    const inChoice = await waitFor(
      'in the Admin choice list',
      async () => (await pages('popular', 'choice')).includes(id),
      local ? 30 : 180,
    )
    check(Boolean(inChoice) && (await pages('popular', 'all')).includes(id), 'in the Admin choice list, and in All')
    const found = await call('GET', `/api/admin/choice?q=${id}`, { token: admin })
    check(found.json?.items?.[0]?.id === id, 'the admin finds it by its ID', found)

    // The admin changes its images: the last one first, a new one in the place of the first, one less in all.
    const imagesPath = `/api/admin/prompts/${id}/images`
    const asCreatorImages = await call('PUT', imagesPath, { token: creator, body: { images: [] } })
    check(
      asCreatorImages.status === 403,
      "a creator can't change the images of what is published",
      asCreatorImages.status,
    )
    const fresh = await upload(admin, '/api/admin/uploads')
    const [firstImage, , third, last] = shownImages
    const images = [{ imageId: last!.id, alt: 'now first' }, { uploadId: fresh, alt: 'new' }, { imageId: third!.id }]
    const before = shownImages.map((one) => one.id)
    const changed = await call('PUT', imagesPath, { token: admin, body: { images, before } })
    check(changed.status === 200 && changed.json?.images?.length === 3, 'the admin changed its images', changed)
    const stale = await call('PUT', imagesPath, { token: admin, body: { images: [], before } })
    check(stale.status === 409, 'a change that is based on the images before is refused', stale.status)
    const shownAgain = await waitFor(
      'its images changed on the site',
      async () => {
        const now = (await file(`data/p/${id}.json`))?.prompt?.images as Shown[] | undefined
        return now?.length === 3 && now[0]!.id === last!.id ? now : null
      },
      local ? 30 : 180,
    )
    if (check(Boolean(shownAgain), 'its images changed on the site')) {
      const added = `${base}${shownAgain![1]!.url}`
      check((await fetch(added)).ok, 'the new image is public', added)
      if (local) check(!(await fetch(`${base}${firstImage!.url}`)).ok, 'the replaced one is gone', firstImage!.url)
    }

    // Their picture, onto the site and off it again (locally: on a deployed site it would be somebody's real one).
    if (local) {
      const handle = live.prompt.author.handle as string
      const avatarUrl = async () => (await file(`data/u/${handle}.json`))?.profile?.avatarUrl as string | null
      check((await call('PUT', '/api/me/avatar', { token: creator })).status === 200, 'picture set')
      const shown = await waitFor('picture on the site', avatarUrl, 30)
      check(Boolean(shown) && (await fetch(`${base}${shown}`)).ok, 'picture is public', shown)
      check((await file(`data/p/${id}.json`))?.prompt?.author?.avatarUrl === shown, 'picture on their prompt')
      const path = `/api/admin/users/${handle}/remove-avatar`
      check((await call('POST', path, { token: creator })).status === 403, 'a creator cannot remove pictures')
      check((await call('POST', path, { token: admin })).status === 200, 'the admin can')
      const taken = await waitFor('picture gone', async () => (await avatarUrl()) === null, 30)
      check(Boolean(taken) && !(await fetch(`${base}${shown}`)).ok, 'picture taken down')
    }
  }

  const removed = await call('POST', `/api/admin/prompts/${id}/remove`, {
    token: admin,
    body: { reason: 'Smoke test clean-up' },
  })
  check(removed.status === 200, 'removed again')
  const gone = await waitFor('page deleted', async () => !(await file(`data/p/${id}.json`)), local ? 30 : 180)
  check(Boolean(gone), 'prompt page deleted')
  // It is still in its creator's own list, with the reason, until they delete it.
  const stillMine = (await call('GET', '/api/me/prompts', { token: creator })).json?.items
  check(stillMine?.find((s: { id: string }) => s.id === id)?.status === 'removed', 'its creator sees it was removed')
  check((await call('DELETE', `/api/prompts/${id}`, { token: creator })).status === 200, 'and deletes it')
  const twice = await call('DELETE', `/api/prompts/${id}`, { token: admin })
  check(twice.status === 404, 'a second time it is not there, for the admin either', twice.status)

  // A skill, with two images: the same way.
  const skillBody = {
    name: `smoke-test-${Date.now().toString(36)}`,
    type: 'coding',
    whatItDoes: 'Checks that skills can be shared, reviewed and published.',
    body: `---\nname: smoke-test\n---\n\n# Smoke test ${randomUUID()}\n\nDo nothing, and say so.\n`,
    command: 'npx skills add example/smoke-test',
  }
  const two = [await upload(creator), await upload(creator)]
  const sharedSkill = await call('POST', '/api/skills', {
    token: creator,
    body: { ...skillBody, images: two.map((uploadId) => ({ uploadId, alt: 'smoke test' })) },
  })
  check(sharedSkill.status === 201 && sharedSkill.json?.status === 'pending', 'skill submitted', sharedSkill.json)
  check(sharedSkill.json?.images?.length === 2, 'with two images', sharedSkill.json?.images?.length)
  const skillId = sharedSkill.json?.id as string
  const again = await call('POST', '/api/skills', { token: creator, body: skillBody })
  check(again.status === 409, 'the same skill a second time is refused', again.status)
  if (local) await call('POST', '/dev/publish')
  check(!(await file(`data/skills/${skillId}.json`)), 'waiting skill has no public page')
  const skillQueue = await call('GET', '/api/admin/queue', { token: admin })
  const waiting = skillQueue.json?.skills?.find((i: { submission: { id: string } }) => i.submission.id === skillId)
  check(waiting?.submission?.images?.length === 2, 'in the review queue, with its images', waiting)
  const approvedSkill = await call('POST', `/api/admin/skills/${skillId}/approve`, { token: admin })
  check(approvedSkill.status === 200, 'skill approved', approvedSkill)
  const skillPage = await waitFor(
    'skill published',
    async () => (await file(`data/skills/${skillId}.json`))?.skill,
    local ? 30 : 180,
  )
  if (check(Boolean(skillPage), 'skill page published')) {
    const urls = (skillPage.images as Shown[]).flatMap(({ url, thumbUrl }) => [url, thumbUrl])
    const ok = await Promise.all(urls.map(async (url) => (await fetch(`${base}${url}`)).ok))
    check(urls.length === 4 && ok.every(Boolean), 'its images are public', urls)
    const inList = await waitFor(
      'in the list of skills',
      async () => {
        const card = (await file('data/skills/index.json'))?.items?.find((c: { id: string }) => c.id === skillId)
        return card?.images?.length === 2
      },
      local ? 30 : 180,
    )
    check(Boolean(inList), 'in the list of skills, with its images')
    const cleared = await call('PUT', `/api/admin/skills/${skillId}/images`, { token: admin, body: { images: [] } })
    check(cleared.status === 200 && cleared.json?.images?.length === 0, 'the admin removed its images', cleared)
    const without = await waitFor(
      'skill without images',
      async () => {
        const page = (await file(`data/skills/${skillId}.json`))?.skill
        return page && !('images' in page)
      },
      local ? 30 : 180,
    )
    check(Boolean(without), 'its page is as before it had any')
  }
  if (local) {
    // (On a deployed site there is only one creator's token.)
    const stranger = await token('creator')
    const refusal = await call('DELETE', `/api/skills/${skillId}`, { token: stranger })
    check(refusal.status === 403, 'somebody else can’t delete it', refusal.status)
  }
  const deletedSkill = await call('DELETE', `/api/skills/${skillId}`, { token: creator })
  check(deletedSkill.status === 200, 'skill deleted by its creator', deletedSkill)
  const skillGone = await waitFor(
    'skill page deleted',
    async () => !(await file(`data/skills/${skillId}.json`)),
    local ? 30 : 180,
  )
  check(Boolean(skillGone), 'skill page deleted')
  const unlisted = await waitFor(
    'off the list of skills',
    async () => {
      const list = (await file('data/skills/index.json'))?.items as Array<{ id: string }> | undefined
      return list && !list.some((c) => c.id === skillId)
    },
    local ? 30 : 180,
  )
  check(Boolean(unlisted), 'off the list of skills')

  // Rejected without a reason (it's optional): the creator sees it, the public never does; then they delete it.
  const second = await call('POST', '/api/prompts', {
    token: creator,
    body: {
      title: `Smoke test rejection ${new Date().toISOString()}`,
      body: `Smoke test ${randomUUID()}: list five surprising facts about {{topic}}, one sentence each.`,
      type: 'learning',
      whatItDoes: 'Checks that a rejected prompt stays private.',
      tools: ['Claude'],
    },
  })
  check(second.status === 201, 'second prompt submitted', second.json)
  const secondId = second.json?.id as string
  check((await call('POST', `/api/admin/prompts/${secondId}/reject`, { token: admin })).status === 200, 'rejected')
  const mine = await call('GET', '/api/me/prompts', { token: creator })
  const rejected = mine.json?.items?.find((s: { id: string }) => s.id === secondId)
  check(
    rejected?.status === 'rejected' && rejected?.rejectReason === null,
    'creator sees it was not approved',
    rejected,
  )
  if (local) await call('POST', '/dev/publish')
  check(!(await file(`data/p/${secondId}.json`)), 'rejected prompt has no public page')
  check((await call('DELETE', `/api/prompts/${secondId}`, { token: creator })).status === 200, 'creator deleted it')
}

console.log(
  `\n${failures ? `${failures} check(s) failed` : 'All checks passed'} in ${((Date.now() - started) / 1000).toFixed(1)}s`,
)
process.exit(failures ? 1 : 0)
