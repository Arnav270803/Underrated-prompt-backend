/**
 * Scale rehearsal: a database with 10,000 published prompts, 2,000 creators, likes, a month of daily history and a
 * large backlog of events (like and copy rows, batches of impressions and uses), then timed publisher runs.
 *
 *   npm run rehearse                                               PGlite in memory (indicative only)
 *   DB_MODE=postgres DATABASE_URL=postgres://... npm run rehearse    PostgreSQL (the real numbers)
 *
 * Options: --prompts 10000 --tallies 2000000 --keep (keep the PostgreSQL schema afterwards)
 * On PostgreSQL it works in a throwaway schema, so it never touches existing tables.
 */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config'
import { randomId } from '../src/core/ids'
import { migrate } from '../src/db/migrate'
import { createPgliteDb } from '../src/db/pglite'
import { createPostgresDb } from '../src/db/postgres'
import type { Db } from '../src/db/types'
import { createLogger } from '../src/log'
import { runPublisher } from '../src/publisher/run'
import { LocalStorage } from '../src/storage/local'

const args = process.argv.slice(2)
const option = (name: string, fallback: number) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? Number(args[i + 1]) : fallback
}
const PROMPTS = option('prompts', 10_000)
const CREATORS = Math.max(1, Math.round(PROMPTS / 5))
const TALLIES = option('tallies', 2_000_000)
const keep = args.includes('--keep')
const config = loadConfig()
const log = createLogger('warn', {}, { pretty: true })

async function openDb(): Promise<{ db: Db; label: string; cleanup: () => Promise<void> }> {
  if (config.DB_MODE !== 'postgres' || !config.DATABASE_URL) {
    const db = await createPgliteDb()
    await migrate(db, { local: true })
    return { db, label: 'PGlite (in memory)', cleanup: () => db.close() }
  }
  const schema = `rehearsal_${randomId(8).toLowerCase()}`
  const setup = createPostgresDb({ connectionString: config.DATABASE_URL, max: 1 })
  await setup.exec(`CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE SCHEMA ${schema}`)
  await setup.close()
  const db = createPostgresDb({
    connectionString: config.DATABASE_URL,
    max: 4,
    searchPath: `${schema},public`,
    statementTimeoutMs: 120_000,
  })
  await migrate(db)
  return {
    db,
    label: `PostgreSQL, schema ${schema}`,
    cleanup: async () => {
      if (!keep) await db.exec(`DROP SCHEMA ${schema} CASCADE`)
      await db.close()
    },
  }
}

const timed = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
  const started = performance.now()
  const result = await fn()
  console.log(`  ${label}: ${((performance.now() - started) / 1000).toFixed(1)} s`)
  return result
}

const { db, label, cleanup } = await openDb()
const root = await mkdtemp(join(tmpdir(), 'up-rehearsal-'))
const storage = new LocalStorage(root, { signingSecret: 'rehearsal' })
const now = new Date()
const deps = { db, storage, config, clock: () => now, log }
console.log(`Rehearsal on ${label}: ${PROMPTS} prompts, ${CREATORS} creators, ${TALLIES} waiting tallies\n`)

