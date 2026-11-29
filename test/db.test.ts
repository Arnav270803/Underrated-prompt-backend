import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrate } from '../src/db/migrate'
import { countTallies } from '../src/db/sql/publishing'
import type { Db } from '../src/db/types'
import { createTestDb } from './helpers/db'

let db: Db

beforeAll(async () => {
  db = await createTestDb()
})
afterAll(async () => {
  await db.close()
})

describe('migrations', () => {
  it('applied every table', async () => {
    const { rows } = await db.query<{ name: string }>(
      `SELECT table_name AS name FROM information_schema.tables
       WHERE table_schema = current_schema() ORDER BY 1`,
    )
    const names = rows.map((r) => r.name)
    for (const table of [
      'users',
      'prompts',
      'prompt_images',
      'uploads',
      'likes',
      'tallies',
      'tally_batches',
      'seen_today',
      'counted_today',
      'prompt_stats',
      'prompt_stats_hourly',
      'prompt_stats_daily',
      'visitors',
      'presence',
      'site_stats',
      'rate_counters',
      'reports',
      'admin_log',
      'outbox',
      'published_files',
      'prompt_related',
      'app_state',
      'schema_migrations',
    ]) {
      expect(names).toContain(table)
    }
  })

  it('is safe to run again', async () => {
    const result = await migrate(db)
    expect(result.applied).toEqual([])
    expect(result.skipped.length).toBeGreaterThan(0)
  })

  it('holds a new prompt for review unless the insert says otherwise', async () => {
    const { rows: users } = await db.query<{ id: string }>(
      `INSERT INTO users (cognito_sub, email, handle, display_name)
       VALUES ('sub-defaults', 'defaults@example.com', 'defaults', 'Defaults') RETURNING id`,
    )
    await db.query(
      `INSERT INTO prompts (id, author_id, title, slug, type, what_it_does, body, content_hash)
       VALUES ('Defaults01', $1, 'Title', 'title', 'image', 'Does a thing', 'The prompt text', 'hash-defaults')`,
      [users[0]!.id],
    )
    const { rows } = await db.query<{ status: string; live_at: Date | null }>(
      `SELECT status, live_at FROM prompts WHERE id = 'Defaults01'`,
    )
    expect(rows[0]).toEqual({ status: 'pending', live_at: null })
  })

  it('0004 turns the views and copies counted so far into uses, and the code before it still works', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'up-migrations-'))
    const all = new URL('../migrations/', import.meta.url)
    for (const file of (await readdir(all)).filter((name) => /^000[123]_/.test(name))) {
      await copyFile(new URL(file, all), join(dir, file))
    }
    const old = await createTestDb({ dir })
    try {
      // A site from before: one prompt with views and copies, one nobody looked at.
      await old.query(
        `INSERT INTO users (id, cognito_sub, email, handle, display_name)
         VALUES ('00000000-0000-4000-8000-000000000001', 'sub-old', 'old@example.com', 'old', 'Old')`,
      )
      for (const id of ['Viewed0001', 'Copied0001', 'Quiet00001']) {
        await old.query(
          `INSERT INTO prompts (id, author_id, status, title, slug, type, what_it_does, body, content_hash)
           VALUES ($1, '00000000-0000-4000-8000-000000000001', 'published', 'Title', 'title', 'image', 'x', 'y', $1)`,
          [id],
        )
      }
      await old.query(
        `INSERT INTO prompt_stats (prompt_id, likes, copies, views)
         VALUES ('Viewed0001', 4, 3, 10), ('Copied0001', 0, 7, 2), ('Quiet00001', 0, 0, 0)`,
      )
      for (const [table, at] of [
        ['prompt_stats_hourly', "hour, likes, copies, views) VALUES ('Viewed0001', '2026-11-14T10:00:00Z'"],
        ['prompt_stats_daily', "day, likes, copies, views) VALUES ('Viewed0001', '2026-11-14'"],
      ]) {
        await old.query(`INSERT INTO ${table} (prompt_id, ${at}, 4, 3, 10)`)
      }

      const { applied } = await migrate(old)
      expect(applied[0]).toBe('0004_impressions_and_used.sql')
      const { rows } = await old.query<{ prompt_id: string; used: number; impressions: number; likes: number }>(
        'SELECT prompt_id, used, impressions, likes FROM prompt_stats ORDER BY prompt_id',
      )
      expect(rows).toEqual([
        { prompt_id: 'Copied0001', used: 7, impressions: 0, likes: 0 },
        { prompt_id: 'Quiet00001', used: 0, impressions: 0, likes: 0 },
        { prompt_id: 'Viewed0001', used: 10, impressions: 0, likes: 4 },
      ])
      for (const table of ['prompt_stats_hourly', 'prompt_stats_daily']) {
        const history = await old.query(`SELECT used, impressions FROM ${table}`)
        expect(history.rows, table).toEqual([{ used: 10, impressions: 0 }])
      }

      // While a deploy is on, the previous code goes on writing views, and counting them, for a few minutes.
      await old.query(
        `INSERT INTO seen_today (day, kind, visitor_id, prompt_id)
         VALUES ('2026-11-14', 'view', '00000000-0000-4000-8000-000000000002', 'Quiet00001')`,
      )
      await old.query(
        `INSERT INTO tallies (prompt_id, kind, delta, created_at) VALUES ('Quiet00001', 'view', 1, '2026-11-14T10:00:00Z')`,
      )
      await old.query(
        `INSERT INTO prompt_stats (prompt_id, likes, copies, views, updated_at) VALUES ('Quiet00001', 0, 0, 1, now())
         ON CONFLICT (prompt_id) DO UPDATE SET views = prompt_stats.views + EXCLUDED.views`,
      )
      // A view the new code finds waiting is a use.
      expect((await countTallies(old, new Date('2026-11-14T10:05:00Z'))).tallies).toBe(1)
      const quiet = await old.query(`SELECT used, views FROM prompt_stats WHERE prompt_id = 'Quiet00001'`)
      expect(quiet.rows).toEqual([{ used: 1, views: 1 }])
    } finally {
      await old.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('0005 gives nobody a picture, and the code before it still works', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'up-migrations-'))
    const all = new URL('../migrations/', import.meta.url)
    for (const file of (await readdir(all)).filter((name) => /^000[1234]_/.test(name))) {
      await copyFile(new URL(file, all), join(dir, file))
    }
    const old = await createTestDb({ dir })
    const insert = (handle: string) =>
      old.query(
        `INSERT INTO users (cognito_sub, email, handle, display_name, bio, links, created_at, updated_at)
         VALUES ($1, $1 || '@example.com', $1, 'Old', '', '{}', now(), now())`,
        [handle],
      )
    try {
      await insert('before')
      expect((await migrate(old)).applied).toEqual(['0005_avatars.sql'])
      // What the previous code goes on doing while a deploy is on.
      await insert('meanwhile')
      await old.query(`UPDATE users SET bio = 'Edited' WHERE handle = 'before'`)
      const { rows } = await old.query('SELECT handle, bio, avatar, avatar_live, avatar_at FROM users ORDER BY handle')
      const none = { avatar: null, avatar_live: null, avatar_at: null }
      expect(rows).toEqual([
        { handle: 'before', bio: 'Edited', ...none },
        { handle: 'meanwhile', bio: '', ...none },
      ])
      // Only a plain file name: never a path.
      for (const name of ['../k7Qp2xRm4T.webp', 'k7Qp2xRm4T.svg', 'k7Qp2xRm4T.webp/x', 'incoming.webp', '']) {
        await expect(old.query('UPDATE users SET avatar = $1', [name]), name).rejects.toThrow(/check constraint/)
      }
      await old.query(`UPDATE users SET avatar = 'k7Qp2xRm4T.webp', avatar_live = 'Zz00000000.jpg'`)
    } finally {
      await old.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses a migration that was edited after it ran', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'up-migrations-'))
    try {
      const original = await readFile(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8')
      await writeFile(join(dir, '0001_init.sql'), `${original}\n-- edited`)
      await expect(migrate(db, { dir })).rejects.toThrow(/was edited/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('adapter', () => {
  it('returns numbers for bigints and plain strings for dates', async () => {
    const { rows } = await db.query<{ n: number; d: string }>(`SELECT 41928::bigint AS n, DATE '2026-11-14' AS d`)
    expect(rows[0]).toEqual({ n: 41928, d: '2026-11-14' })
  })

  it('runs sessions in UTC', async () => {
    const { rows } = await db.query<{ tz: string }>(`SELECT current_setting('TimeZone') AS tz`)
    expect(rows[0]?.tz).toBe('UTC')
  })

  it('rolls back a failed transaction', async () => {
    await expect(
      db.tx(async (q) => {
        await q.query(`INSERT INTO app_state (key, value) VALUES ('rollback-test', '{}')`)
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    const { rowCount } = await db.query(`SELECT 1 FROM app_state WHERE key = 'rollback-test'`)
    expect(rowCount).toBe(0)
  })

  it('keeps concurrent transactions apart', async () => {
    await db.query(`INSERT INTO app_state (key, value) VALUES ('counter', '0')`)
    await Promise.all(
      Array.from({ length: 20 }, () =>
        db.tx(async (q) => {
          await q.query(`UPDATE app_state SET value = to_jsonb((value::text)::int + 1) WHERE key = 'counter'`)
        }),
      ),
    )
    const { rows } = await db.query<{ value: number }>(`SELECT value FROM app_state WHERE key = 'counter'`)
    expect(rows[0]?.value).toBe(20)
  })

  it('has trigram similarity for the originality check', async () => {
    const { rows } = await db.query<{ s: number }>(
      `SELECT similarity('golden hour portrait', 'golden hour portraits') AS s`,
    )
    expect(rows[0]?.s).toBeGreaterThan(0.7)
  })
})
