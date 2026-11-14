import { fail } from '../core/errors'
import { findUserBySub, type UserRow } from '../db/sql/users'
import type { Queryable } from '../db/types'
import type { Identity } from './types'

/** The signed-in creator's account, or an error if they haven't created a profile yet. */
export async function requireProfile(q: Queryable, identity: Identity): Promise<UserRow> {
  const user = await findUserBySub(q, identity.sub)
  if (!user) throw fail.profileRequired()
  return user
}

/** Same, and they must not be banned (for creating content). */
export async function requireActiveCreator(q: Queryable, identity: Identity): Promise<UserRow> {
  const user = await requireProfile(q, identity)
  if (user.banned_at) throw fail.banned()
  return user
}

export function requireAdmin(identity: Identity): void {
  if (!identity.isAdmin) throw fail.forbidden('Only admins can do that.')
}
