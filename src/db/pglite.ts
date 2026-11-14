import { mkdir } from 'node:fs/promises'
import type { Db, Isolation, Queryable, QueryResult } from './types'

/**
 * PGlite is a real PostgreSQL compiled to WebAssembly. It has a single session, so this adapter runs one
 * statement or transaction at a time: a transaction holds the lock until it commits, which gives the same
 * guarantees as separate connections would (nothing leaks in or out of an open transaction).
 */
class Mutex {
  #tail: Promise<void> = Promise.resolve()

  run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.#tail
    let release!: () => void
    this.#tail = new Promise<void>((resolve) => {
      release = resolve
    })
    return previous.then(fn).finally(release)
  }
}

interface PgliteLike {
  query<T>(text: string, params?: unknown[]): Promise<{ rows: T[]; affectedRows?: number }>
  exec(sql: string): Promise<unknown>
}

function wrap(target: PgliteLike): Queryable {
  return {
    async query<T>(text: string, params?: unknown[]): Promise<QueryResult<T>> {
      const result = await target.query<T>(text, params)
      // node-postgres counts the rows a SELECT returned; PGlite reports 0 affected rows for it.
      return { rows: result.rows, rowCount: Math.max(result.affectedRows ?? 0, result.rows.length) }
    },
    async exec(sql: string) {
      await target.exec(sql)
    },
  }
}

const INT8 = 20
const DATE = 1082
const NUMERIC = 1700

export async function createPgliteDb(options: { dataDir?: string } = {}): Promise<Db> {
  // PGlite creates only the last folder of the path itself.
  if (options.dataDir) await mkdir(options.dataDir, { recursive: true })
  const { PGlite } = await import('@electric-sql/pglite')
  const { pg_trgm } = await import('@electric-sql/pglite/contrib/pg_trgm')
  const pg = await PGlite.create({
    dataDir: options.dataDir,
    extensions: { pg_trgm },
    // Same value types as the node-postgres adapter: bigints as numbers, dates as "YYYY-MM-DD" strings.
    parsers: {
      [INT8]: (value: string) => Number(value),
      [NUMERIC]: (value: string) => Number(value),
      [DATE]: (value: string) => value,
    },
  })
  await pg.exec("SET TIME ZONE 'UTC'")
  const mutex = new Mutex()
  const direct = wrap(pg as unknown as PgliteLike)

  return {
    kind: 'pglite',
    query: (text, params) => mutex.run(() => direct.query(text, params)),
    exec: (sql) => mutex.run(() => direct.exec(sql)),
    tx: (fn, txOptions) =>
      mutex.run(() =>
        pg.transaction(async (tx) => {
          const q = wrap(tx as unknown as PgliteLike)
          const isolation: Isolation = txOptions?.isolation ?? 'read committed'
          if (isolation !== 'read committed')
            await q.query(`SET TRANSACTION ISOLATION LEVEL ${isolation.toUpperCase()}`)
          return fn(q)
        }),
      ),
    close: async () => {
      await mutex.run(() => pg.close())
    },
  }
}
