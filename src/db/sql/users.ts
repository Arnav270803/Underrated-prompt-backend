import type { Queryable } from '../types'

export interface UserRow {
  id: string
  cognito_sub: string
  email: string
  handle: string
  display_name: string
  bio: string
  links: string[]
  handle_changed_at: Date | null
  banned_at: Date | null
  ban_reason: string | null
  /** The picture they chose, and the one the public files show (the publisher puts it out): a file name, or null. */
  avatar: string | null
  avatar_live: string | null
  avatar_at: Date | null
  created_at: Date
}

export async function findUserBySub(q: Queryable, sub: string): Promise<UserRow | null> {
  const { rows } = await q.query<UserRow>('SELECT * FROM users WHERE cognito_sub = $1', [sub])
  return rows[0] ?? null
}

export async function findUserByHandle(q: Queryable, handle: string): Promise<UserRow | null> {
  const { rows } = await q.query<UserRow>('SELECT * FROM users WHERE handle = $1', [handle.toLowerCase()])
  return rows[0] ?? null
}

export async function insertUser(
  q: Queryable,
  user: { sub: string; email: string; handle: string; displayName: string; bio: string; links: string[]; now: Date },
): Promise<UserRow> {
  const { rows } = await q.query<UserRow>(
    `INSERT INTO users (cognito_sub, email, handle, display_name, bio, links, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
     RETURNING *`,
    [user.sub, user.email, user.handle, user.displayName, user.bio, user.links, user.now],
  )
  return rows[0]!
}

export async function updateUserProfile(
  q: Queryable,
  id: string,
  profile: {
    handle: string
    displayName: string
    bio: string
    links: string[]
    handleChangedAt: Date | null
    now: Date
  },
): Promise<UserRow> {
  const { rows } = await q.query<UserRow>(
    `UPDATE users
     SET handle = $2, display_name = $3, bio = $4, links = $5, handle_changed_at = $6, updated_at = $7
     WHERE id = $1
     RETURNING *`,
    [id, profile.handle, profile.displayName, profile.bio, profile.links, profile.handleChangedAt, profile.now],
  )
  return rows[0]!
}

/**
 * Sets a creator's picture (or, with null, takes it away). Returns the row as it is now and the picture it had before,
 * which is read and replaced in one go: two changes at once can't both think they replaced the same one.
 */
export async function setUserAvatar(
  q: Queryable,
  id: string,
  avatar: string | null,
  now: Date,
): Promise<{ user: UserRow; before: string | null }> {
  const { rows } = await q.query<UserRow & { avatar_before: string | null }>(
    `UPDATE users SET avatar = $2, avatar_at = $3, updated_at = $3 WHERE id = $1
     RETURNING users.*, old.avatar AS avatar_before`,
    [id, avatar, now],
  )
  const { avatar_before, ...user } = rows[0]!
  return { user, before: avatar_before }
}

/** The publisher has put this picture out (null: taken it down), so public files may show it. */
export async function markAvatarLive(q: Queryable, id: string, avatar: string | null): Promise<void> {
  await q.query('UPDATE users SET avatar_live = $2 WHERE id = $1', [id, avatar])
}

/** Creators with a picture, newest first (for the admin: pictures go up without a review). */
export async function usersWithAvatar(q: Queryable, limit: number): Promise<UserRow[]> {
  const { rows } = await q.query<UserRow>(
    'SELECT * FROM users WHERE avatar IS NOT NULL ORDER BY avatar_at DESC, id LIMIT $1',
    [limit],
  )
  return rows
}

export async function setUserBan(
  q: Queryable,
  handle: string,
  ban: { at: Date; reason: string } | null,
): Promise<UserRow | null> {
  const { rows } = await q.query<UserRow>(
    `UPDATE users SET banned_at = $2, ban_reason = $3 WHERE handle = $1 RETURNING *`,
    [handle.toLowerCase(), ban?.at ?? null, ban ? ban.reason : null],
  )
  return rows[0] ?? null
}

/** What a creator has published: prompts and skills. */
export async function countPublishedByAuthor(q: Queryable, authorId: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>(
    `SELECT ((SELECT count(*) FROM prompts WHERE author_id = $1 AND status = 'published')
             + (SELECT count(*) FROM skills WHERE author_id = $1 AND status = 'published'))::int AS n`,
    [authorId],
  )
  return rows[0]?.n ?? 0
}
