/**
 * `npm run db:migrate`: applies migrations to the database the environment points at
 * (PGlite in .data/pglite by default, or DB_MODE=postgres with DATABASE_URL for Docker PostgreSQL).
 */
import { loadConfig } from '../config'
import { createDb } from '../db'
import { migrate } from '../db/migrate'
import { createLogger } from '../log'

const config = loadConfig({ PGLITE_DIR: '.data/pglite', ...process.env })
const log = createLogger(config.LOG_LEVEL, {}, { pretty: true })
const db = await createDb(config, log)
try {
  // Locally the runner may create the pg_trgm extension itself (on RDS that's the one-time bootstrap).
  const result = await migrate(db, { local: !config.DB_HOST })
  log.info('Migrations done', { applied: result.applied.join(', ') || 'none', alreadyApplied: result.skipped.length })
} finally {
  await db.close()
}