try {
  console.log('Filling the database')
  await timed('creators and prompts', async () => {
    await db.query(
      `INSERT INTO users (cognito_sub, email, handle, display_name, bio, created_at, updated_at)
       SELECT 'sub-' || g, 'user' || g || '@example.com', 'creator' || g, 'Creator ' || g,
              'Makes prompts about topic ' || g, now() - interval '200 days', now() - interval '200 days'
       FROM generate_series(1, $1) g`,
      [CREATORS],
    )
    const types = [
      'image',
      'video',
      'writing',
      'coding',
      'audio',
      'learning',
      'business',
      'productivity',
      'fun',
      'other',
    ]
    await db.query(
      `INSERT INTO prompts (id, author_id, status, title, slug, type, what_it_does, body, variables, tools, tags,
                            content_hash, created_at, updated_at, submitted_at, published_at, live_at)
       SELECT lpad(g::text, 10, 'P'), u.id, 'published', 'Prompt number ' || g, 'prompt-number-' || g,
              ($2::text[])[1 + g % 10], 'Does a useful thing number ' || g || ' for you.',
              'Write a detailed answer about {{topic}} in the style of variation ' || g || '. ' ||
                repeat('Keep it clear, specific and grounded in examples. ', 6),
              ARRAY['topic'], ARRAY['ChatGPT', 'Claude'], ARRAY['tag' || (g % 50), 'tag' || (g % 7)],
              md5(g::text), p.at, p.at, p.at, p.at, p.at
       FROM generate_series(1, $1) g
       JOIN users u ON u.handle = 'creator' || (1 + g % $3)
       CROSS JOIN LATERAL (SELECT now() - (g % 720) * interval '1 hour' - (g % 90) * interval '1 day' AS at) p`,
      [PROMPTS, types, CREATORS],
    )
  })
  await timed('counters, likes and a month of history', async () => {
    await db.query(
      `INSERT INTO prompt_stats (prompt_id, likes, copies, used, impressions)
       SELECT id, (abs(hashtext(id)) % 60), (abs(hashtext(id || 'c')) % 30), (abs(hashtext(id || 'u')) % 3000),
              (abs(hashtext(id || 'i')) % 30000)
       FROM prompts`,
    )
    await db.query(
      `INSERT INTO likes (prompt_id, visitor_id, counted, created_at)
       SELECT s.prompt_id, gen_random_uuid(), true, now() FROM prompt_stats s, generate_series(1, s.likes)`,
    )
    await db.query(
      `INSERT INTO prompt_stats_daily (prompt_id, day, likes, copies, used, impressions)
       SELECT id, current_date - d, abs(hashtext(id || d)) % 5, abs(hashtext(id || d || 'c')) % 3,
              abs(hashtext(id || d || 'u')) % 100, abs(hashtext(id || d || 'i')) % 1000
       FROM prompts, generate_series(0, 29) d`,
    )
    await db.query(
      `INSERT INTO prompt_stats_hourly (prompt_id, hour, likes, copies, used, impressions)
       SELECT id, date_trunc('hour', now()) - h * interval '1 hour', abs(hashtext(id || h)) % 2, 0, 3, 30
       FROM prompts, generate_series(0, 23) h`,
    )
  })
  await timed(`${TALLIES} waiting tally rows`, async () => {
    const chunk = 250_000
    for (let done = 0; done < TALLIES; done += chunk) {
      await db.query(
        `INSERT INTO tallies (prompt_id, kind, delta, created_at)
         SELECT lpad((1 + (g * 7919) % $2)::text, 10, 'P'),
                (ARRAY['like', 'copy'])[1 + g % 2], 1, now() - (g % 60) * interval '1 second'
         FROM generate_series(1, $1) g`,
        [Math.min(chunk, TALLIES - done), PROMPTS],
      )
    }
  })
  /** `count` batches of 12 impressions (a screenful) each, and a batch of two uses for every third of them. */
  const addBatches = (count: number) =>
    db.query(
      `INSERT INTO tally_batches (kind, prompt_ids, created_at)
       SELECT CASE WHEN size = 2 THEN 'used' ELSE 'impression' END,
              ARRAY(SELECT lpad((1 + (g * 7919 + i) % $2)::text, 10, 'P') FROM generate_series(1, size) i),
              now() - (g % 60) * interval '1 second'
       FROM generate_series(1, $1) g CROSS JOIN LATERAL unnest(CASE WHEN g % 3 = 0 THEN ARRAY[12, 2] ELSE ARRAY[12] END) AS size`,
      [count, PROMPTS],
    )
  const BATCHES = Math.round(TALLIES / 40)
  await timed(`${BATCHES} waiting batches of impressions, and their uses`, () => addBatches(BATCHES))

  console.log('\nPublisher runs')
  const report = (name: string, r: Awaited<ReturnType<typeof runPublisher>>) => {
    const slowest = Object.entries(r.steps)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([step, ms]) => `${step} ${(ms / 1000).toFixed(1)}s`)
      .join(', ')
    console.log(
      `  ${name}: ${(r.ms / 1000).toFixed(1)} s · tallies ${r.tallies} · files written ${r.files.written}, ` +
        `unchanged ${r.files.unchanged} · tasks ${r.tasks.join(',') || '-'}
      slowest steps: ${slowest}`,
    )
  }

  // 1. The very first run: counts the whole backlog, builds every list and the first rebuild batch.
  report('first run (backlog, rankings, daily re-check)', await runPublisher(deps))

  // 2. The rest of the initial build, batch by batch.
  let batches = 0
  let buildMs = 0
  for (;;) {
    const r = await runPublisher(deps)
    batches++
    buildMs += r.ms
    if (!r.rebuilding) break
  }
  console.log(`  rest of the full build: ${batches} runs, ${(buildMs / 1000).toFixed(1)} s in total`)

  // 3. A normal minute: ~200 requests a second. 4,000 likes and copies, 8,000 heartbeats with a screenful of
  //    impressions each (and some uses), and a ranking pass.
  await db.query(
    `INSERT INTO tallies (prompt_id, kind, delta, created_at)
     SELECT lpad((1 + (g * 104729) % $1)::text, 10, 'P'), (ARRAY['like', 'copy'])[1 + g % 2], 1, now()
     FROM generate_series(1, 4000) g`,
    [PROMPTS],
  )
  await addBatches(8000)
  report('busy minute + rankings', await runPublisher(deps, { force: ['ranking'] }))

  // 4. A quiet minute: nothing new.
  report('quiet minute', await runPublisher(deps))

  // 5. An hourly run: related-prompt slice, sitemap, clean-up.
  report('hourly run', await runPublisher(deps, { force: ['hourly'] }))

  const { size } = await stat(join(root, 'public', 'data/search/index.json'))
  console.log(`\nSearch index: ${(size / 1024 / 1024).toFixed(1)} MB for ${PROMPTS} prompts`)
} finally {
  await cleanup()
  await rm(root, { recursive: true, force: true })
}
