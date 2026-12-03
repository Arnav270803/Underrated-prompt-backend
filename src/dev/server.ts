/**
 * The whole backend on this machine, no AWS account needed: `npm run dev`.
 *
 *   API            http://localhost:8787/api/*                 (the frontend's dev server proxies to it)
 *   public files   /data/*, /img/*, /og/*, /page/*, /sitemap.xml (what CloudFront serves in AWS)
 *   uploads        /dev-storage/*                              (stands in for S3's signed uploads)
 *   sign-in        POST /dev-auth/sign-in                      (stands in for Google sign-in)
 *   publisher      every 15 seconds, or POST /dev/publish      (every minute in AWS)
 *   import         POST /dev/import                            (stands in for the migrate Lambda's "import")
 *   images         POST /dev/images                            (stands in for the api Lambda's "images")
 *   delete         POST /dev/delete                            (stands in for the api Lambda's "delete")
 *
 * Data lives in .data/ (a PGlite database and the files). The demo prompts load on first start.
 * `npm run dev -- --reset` deletes .data and starts fresh.
 */
import { mkdir, rm } from 'node:fs/promises'
import { serve } from '@hono/node-server'
import { getConnInfo } from '@hono/node-server/conninfo'
import { serveStatic } from '@hono/node-server/serve-static'
import { z } from 'zod'
import { loadConfig } from '../config'
import { createDb } from '../db'
import { migrate } from '../db/migrate'
import { createApp } from '../http/app'
import { adminRule, devAuth, signDevToken } from '../http/auth'
import { parse } from '../http/validate'
import { createLogger } from '../log'
import { type PublisherResult, type PublisherTask, runPublisher } from '../publisher/run'
import { createServices } from '../services'
import { runDeleteCommand } from '../services/delete-command'
import { runImagesCommand } from '../services/image-commands'
import { importItems, importRequest } from '../services/imports'
import { LocalStorage } from '../storage/local'
import { seedDemo } from './seed'

const config = loadConfig({ PGLITE_DIR: '.data/pglite', ...process.env })
const log = createLogger(config.LOG_LEVEL, {}, { pretty: true })
const port = Number(process.env.PORT ?? 8787)
const publishEverySeconds = Number(process.env.PUBLISH_EVERY_SECONDS ?? 15)

if (process.argv.includes('--reset')) {
  for (const dir of [config.PGLITE_DIR, config.LOCAL_DATA_DIR]) if (dir) await rm(dir, { recursive: true, force: true })
  log.info('Local data deleted')
}

const db = await createDb(config, log)
await migrate(db, { local: true })
const storage = new LocalStorage(config.LOCAL_DATA_DIR, { signingSecret: config.DEV_AUTH_SECRET })
await mkdir(storage.publicDir, { recursive: true })
const clock = () => new Date()
const deps = { db, storage, config, clock, log }

const users = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM users')
if (users.rows[0]!.n === 0 && process.env.SEED !== 'false') await seedDemo(deps)

const app = createApp({
  surface: 'all',
  services: createServices(deps),
  config,
  log,
  clock,
  socketIp: (c) => getConnInfo(c).remote.address,
  authenticate: devAuth(config.DEV_AUTH_SECRET, adminRule(config)),
})

/* ---------------------------------------------------------------- dev-only routes */

app.route('/dev-storage', storage.routes())

const signInRequest = z.object({
  email: z.email('Enter an email address'),
  name: z.string().trim().max(60).optional(),
  admin: z.boolean().default(false),
})

/**
 * Stands in for Google sign-in: any email, optionally as an admin. Never exists in AWS. (With ADMIN_EMAILS
 * set locally, the box does nothing: only listed emails are admins, as in AWS.)
 */
app.post('/dev-auth/sign-in', async (c) => {
  const input = parse(signInRequest, await c.req.json().catch(() => ({})))
  const name = input.name || input.email.split('@')[0]!
  const groups = input.admin ? [config.ADMIN_GROUP] : []
  const idToken = await signDevToken(config.DEV_AUTH_SECRET, { email: input.email, name, groups })
  return c.json({ idToken, email: input.email, name, admin: input.admin })
})

let chain: Promise<unknown> = Promise.resolve()
/** Runs the publisher after any run already in progress. */
function publishNow(force: PublisherTask[] = []): Promise<PublisherResult> {
  const run = chain.then(() => runPublisher(deps, { force }))
  chain = run.catch(() => undefined)
  return run
}

app.post('/dev/publish', async (c) => c.json(await publishNow()))

/** Where `npm run import:admin-choice -- --server` sends what it put together. Never exists in AWS. */
app.post('/dev/import', async (c) => {
  const { items } = parse(importRequest, await c.req.json().catch(() => ({})))
  return c.json(await importItems(deps, items))
})

/** Where `npm run images -- --server` sends its commands. Never exists in AWS. */
app.post('/dev/images', async (c) => c.json(await runImagesCommand(deps, await c.req.json().catch(() => ({})))))

/** Where `npm run delete -- --server` sends its commands. Never exists in AWS. */
app.post('/dev/delete', async (c) => c.json(await runDeleteCommand(deps, await c.req.json().catch(() => ({})))))

// What CloudFront serves in AWS. No caching locally, so changes show at once.
const files = serveStatic({ root: storage.publicDir, onFound: (_path, c) => c.header('Cache-Control', 'no-cache') })
for (const path of ['/data/*', '/img/*', '/og/*', '/page/*', '/sitemap.xml']) app.get(path, files)

/* ---------------------------------------------------------------- start */

const logRun = (result: PublisherResult) => {
  if (result.files.written || result.files.deleted || result.files.images || result.events) {
    const { written, deleted, images } = result.files
    log.info('Published', {
      ms: result.ms,
      events: result.events,
      written,
      deleted,
      images,
      tasks: result.tasks.join(','),
    })
  }
}

// The first run publishes everything (the demo prompts included); a big catalog takes a few rounds.
for (let round = 0; round < 100; round++) {
  const result = await publishNow()
  logRun(result)
  if (!result.rebuilding) break
}

const timer = setInterval(() => {
  publishNow()
    .then(logRun)
    .catch((error) => log.error('Publisher run failed', { error }))
}, publishEverySeconds * 1000)

const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, (info) => {
  log.info(`Backend ready on http://localhost:${info.port}`, {
    data: '.data/',
    publisher: `every ${publishEverySeconds}s`,
  })
})

async function shutdown() {
  clearInterval(timer)
  server.close()
  await chain
  await db.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
