/** What the admin sets on published prompts and skills: the Admin choice flag, and who made them. */
import type { CurationInput } from '../../contract/schemas'
import type { Queryable } from '../types'
import { creditAssignments, creditValues } from './credits'

export type CuratedTable = 'prompts' | 'skills'

/** Their titles: a skill has a name. */
const TITLE: Record<CuratedTable, string> = { prompts: 'title', skills: 'name' }

/**
 * Published ones, newest first: those that are an Admin choice or credited, or (searching) those with these words in
 * their title, or this ID.
 */
export async function curatedIds(q: Queryable, table: CuratedTable, search: string, limit: number): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    `SELECT id FROM ${table}
     WHERE status = 'published'
       AND CASE WHEN $1 = '' THEN admin_choice OR credit_authors IS NOT NULL
                ELSE position(lower($1) IN lower(${TITLE[table]})) > 0 OR id = $1 END
     ORDER BY published_at DESC, id
     LIMIT $2`,
    [search, limit],
  )
  return rows.map((r) => r.id)
}

/** Changes what is given and leaves the rest. False: there is no published one with this ID. */
export async function setCuration(
  q: Queryable,
  table: CuratedTable,
  id: string,
  { adminChoice, credit }: CurationInput,
  now: Date,
): Promise<boolean> {
  const values: unknown[] = [id, now]
  let changes = 'updated_at = $2'
  if (adminChoice !== undefined) {
    values.push(adminChoice)
    changes += `, admin_choice = $${values.length}`
  }
  if (credit !== undefined) {
    changes += `, ${creditAssignments(values.length + 1)}`
    values.push(...creditValues(credit))
  }
  const { rowCount } = await q.query(`UPDATE ${table} SET ${changes} WHERE id = $1 AND status = 'published'`, values)
  return rowCount > 0
}
