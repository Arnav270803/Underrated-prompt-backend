import type { Queryable } from '../types'

/**
 * Adds to a rate-limit counter and returns the new total. Keys carry their time window
 * (e.g. "lk:m:<visitor>:2026-11-14T13:05"), so a new window is simply a new key.
 */
export async function bumpCounter(q: Queryable, key: string, expiresAt: Date, by = 1): Promise<number> {
  const { rows } = await q.query<{ count: number }>(
    `INSERT INTO rate_counters (key, count, expires_at) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET count = rate_counters.count + EXCLUDED.count
     RETURNING count`,
    [key, by, expiresAt],
  )
  return rows[0]?.count ?? by
}

export async function deleteExpiredCounters(q: Queryable, now: Date): Promise<number> {
  const { rowCount } = await q.query('DELETE FROM rate_counters WHERE expires_at < $1', [now])
  return rowCount
}
