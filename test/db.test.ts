import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrate } from '../src/db/migrate'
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
      'seen_today',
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
