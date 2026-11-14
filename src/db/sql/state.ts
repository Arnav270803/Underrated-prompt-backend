import type { Queryable } from '../types'

export async function getState<T>(q: Queryable, key: string): Promise<T | null> {
  const { rows } = await q.query<{ value: T }>('SELECT value FROM app_state WHERE key = $1', [key])
  return rows[0]?.value ?? null
}

export async function setState(q: Queryable, key: string, value: unknown, now = new Date()): Promise<void> {
  await q.query(
    `INSERT INTO app_state (key, value, updated_at) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [key, JSON.stringify(value), now],
  )
}

/**
 * A lease so only one publisher run works at a time (Lambda's concurrency cap does the same in AWS;
 * this also covers local runs and a manual trigger overlapping the schedule).
 */
export async function acquireLease(
  q: Queryable,
  name: string,
  owner: string,
  now: Date,
  seconds: number,
): Promise<boolean> {
  const until = new Date(now.getTime() + seconds * 1000).toISOString()
  const { rowCount } = await q.query(
    `INSERT INTO app_state (key, value, updated_at) VALUES ($1, jsonb_build_object('owner', $2::text, 'until', $3::text), $4)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
     WHERE (app_state.value->>'until')::timestamptz < $4 OR app_state.value->>'owner' = $2::text`,
    [`lease:${name}`, owner, until, now],
  )
  return rowCount > 0
}

export async function releaseLease(q: Queryable, name: string, owner: string): Promise<void> {
  await q.query(`DELETE FROM app_state WHERE key = $1 AND value->>'owner' = $2`, [`lease:${name}`, owner])
}
