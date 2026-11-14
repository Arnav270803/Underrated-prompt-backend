export type Row = Record<string, unknown>

export interface QueryResult<T> {
  rows: T[]
  rowCount: number
}

/** Anything that can run SQL: the database itself, or an open transaction. */
export interface Queryable {
  query<T = Row>(text: string, params?: unknown[]): Promise<QueryResult<T>>
  /** Runs a script with several statements and no parameters (migrations). */
  exec(sql: string): Promise<void>
}

export type Isolation = 'read committed' | 'repeatable read'

export interface Db extends Queryable {
  readonly kind: 'pglite' | 'postgres'
  /** Runs `fn` in a transaction: committed if it returns, rolled back if it throws. */
  tx<T>(fn: (q: Queryable) => Promise<T>, options?: { isolation?: Isolation }): Promise<T>
  close(): Promise<void>
}
