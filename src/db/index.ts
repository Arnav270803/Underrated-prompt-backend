import type { Config } from '../config'
import type { Logger } from '../log'
import { createPostgresDb } from './postgres'
import type { Db } from './types'

export type { Db, Isolation, Queryable, QueryResult, Row } from './types'

/** Opens the database the config points at: PGlite locally, PostgreSQL (Docker or RDS) otherwise. */
export async function createDb(config: Config, logger?: Logger): Promise<Db> {
  if (config.DB_MODE === 'pglite') {
    const { createPgliteDb } = await import('./pglite')
    return createPgliteDb({ dataDir: config.PGLITE_DIR || undefined })
  }

  if (config.DATABASE_URL) {
    return createPostgresDb({
      connectionString: config.DATABASE_URL,
      max: config.DB_POOL_MAX,
      statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
      logger,
    })
  }

  if (!config.DB_HOST) throw new Error('DB_HOST or DATABASE_URL is required when DB_MODE=postgres')

  let password: string | (() => Promise<string>) | undefined
  if (config.DB_IAM_AUTH) {
    // A 15-minute login token signed with the Lambda's own role: no password stored anywhere.
    const { Signer } = await import('@aws-sdk/rds-signer')
    const signer = new Signer({
      hostname: config.DB_HOST,
      port: config.DB_PORT,
      username: config.DB_USER,
      region: config.AWS_REGION,
    })
    password = () => signer.getAuthToken()
  }

  return createPostgresDb({
    host: config.DB_HOST,
    port: config.DB_PORT,
    database: config.DB_NAME,
    user: config.DB_USER,
    password,
    ssl: true,
    max: config.DB_POOL_MAX,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
    logger,
  })
}
