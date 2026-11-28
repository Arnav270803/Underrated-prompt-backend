/**
 * Database setup and migrations, invoked by the deploy script:
 *   { "action": "bootstrap", "masterUser", "masterPassword" }   one-time role setup (migrations/bootstrap.sql),
 *        run as the master user. The deploy script reads the password with your AWS login and passes it here
 *        once; it isn't logged or stored. Safe to run again.
 *   { "action": "migrate" }   apply new migrations as the `migrator` role (IAM login), then give `app` access
 *   { "action": "status" }    list what has been applied
 *   { "action": "inventory" } read-only: how many prompts are in each state, and each one's ID, type and status
 *        (what the public lists must show: every `published` prompt that is `live`). Nothing private.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadConfig } from '../config'
import { createDb } from '../db'
import { grantAppAccess, migrate } from '../db/migrate'
import { createPostgresDb } from '../db/postgres'
import { promptInventory } from '../db/sql/publishing'
import { createLogger } from '../log'

type MigrateEvent =
  | { action?: 'migrate' | 'status' | 'inventory' }
  | { action: 'bootstrap'; masterUser: string; masterPassword: string }

export async function handler(event: MigrateEvent = {}) {
  const config = loadConfig()
  const log = createLogger(config.LOG_LEVEL, { fn: 'migrate' })

  if (event.action === 'bootstrap') {
    if (!config.DB_HOST || !config.MIGRATIONS_DIR) throw new Error('DB_HOST and MIGRATIONS_DIR are required')
    const master = createPostgresDb({
      host: config.DB_HOST,
      port: config.DB_PORT,
      database: config.DB_NAME,
      user: event.masterUser,
      password: event.masterPassword,
      ssl: true,
      max: 1,
      logger: log,
    })
    try {
      await master.exec(await readFile(join(config.MIGRATIONS_DIR, 'bootstrap.sql'), 'utf8'))
    } finally {
      await master.close()
    }
    log.info('Database roles are set up')
    return { ok: true }
  }

  const db = await createDb(config, log)
  try {
    if (event.action === 'status') {
      // Signing in worked; a brand-new database simply has nothing applied yet.
      const table = await db.query<{ found: boolean }>(`SELECT to_regclass('schema_migrations') IS NOT NULL AS found`)
      if (!table.rows[0]?.found) return { applied: [] }
      const { rows } = await db.query<{ version: string; applied_at: Date }>(
        'SELECT version, applied_at FROM schema_migrations ORDER BY version',
      )
      return { applied: rows.map((r) => ({ version: r.version, appliedAt: r.applied_at.toISOString() })) }
    }
    if (event.action === 'inventory') {
      const prompts = await promptInventory(db)
      const counts: Record<string, number> = {}
      for (const p of prompts) {
        const state = p.status === 'published' && !p.live ? 'published (not live yet)' : p.status
        counts[state] = (counts[state] ?? 0) + 1
      }
      return {
        counts,
        prompts: prompts.map((p) => ({
          id: p.id,
          type: p.type,
          status: p.status,
          live: p.live,
          publishedAt: p.published_at?.toISOString() ?? null,
        })),
      }
    }
    const result = await migrate(db, { dir: config.MIGRATIONS_DIR })
    await grantAppAccess(db)
    log.info('Migrations', { ...result })
    return result
  } finally {
    await db.close()
  }
}
