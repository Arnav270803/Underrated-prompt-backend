/**
 * The site's own account. It posts what the admin picked from elsewhere, with credit to whoever made it.
 *
 * Nobody can sign in as it: its subject isn't one a sign-in can have (Cognito's are UUIDs, the dev sign-in's start with
 * "dev-"), its address can't receive mail, and its handle is reserved (RESERVED_HANDLES). Only the import posts as it,
 * from the command line: locally to the local database, in AWS through the migrate Lambda.
 */

import { insertOutbox } from '../db/sql/publishing'
import type { UserRow } from '../db/sql/users'
import { findUserByHandle, findUserBySub, insertUser, updateUserProfile } from '../db/sql/users'
import type { Queryable } from '../db/types'

export const OFFICIAL_ACCOUNT = {
  sub: 'site:underrated',
  email: 'official@underrated-prompts.invalid',
  handle: 'underrated',
  displayName: 'Underrated Prompts',
  bio: "The site's own account. It posts prompts and skills picked from open-source projects, with credit to whoever made them.",
  links: [] as string[],
} as const

/** The account, created the first time and kept in step with the above. */
export async function ensureOfficialAccount(q: Queryable, now: Date): Promise<UserRow> {
  const { sub, email, handle, displayName, bio } = OFFICIAL_ACCOUNT
  const links = [...OFFICIAL_ACCOUNT.links]
  const existing = await findUserBySub(q, sub)
  if (!existing) {
    // Reserved from the start, so this can't happen; if it does, posting as whoever has it would be worse than failing.
    if (await findUserByHandle(q, handle)) throw new Error(`@${handle} belongs to another account`)
    return insertUser(q, { sub, email, handle, displayName, bio, links, now })
  }
  if (existing.handle === handle && existing.display_name === displayName && existing.bio === bio) return existing
  const updated = await updateUserProfile(q, existing.id, {
    handle,
    displayName,
    bio,
    links,
    handleChangedAt: existing.handle_changed_at,
    now,
  })
  await insertOutbox(q, 'author', existing.id, { oldHandle: existing.handle, cards: true })
  return updated
}
