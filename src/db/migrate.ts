import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha256Hex } from '../core/hash'
import type { Db } from './types'

const DEFAULT_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
const FILE = /^(\d{4})_[\w-]+\.sql$/

export interface MigrateResult {
  applied: string[]
  skipped: string[]
}

/**
 * Applies `migrations/NNNN_name.sql` in order, each in its own transaction, and records it.
 * An applied file must never change: the runner refuses to continue if one was edited.
 *
 * `local: true` also creates the pg_trgm extension. On RDS that needs the master user, so it is part of
 * the one-time bootstrap (migrations/bootstrap.sql) instead.
 */
export async function migrate(db: Db, options: { dir?: string; local?: boolean } = {}): Promise<MigrateResult> {
  const dir = options.dir ?? DEFAULT_DIR
  if (options.local) await db.exec('CREATE EXTENSION IF NOT EXISTS pg_trgm')
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version text PRIMARY KEY,
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`)

  const { rows } = await db.query<{ version: string; checksum: string }>(
    'SELECT version, checksum FROM schema_migrations',
  )
  const done = new Map(rows.map((r) => [r.version, r.checksum]))
  const files = (await readdir(dir)).filter((f) => FILE.test(f)).sort()
  const result: MigrateResult = { applied: [], skipped: [] }

  for (const file of files) {
    const sql = await readFile(join(dir, file), 'utf8')
    const checksum = sha256Hex(sql.replace(/\r\n/g, '\n'))
    const previous = done.get(file)
    if (previous) {
      if (previous !== checksum)
        throw new Error(`Migration ${file} was edited after it was applied. Add a new migration instead.`)
      result.skipped.push(file)
      continue
    }
    await db.tx(async (q) => {
      await q.exec(sql)
      await q.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [file, checksum])
    })
    result.applied.push(file)
  }
  return result
}

/**
 * Lets the `app` role read and write everything the migrator owns: existing tables and sequences, and those
 * future migrations create. Run as the migrator after migrating (RDS). Does nothing where there's no `app`
 * role (local databases).
 */
export async function grantAppAccess(db: Db): Promise<void> {
  await db.exec(`DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app') THEN
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app', current_schema());
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO app', current_schema());
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO app', current_schema());
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO app', current_schema());
  END IF;
END
$$`)
}
