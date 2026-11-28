import { randomId } from '../../src/core/ids'
import { migrate } from '../../src/db/migrate'
import { createPgliteDb } from '../../src/db/pglite'
import { createPostgresDb } from '../../src/db/postgres'
import type { Db } from '../../src/db/types'

/**
 * A fresh, migrated database for one test file (`dir`: with these migrations instead of all of them).
 *  - Default: PGlite in memory (nothing to install).
 *  - With TEST_DATABASE_URL set: a real PostgreSQL server, in a throwaway schema that is dropped afterwards.
 */
export async function createTestDb(options: { dir?: string } = {}): Promise<Db> {
  const url = process.env.TEST_DATABASE_URL
  if (!url) {
    const db = await createPgliteDb()
    await migrate(db, { local: true, dir: options.dir })
    return db
  }

  const schema = `t_${randomId(12).toLowerCase()}`
  const setup = createPostgresDb({ connectionString: url, max: 1 })
  await setup.exec(`CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE SCHEMA ${schema}`)
  await setup.close()

  const db = createPostgresDb({ connectionString: url, max: 20, searchPath: `${schema},public` })
  await migrate(db, { dir: options.dir })
  return {
    ...db,
    async close() {
      await db.exec(`DROP SCHEMA ${schema} CASCADE`)
      await db.close()
    },
  }
}

export const usingRealPostgres = Boolean(process.env.TEST_DATABASE_URL)
