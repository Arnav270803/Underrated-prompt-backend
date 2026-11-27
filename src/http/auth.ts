/**
 * Who is signed in.
 *  - In AWS, API Gateway has already checked the Cognito ID token; its claims arrive with the request.
 *  - Locally, the dev sign-in hands out tokens signed with DEV_AUTH_SECRET that carry the same claims.
 */
import type { Context } from 'hono'
import { jwtVerify, SignJWT } from 'jose'
import type { Config } from '../config'
import { sha256Hex } from '../core/hash'
import type { Identity } from '../services/types'

type Claims = Record<string, unknown>
export type Authenticate = (c: Context) => Promise<Identity | null>

const DEV_ISSUER = 'underrated-prompts-dev'

/**
 * Who is an admin. Checked on the server for every admin request (the `admin` middleware in app.ts and
 * `requireAdmin` in every moderation action); hiding the review page in the app is not the protection.
 *
 *  - With an admin list (ADMIN_EMAILS, always set in AWS): a signed-in user whose email is on the list and
 *    verified, compared case-insensitively. Being in the Cognito `admin` group is not enough on its own (the
 *    deploy script keeps the group in step with the list, for the AWS console).
 *  - Without one: in AWS, nobody. Locally, the dev sign-in's "admin" box (the group in the dev token).
 */
export interface AdminRule {
  /** Lowercased admin emails. */
  emails: ReadonlySet<string>
  /** With no admin list, the group that makes someone an admin (local development only), else null. */
  groupFallback: string | null
}

export function adminRule(config: Pick<Config, 'ADMIN_EMAILS' | 'ADMIN_GROUP' | 'AUTH_MODE'>): AdminRule {
  return {
    emails: new Set(config.ADMIN_EMAILS),
    groupFallback: config.AUTH_MODE === 'dev' ? config.ADMIN_GROUP : null,
  }
}

/** Cognito writes `email_verified` as a boolean; API Gateway hands every claim on as text ("true"). */
function isTrue(value: unknown): boolean {
  return value === true || value === 'true'
}

function isAdmin(claims: Claims, email: string, rule: AdminRule): boolean {
  if (rule.emails.size > 0) return isTrue(claims.email_verified) && rule.emails.has(email)
  return rule.groupFallback !== null && parseGroups(claims['cognito:groups']).includes(rule.groupFallback)
}

/** `cognito:groups` is an array in the token, but API Gateway passes arrays on as text like "[admin editors]". */
export function parseGroups(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value !== 'string') return []
  return value
    .replace(/^\[|\]$/g, '')
    .split(/[\s,]+/)
    .filter(Boolean)
}

export function identityFromClaims(claims: Claims, rule: AdminRule): Identity | null {
  // Only ID tokens: they carry the email. Access tokens are refused.
  if (claims.token_use !== undefined && claims.token_use !== 'id') return null
  const sub = typeof claims.sub === 'string' ? claims.sub : ''
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : ''
  if (!sub || !email) return null
  const name = typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : email.split('@')[0]!
  return { sub, email, name, isAdmin: isAdmin(claims, email, rule) }
}

/** Production: the claims API Gateway's JWT authorizer verified. */
export function apiGatewayAuth(rule: AdminRule): Authenticate {
  return async (c) => {
    const env = c.env as { requestContext?: { authorizer?: { jwt?: { claims?: Claims } } } } | undefined
    const claims = env?.requestContext?.authorizer?.jwt?.claims
    return claims ? identityFromClaims(claims, rule) : null
  }
}

/** Local development: tokens from the dev sign-in. */
export function devAuth(secret: string, rule: AdminRule): Authenticate {
  const key = new TextEncoder().encode(secret)
  return async (c) => {
    const token = (c.req.header('authorization') ?? '').match(/^Bearer\s+(\S+)$/i)?.[1]
    if (!token) return null
    try {
      const { payload } = await jwtVerify(token, key, { issuer: DEV_ISSUER, algorithms: ['HS256'] })
      return identityFromClaims(payload, rule)
    } catch {
      return null
    }
  }
}

/** The same email always gets the same account, like signing in with the same Google account. */
export function devSubject(email: string): string {
  return `dev-${sha256Hex(email.trim().toLowerCase()).slice(0, 24)}`
}

export async function signDevToken(
  secret: string,
  user: { email: string; name: string; groups: string[]; emailVerified?: boolean },
  ttlSeconds = 7 * 24 * 3600,
): Promise<string> {
  // Like a Google account's email, the dev sign-in's email counts as verified unless a test says otherwise.
  return new SignJWT({
    email: user.email,
    email_verified: user.emailVerified ?? true,
    name: user.name,
    'cognito:groups': user.groups,
    token_use: 'id',
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(devSubject(user.email))
    .setIssuer(DEV_ISSUER)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(new TextEncoder().encode(secret))
}
