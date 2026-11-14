/**
 * Applies database migrations as the `migrator` role (IAM login). Invoked by the deploy script:
 *   { "action": "migrate" }   apply new migrations (the default)
 *   { "action": "status" }    list what has been applied
 * The one-time role setup (migrations/bootstrap.sql) is run by hand as the master user; see docs/RUNBOOK.md.
 */
import { loadConfig } from '../config'
import { createDb } from '../db'
import { migrate } from '../db/migrate'
import { createLogger } from '../log'

export async function handler(event?: { action?: 'migrate' | 'status' }) {
  const config = loadConfig()
  const log = createLogger(config.LOG_LEVEL, { fn: 'migrate' })
  const db = await createDb(config, log)
  try {
    if (event?.action === 'status') {
      const { rows } = await db.query<{ version: string; applied_at: Date }>(
        'SELECT version, applied_at FROM schema_migrations ORDER BY version',
      )
      return { applied: rows.map((r) => ({ version: r.version, appliedAt: r.applied_at.toISOString() })) }
    }
    const result = await migrate(db, { dir: config.MIGRATIONS_DIR })
    log.info('Migrations', { ...result })
    return result
  } finally {
    await db.close()
  }
}
