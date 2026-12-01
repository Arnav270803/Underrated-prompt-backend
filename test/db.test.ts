import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrate } from '../src/db/migrate'
import { findVisitor, getSiteStats, insertVisitor, markInTotal } from '../src/db/sql/engagement'
import { countTallies, reconcileVisitors } from '../src/db/sql/publishing'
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
      'skills',
      'skill_stats',
      'skill_images',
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
      expect((await migrate(old)).applied[0]).toBe('0005_avatars.sql')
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

  it('0006 starts the Visitors total again, keeps the old one as it was, and the code before it still works', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'up-migrations-'))
    const all = new URL('../migrations/', import.meta.url)
    for (const file of (await readdir(all)).filter((name) => /^000[12345]_/.test(name))) {
      await copyFile(new URL(file, all), join(dir, file))
    }
    const old = await createTestDb({ dir })
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`
    try {
      // A site from before: three browsers that were counted, one that wasn't, and a total that had run away.
      await old.query(
        `INSERT INTO visitors (id, first_seen, counted) VALUES
           ($1, '2026-11-20T10:00:00Z', true), ($2, '2026-11-21T10:00:00Z', true),
           ($3, '2026-11-22T10:00:00Z', true), ($4, '2026-11-23T10:00:00Z', false)`,
        [id(1), id(2), id(3), id(4)],
      )
      await old.query('UPDATE site_stats SET visitors = 12, live = 3')

      expect((await migrate(old)).applied[0]).toBe('0006_unique_visitors.sql')
      const site = async () => (await old.query('SELECT visitors, unique_visitors, live FROM site_stats')).rows[0]
      expect(await site()).toEqual({ visitors: 12, unique_visitors: 0, live: 3 })
      expect((await getSiteStats(old)).visitors).toBe(0)
      const { rows } = await old.query<{ n: number; counted: number; in_total: number }>(
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE counted)::int AS counted,
                count(counted_at)::int AS in_total FROM visitors`,
      )
      expect(rows[0]).toEqual({ n: 4, counted: 3, in_total: 0 })
      // Right from the start: nothing to correct.
      expect(await reconcileVisitors(old)).toBe(false)

      // While a deploy is on, the previous code goes on registering browsers, its own way, and counting them.
      await old.query('INSERT INTO visitors (id, first_seen, counted) VALUES ($1, now(), false)', [id(5)])
      await old.query('UPDATE visitors SET counted = true WHERE id = $1', [id(5)])
      await old.query(`INSERT INTO tallies (prompt_id, kind, delta, created_at) VALUES (NULL, 'visitor', 1, now())`)
      await old.query(
        `UPDATE site_stats SET visitors = (SELECT count(*) FROM visitors WHERE counted) WHERE id = 1 AND visitors <> 5`,
      )
      // A visitor tally the new code finds waiting goes, and adds to neither total: that browser comes back.
      expect((await countTallies(old, new Date())).tallies).toBe(1)
      expect((await old.query('SELECT 1 FROM tallies')).rowCount).toBe(0)
      expect(await site()).toEqual({ visitors: 4, unique_visitors: 0, live: 3 })
      expect(await findVisitor(old, id(5))).toEqual({ counted: true, in_total: false })
      expect(await markInTotal(old, id(5), new Date())).toBe(true)
      expect(await markInTotal(old, id(5), new Date())).toBe(false)

      // Only a browser that counts can be in the total.
      await expect(old.query('UPDATE visitors SET counted_at = now() WHERE id = $1', [id(4)])).rejects.toThrow(
        /check constraint/,
      )
      expect(await markInTotal(old, id(4), new Date())).toBe(true)
      expect(await findVisitor(old, id(4))).toEqual({ counted: true, in_total: true })
      // One row per ID, whatever happens.
      await expect(old.query('INSERT INTO visitors (id, first_seen) VALUES ($1, now())', [id(1)])).rejects.toThrow(
        /unique constraint/,
      )
      expect(await insertVisitor(old, id(1), { counted: true, now: new Date() })).toBe(false)
    } finally {
      await old.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('0007 credits nobody, picks nothing, and the code before it still works', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'up-migrations-'))
    const all = new URL('../migrations/', import.meta.url)
    for (const file of (await readdir(all)).filter((name) => /^000[1-6]_/.test(name))) {
      await copyFile(new URL(file, all), join(dir, file))
    }
    const old = await createTestDb({ dir })
    const insert = (id: string) =>
      old.query(
        `INSERT INTO prompts (id, author_id, status, title, slug, type, what_it_does, body, content_hash)
         VALUES ($1, (SELECT id FROM users), 'published', 'Title', 'title', 'image', 'Does a thing', 'Text', $1)`,
        [id],
      )
    try {
      await old.query(
        `INSERT INTO users (cognito_sub, email, handle, display_name) VALUES ('s', 's@example.com', 'old', 'Old')`,
      )
      await insert('Before0001')
      expect((await migrate(old)).applied[0]).toBe('0007_credits_choice_skills.sql')
      // What the previous code goes on doing while a deploy is on.
      await insert('Meanwhile1')
      await old.query(
        `INSERT INTO outbox (kind, ref) VALUES ('publish', 'Meanwhile1'), ('unpublish', 'x'), ('author', 'y')`,
      )
      const { rows } = await old.query(
        `SELECT id, admin_choice, credit_authors, credit_source_url, credit_license, credit_license_url, credit_changes,
                credit_notice, import_key, import_hash FROM prompts ORDER BY id`,
      )
      const none = {
        admin_choice: false,
        credit_authors: null,
        credit_source_url: null,
        credit_license: null,
        credit_license_url: null,
        credit_changes: null,
        credit_notice: null,
        import_key: null,
        import_hash: null,
      }
      expect(rows).toEqual([
        { id: 'Before0001', ...none },
        { id: 'Meanwhile1', ...none },
      ])

      // The two new kinds of change, and no others.
      await old.query(`INSERT INTO outbox (kind, ref) VALUES ('skill', 'a'), ('unskill', 'b')`)
      await expect(old.query(`INSERT INTO outbox (kind, ref) VALUES ('other', 'c')`)).rejects.toThrow(
        /check constraint/,
      )
      // Links are links, and one source makes one row.
      await expect(old.query(`UPDATE prompts SET credit_source_url = 'javascript:alert(1)'`)).rejects.toThrow(
        /check constraint/,
      )
      await expect(old.query(`UPDATE prompts SET credit_authors = '"me"'`)).rejects.toThrow(/check constraint/)
      await old.query(`UPDATE prompts SET import_key = 'one' WHERE id = 'Before0001'`)
      await expect(old.query(`UPDATE prompts SET import_key = 'one' WHERE id = 'Meanwhile1'`)).rejects.toThrow(
        /unique constraint/,
      )
      // A new skill waits, like a new prompt.
      await old.query(
        `INSERT INTO skills (id, author_id, name, slug, type, what_it_does, body)
         VALUES ('Skill00001', (SELECT id FROM users), 'one', 'one', 'fun', 'Does a thing', 'Text')`,
      )
      const skill = await old.query('SELECT status, admin_choice, install, caveats, live_at FROM skills')
      expect(skill.rows).toEqual([{ status: 'pending', admin_choice: false, install: [], caveats: [], live_at: null }])
    } finally {
      await old.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('0008 gives nothing images, changes no row, and the code before it still works', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'up-migrations-'))
    const all = new URL('../migrations/', import.meta.url)
    for (const file of (await readdir(all)).filter((name) => /^000[1-7]_/.test(name))) {
      await copyFile(new URL(file, all), join(dir, file))
    }
    const old = await createTestDb({ dir })
    /** As the previous code inserts an image. */
    const insertImage = (id: string) =>
      old.query(
        `INSERT INTO prompt_images (id, prompt_id, position, role, alt, width, height, thumb_width, thumb_height,
                                    full_key, thumb_key, full_bytes, thumb_bytes, created_at, format)
         VALUES ($1, 'Prompt0001', 0, 'result', 'alt', 1200, 900, 640, 480, 'uploads/u/x/full.webp',
                 'uploads/u/x/thumb.webp', 10, 5, now(), 'webp')`,
        [id],
      )
    const everything = async () => {
      const prompts = await old.query('SELECT * FROM prompts ORDER BY id')
      const skills = await old.query('SELECT * FROM skills ORDER BY id')
      const images = await old.query('SELECT * FROM prompt_images ORDER BY id')
      return { prompts: prompts.rows, skills: skills.rows, images: images.rows }
    }
    try {
      await old.query(
        `INSERT INTO users (cognito_sub, email, handle, display_name) VALUES ('s', 's@example.com', 'old', 'Old')`,
      )
      await old.query(
        `INSERT INTO prompts (id, author_id, status, title, slug, type, what_it_does, body, content_hash)
         VALUES ('Prompt0001', (SELECT id FROM users), 'published', 'Title', 'title', 'image', 'x', 'y', 'h')`,
      )
      const insertSkill = (id: string) =>
        old.query(
          `INSERT INTO skills (id, author_id, status, admin_choice, name, slug, type, what_it_does, body, install,
                               caveats, import_key, created_at, updated_at, published_at)
           VALUES ($1, (SELECT id FROM users), 'published', true, 'one', 'one', 'fun', 'x', 'y', '[]'::jsonb, '{}', $1,
                   now(), now(), now())`,
          [id],
        )
      await insertSkill('Skill00001')
      await insertImage('Image00001')
      const before = await everything()
      expect((await migrate(old)).applied[0]).toBe('0008_item_images.sql')
      // Every row is as it was, with the new columns empty.
      const after = await everything()
      expect(after).toEqual({
        prompts: before.prompts,
        skills: before.skills.map((row) => ({ ...row, reject_reason: null })),
        images: before.images.map((row) => ({ ...row, source_hash: null })),
      })
      expect((await old.query('SELECT 1 FROM skill_images')).rowCount).toBe(0)

      // What the previous code goes on doing while a deploy is on.
      await insertImage('Image00002')
      await insertSkill('Skill00002')
      const cards = await old.query(
        `SELECT p.id, COALESCE((SELECT json_agg(json_build_object('id', i.id) ORDER BY i.position, i.id)
                                FROM prompt_images i WHERE i.prompt_id = p.id), '[]'::json) AS images FROM prompts p`,
      )
      expect(cards.rows).toEqual([{ id: 'Prompt0001', images: [{ id: 'Image00001' }, { id: 'Image00002' }] }])
      await old.query(`UPDATE skills SET status = 'removed', removed_by = 'admin' WHERE id = 'Skill00002'`)

      // A skill's images are like a prompt's, and go with it.
      const add = (id: string, role = 'result', format = 'webp') =>
        old.query(
          `INSERT INTO skill_images (id, skill_id, position, role, width, height, thumb_width, thumb_height, full_key,
                                     thumb_key, full_bytes, thumb_bytes, format)
           VALUES ($1, 'Skill00001', 0, $2, 1, 1, 1, 1, 'a', 'b', 1, 1, $3)`,
          [id, role, format],
        )
      await add('Image00003')
      for (const bad of [() => add('Image00004', 'cover'), () => add('Image00005', 'result', 'png')]) {
        await expect(bad()).rejects.toThrow(/check constraint/)
      }
      await expect(old.query(`UPDATE skill_images SET skill_id = 'Nothing001'`)).rejects.toThrow(/foreign key/)
      await old.query(`DELETE FROM skills WHERE id = 'Skill00001'`)
      expect((await old.query('SELECT 1 FROM skill_images')).rowCount).toBe(0)
    } finally {
      await old.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('0009 deletes nothing, and the code before it still works', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'up-migrations-'))
    const all = new URL('../migrations/', import.meta.url)
    for (const file of (await readdir(all)).filter((name) => /^000[1-8]_/.test(name))) {
      await copyFile(new URL(file, all), join(dir, file))
    }
    const old = await createTestDb({ dir })
    const everything = async () => {
      const tables = ['users', 'prompts', 'skills', 'prompt_images', 'likes', 'prompt_stats', 'outbox', 'site_stats']
      return Promise.all(tables.map(async (table) => (await old.query(`SELECT * FROM ${table}`)).rows))
    }
    try {
      await old.query(
        `INSERT INTO users (cognito_sub, email, handle, display_name) VALUES ('s', 's@example.com', 'old', 'Old')`,
      )
      const insert = (id: string) =>
        old.query(
          `INSERT INTO prompts (id, author_id, status, title, slug, type, what_it_does, body, content_hash)
           VALUES ($1, (SELECT id FROM users), 'published', 'Title', 'title', 'image', 'x', 'y', $1)`,
          [id],
        )
      await insert('Prompt0001')
      await insert('Prompt0002')
      await old.query(`INSERT INTO prompt_stats (prompt_id, likes) VALUES ('Prompt0001', 3)`)
      const before = await everything()
      expect((await migrate(old)).applied[0]).toBe('0009_deleted_items.sql')
      expect(await everything()).toEqual(before)
      expect((await old.query('SELECT 1 FROM deleted_items')).rowCount).toBe(0)

      // What the previous code goes on doing while a deploy is on: an author's deletion marked the row.
      await old.query(`UPDATE prompts SET status = 'removed', removed_by = 'author' WHERE id = 'Prompt0001'`)
      await old.query(`INSERT INTO outbox (kind, ref) VALUES ('unpublish', 'Prompt0001')`)

      // One line for each, of the two kinds, by the two who may. The same import key may be deleted more than once.
      const add = (id: string, kind = 'prompt', by = 'author') =>
        old.query(
          `INSERT INTO deleted_items (id, kind, deleted_by, import_key, deleted_at) VALUES ($1, $2, $3, 'key', now())`,
          [id, kind, by],
        )
      await add('Deleted001')
      await add('Deleted002', 'skill', 'admin')
      await add('Deleted003')
      await expect(add('Deleted001')).rejects.toThrow(/unique constraint/)
      for (const bad of [() => add('Deleted004', 'user'), () => add('Deleted005', 'prompt', 'nobody')]) {
        await expect(bad()).rejects.toThrow(/check constraint/)
      }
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
