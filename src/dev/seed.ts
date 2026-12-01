/**
 * Demo content for local development: the frontend's 24 demo prompts and 21 creators, with their images.
 * Each prompt's likes and copies are spread over its lifetime, so Trending and the time windows look real.
 * Prompts go out through the publisher like real approvals (outbox events), images included.
 */
import { readFile } from 'node:fs/promises'
import type { PromptType } from '../contract/catalog'
import { extractVariables, slugify } from '../contract/text'
import { hash32 } from '../core/hash'
import { newImageId } from '../core/ids'
import { DAY, HOUR } from '../core/time'
import { readWebpInfo } from '../core/webp'
import { insertImage } from '../db/sql/images'
import { insertPrompt } from '../db/sql/prompts'
import { ensureStatsRow, insertOutbox } from '../db/sql/publishing'
import { insertUser } from '../db/sql/users'
import { devSubject } from '../http/auth'
import { contentHash } from '../services/prompts'
import type { Deps } from '../services/types'

interface SeedFile {
  creators: Array<{ handle: string; displayName: string; bio: string; links: string[]; joinedHoursAgo: number }>
  prompts: Array<{
    id: string
    title: string
    type: PromptType
    handle: string
    whatItDoes: string
    body: string
    tools: string[]
    tags: string[]
    images: Array<{ file: string; role: 'result' | 'input'; alt: string }>
    sampleOutput: string
    tips: string
    settings: string
    videoUrl: string
    publishedHoursAgo: number
    stats: [likes: number, copies: number, used: number]
  }>
}

const SEED_DIR = new URL('./seed/', import.meta.url)
export const DEMO_EMAIL_DOMAIN = 'demo.local'
const DEMO_VISITORS = 41_927

/** Impressions for each use, from 7 to 13: some cards make people click more than others. */
const impressionsPerUse = (id: string) => 7 + (Math.abs(hash32(id)) % 7)

/** Splits `total` over `parts` slots, newest first, a little heavier on recent days. */
function spread(total: number, parts: number): number[] {
  const weights = Array.from({ length: parts }, (_, i) => 0.85 ** i)
  const sum = weights.reduce((a, b) => a + b, 0)
  const shares = weights.map((w) => Math.floor((total * w) / sum))
  shares[0]! += total - shares.reduce((a, b) => a + b, 0)
  return shares
}

export async function seedDemo(deps: Pick<Deps, 'db' | 'storage' | 'clock' | 'log'>): Promise<{ prompts: number }> {
  const { db, storage } = deps
  const data = JSON.parse(await readFile(new URL('prompts.json', SEED_DIR), 'utf8')) as SeedFile
  const now = deps.clock().getTime()
  const images = new Map<string, Uint8Array>()
  for (const file of new Set(data.prompts.flatMap((p) => p.images.map((i) => i.file)))) {
    images.set(file, new Uint8Array(await readFile(new URL(`images/${file}.webp`, SEED_DIR))))
  }

  await db.tx(async (q) => {
    const authors = new Map<string, string>()
    for (const c of data.creators) {
      const email = `${c.handle}@${DEMO_EMAIL_DOMAIN}`
      const user = await insertUser(q, {
        sub: devSubject(email),
        email,
        handle: c.handle,
        displayName: c.displayName,
        bio: c.bio,
        links: c.links,
        now: new Date(now - c.joinedHoursAgo * HOUR),
      })
      authors.set(c.handle, user.id)
    }

    for (const p of data.prompts) {
      const publishedAt = new Date(now - p.publishedHoursAgo * HOUR)
      await insertPrompt(q, {
        id: p.id,
        authorId: authors.get(p.handle)!,
        status: 'published',
        title: p.title,
        slug: slugify(p.title),
        type: p.type,
        whatItDoes: p.whatItDoes,
        body: p.body,
        variables: extractVariables(p.body),
        tools: p.tools,
        tags: p.tags,
        videoUrl: p.videoUrl || null,
        sampleOutput: p.sampleOutput || null,
        tips: p.tips || null,
        settings: p.settings || null,
        contentHash: contentHash(p.body),
        now: publishedAt,
        publishedAt,
      })

      for (const [position, image] of p.images.entries()) {
        const bytes = images.get(image.file)!
        const info = readWebpInfo(bytes)!
        const id = newImageId()
        // The demo photos are already card-sized, so one file serves as both sizes.
        const key = `seed/${p.id}/${id}.webp`
        await storage.putPrivate(key, bytes, 'image/webp')
        await insertImage(q, 'prompt', {
          id,
          itemId: p.id,
          position,
          role: image.role,
          alt: image.alt,
          width: info.width,
          height: info.height,
          thumbWidth: info.width,
          thumbHeight: info.height,
          fullKey: key,
          thumbKey: key,
          fullBytes: bytes.length,
          thumbBytes: bytes.length,
          format: 'webp',
          now: publishedAt,
        })
      }

      const [likes, copies, used] = p.stats
      const impressions = used * impressionsPerUse(p.id)
      await ensureStatsRow(q, p.id, publishedAt)
      await q.query(
        'UPDATE prompt_stats SET likes = $2, copies = $3, used = $4, impressions = $5 WHERE prompt_id = $1',
        [p.id, likes, copies, used, impressions],
      )
      // Real like rows, so the daily re-check (likes table → counters) keeps these numbers.
      await q.query(
        `INSERT INTO likes (prompt_id, visitor_id, counted, created_at)
         SELECT $1, gen_random_uuid(), true, $2 FROM generate_series(1, $3)`,
        [p.id, publishedAt, likes],
      )

      // History for Trending: per day over the prompt's life (up to 30 days), per hour for today.
      const days = Math.max(1, Math.min(30, Math.ceil(p.publishedHoursAgo / 24)))
      const daily = [likes, copies, used, impressions].map((total) => spread(total, days))
      for (let d = 0; d < days; d++) {
        await q.query(
          `INSERT INTO prompt_stats_daily (prompt_id, day, likes, copies, used, impressions)
           VALUES ($1, ($2::timestamptz AT TIME ZONE 'UTC')::date, $3, $4, $5, $6)`,
          [p.id, new Date(now - d * DAY), ...daily.map((counter) => counter[d])],
        )
      }
      const hours = Math.max(1, Math.min(24, Math.ceil(p.publishedHoursAgo)))
      const hourly = daily.map((counter) => spread(counter[0]!, hours))
      for (let h = 0; h < hours; h++) {
        await q.query(
          `INSERT INTO prompt_stats_hourly (prompt_id, hour, likes, copies, used, impressions)
           VALUES ($1, date_trunc('hour', $2::timestamptz), $3, $4, $5, $6)`,
          [p.id, new Date(now - h * HOUR), ...hourly.map((counter) => counter[h])],
        )
      }

      await insertOutbox(q, 'publish', p.id)
    }

    // A believable audience for the Visitors counter, as real visitor rows, so the daily re-check (visitors table
    // → counter) keeps the number.
    await q.query(
      `INSERT INTO visitors (id, first_seen, counted, counted_at)
       SELECT gen_random_uuid(), arrived, true, arrived
       FROM (SELECT $1::timestamptz - random() * interval '60 days' AS arrived FROM generate_series(1, $2::int)) AS v`,
      [new Date(now), DEMO_VISITORS],
    )
    await q.query('UPDATE site_stats SET unique_visitors = $1 WHERE id = 1', [DEMO_VISITORS])
  })
  deps.log.info('Demo content loaded', { creators: data.creators.length, prompts: data.prompts.length })
  return { prompts: data.prompts.length }
}
