/**
 * Database setup and migrations, invoked by the deploy script:
 *   { "action": "bootstrap", "masterUser", "masterPassword" }   one-time role setup (migrations/bootstrap.sql),
 *        run as the master user. The deploy script reads the password with your AWS login and passes it here
 *        once; it isn't logged or stored. Safe to run again.
 *   { "action": "migrate" }   apply new migrations as the `migrator` role (IAM login), then give `app` access
 *   { "action": "status" }    list what has been applied
 *   { "action": "inventory" } read-only: how many prompts and skills are in each state, and each one's ID, type and
 *        status (what the public lists must show: every `published` one that is `live`). Nothing private.
 *   { "action": "import", "items" }   posts prompts and skills made by others as the site's own account
 *        (src/services/imports.ts). scripts/import-admin-choice.ts puts them together and sends them here: the database
 *        is reachable from inside the VPC only, and from there GitHub isn't.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadConfig } from '../config'
import { createDb } from '../db'
import { grantAppAccess, migrate } from '../db/migrate'
import { createPostgresDb } from '../db/postgres'
import { type InventoryRow, promptInventory, skillInventory } from '../db/sql/publishing'
import { createLogger } from '../log'
import { importItems, importRequest } from '../services/imports'

type MigrateEvent =
  | { action?: 'migrate' | 'status' | 'inventory' }
  | { action: 'bootstrap'; masterUser: string; masterPassword: string }
  | { action: 'import'; items: unknown }

/** How many are in each state, and what each one is. */
function summarize(rows: InventoryRow[]) {
  const counts: Record<string, number> = {}
  for (const row of rows) {
    const state = row.status === 'published' && !row.live ? 'published (not live yet)' : row.status
    counts[state] = (counts[state] ?? 0) + 1
  }
  const items = rows.map((row) => ({
    id: row.id,
    type: row.type,
    status: row.status,
    live: row.live,
    adminChoice: row.admin_choice,
    publishedAt: row.published_at?.toISOString() ?? null,
  }))
  return { counts, items }
}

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
      const prompts = summarize(await promptInventory(db))
      const skills = summarize(await skillInventory(db))
      return { counts: prompts.counts, prompts: prompts.items, skillCounts: skills.counts, skills: skills.items }
    }
    if (event.action === 'import') {
      const { items } = importRequest.parse({ items: event.items })
      const result = await importItems({ db, clock: () => new Date(), log }, items)
      const outcomes: Record<string, number> = {}
      for (const { outcome } of result.results) outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
      log.info('Import', { account: result.account, ...outcomes })
      return result
    }
    const result = await migrate(db, { dir: config.MIGRATIONS_DIR })
    await grantAppAccess(db)
    log.info('Migrations', { ...result })
    return result
  } finally {
    await db.close()
  }
}
