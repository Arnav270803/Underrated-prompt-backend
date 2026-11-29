/**
 * The RDS setup, emulated on PGlite: a master user that is *not* a superuser (like RDS's) runs
 * migrations/bootstrap.sql, the migrator runs every migration, and the app role ends up able to read and
 * write the tables, and nothing more. Roles are server-wide, so this runs on PGlite only.
 */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { grantAppAccess, migrate } from '../src/db/migrate'
import { createPgliteDb } from '../src/db/pglite'
import { addToVisitors, getSiteStats } from '../src/db/sql/engagement'
import { reconcileVisitors } from '../src/db/sql/publishing'
import type { Db } from '../src/db/types'
import { usingRealPostgres } from './helpers/db'

let db: Db
const bootstrap = () => readFile(new URL('../migrations/bootstrap.sql', import.meta.url), 'utf8')

beforeAll(async () => {
  db = await createPgliteDb()
  // What RDS gives you: a master role with CREATEROLE that owns the database, and an rds_iam role it can grant.
  await db.exec(`
    CREATE ROLE rds_iam;
    CREATE ROLE rdsmaster WITH LOGIN CREATEROLE;
    GRANT rds_iam TO rdsmaster WITH ADMIN OPTION;
    DO $$ BEGIN EXECUTE format('ALTER DATABASE %I OWNER TO rdsmaster', current_database()); END $$;
  `)
})
afterAll(async () => {
  await db?.close()
})

it.skipIf(usingRealPostgres)(
  'sets up the roles as a non-superuser master, twice, then the app role works',
  async () => {
    const sql = await bootstrap()
    await db.exec('SET ROLE rdsmaster')
    await db.exec(sql)
    await db.exec(sql) // safe to run again
    await db.exec('RESET ROLE')

    const { rows: roles } = await db.query<{ rolname: string; iam: boolean }>(
      `SELECT r.rolname, pg_has_role(r.rolname, 'rds_iam', 'MEMBER') AS iam
     FROM pg_roles r WHERE r.rolname IN ('migrator', 'app') ORDER BY 1`,
    )
    expect(roles).toEqual([
      { rolname: 'app', iam: true },
      { rolname: 'migrator', iam: true },
    ])

    // The migrator creates every table, then gives the app role access.
    await db.exec('SET ROLE migrator')
    const result = await migrate(db)
    expect(result.applied.length).toBeGreaterThan(0)
    await grantAppAccess(db)
    await db.exec('RESET ROLE')

    await db.exec('SET ROLE app')
    await db.query(`INSERT INTO tallies (prompt_id, kind, delta, created_at) VALUES (NULL, 'visitor', 1, now())`)
    const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM tallies')
    expect(rows[0]!.n).toBe(1)
    // A new visitor: the columns migration 0006 added to tables the app role already had.
    await db.query(
      'INSERT INTO visitors (id, first_seen, counted, counted_at) VALUES (gen_random_uuid(), now(), true, now())',
    )
    await addToVisitors(db)
    expect((await getSiteStats(db)).visitors).toBe(1)
    expect(await reconcileVisitors(db)).toBe(false)
    await expect(db.exec('CREATE TABLE sneaky (id int)')).rejects.toThrow(/permission denied/)
    await db.exec('RESET ROLE')

    // A later migration's tables are covered too (default privileges, set by the migrator).
    await db.exec('SET ROLE migrator')
    await db.exec('CREATE TABLE later_table (id int)')
    await db.exec('SET ROLE app')
    await db.query('INSERT INTO later_table VALUES (1)')
    await db.exec('RESET ROLE')
  },
)
