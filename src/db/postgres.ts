import pg from 'pg'
import type { Logger } from '../log'
import type { Db, Queryable, QueryResult } from './types'

// Same value types as the PGlite adapter: bigints as numbers, dates as "YYYY-MM-DD" strings.
pg.types.setTypeParser(20, (value) => Number(value))
pg.types.setTypeParser(1700, (value) => Number(value))
pg.types.setTypeParser(1082, (value) => value)

export interface PostgresOptions {
  connectionString?: string
  host?: string
  port?: number
  database?: string
  user?: string
  /** A fixed password, or a function that returns a fresh one (RDS IAM tokens). */
  password?: string | (() => Promise<string>)
  ssl?: boolean
  /** Lambda handles one request at a time, so one connection per function copy is right. */
  max?: number
  /** Extra settings for every session, e.g. a test schema. */
  searchPath?: string
  statementTimeoutMs?: number
  logger?: Logger
}

function wrapClient(client: pg.PoolClient): Queryable {
  return {
    async query<T>(text: string, params?: unknown[]): Promise<QueryResult<T>> {
      const result = await client.query(text, params)
      return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 }
    },
    async exec(sql: string) {
      await client.query(sql)
    },
  }
}

export function createPostgresDb(options: PostgresOptions): Db {
  const settings = ['-c timezone=UTC']
  if (options.searchPath) settings.push(`-c search_path=${options.searchPath}`)
  if (options.statementTimeoutMs) settings.push(`-c statement_timeout=${options.statementTimeoutMs}`)

  const pool = new pg.Pool({
    connectionString: options.connectionString,
    host: options.host,
    port: options.port,
    database: options.database,
    user: options.user,
    password: options.password,
    ssl: options.ssl ? { rejectUnauthorized: true } : undefined,
    max: options.max ?? 1,
    idleTimeoutMillis: 60_000,
    connectionTimeoutMillis: 10_000,
    options: settings.join(' '),
  })
  // The server closes idle sessions (idle_session_timeout). That must not crash the process; the pool
  // drops the dead connection and opens a new one on the next query.
  pool.on('error', (error) => options.logger?.warn('Idle database connection closed', { error }))

  return {
    kind: 'postgres',
    async query<T>(text: string, params?: unknown[]): Promise<QueryResult<T>> {
      const result = await pool.query(text, params)
      return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 }
    },
    async exec(sql: string) {
      await pool.query(sql)
    },
    async tx(fn, txOptions) {
      const client = await pool.connect()
      try {
        const isolation = txOptions?.isolation ?? 'read committed'
        await client.query(`BEGIN ISOLATION LEVEL ${isolation.toUpperCase()}`)
        const result = await fn(wrapClient(client))
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw error
      } finally {
        client.release()
      }
    },
    close: () => pool.end(),
  }
}
