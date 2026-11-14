/**
 * Who is signed in.
 *  - In AWS, API Gateway has already checked the Cognito ID token; its claims arrive with the request.
 *  - Locally, the dev sign-in hands out tokens signed with DEV_AUTH_SECRET that carry the same claims.
 */
import type { Context } from 'hono'
import { jwtVerify, SignJWT } from 'jose'
import { sha256Hex } from '../core/hash'
import type { Identity } from '../services/types'

type Claims = Record<string, unknown>
export type Authenticate = (c: Context) => Promise<Identity | null>

const DEV_ISSUER = 'underrated-prompts-dev'

/** `cognito:groups` is an array in the token, but API Gateway passes arrays on as text like "[admin editors]". */
export function parseGroups(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value !== 'string') return []
  return value
    .replace(/^\[|\]$/g, '')
    .split(/[\s,]+/)
    .filter(Boolean)
}

export function identityFromClaims(claims: Claims, adminGroup: string): Identity | null {
  // Only ID tokens: they carry the email. Access tokens are refused.
  if (claims.token_use !== undefined && claims.token_use !== 'id') return null
  const sub = typeof claims.sub === 'string' ? claims.sub : ''
  const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : ''
  if (!sub || !email) return null
  const name = typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : email.split('@')[0]!
  return { sub, email, name, isAdmin: parseGroups(claims['cognito:groups']).includes(adminGroup) }
}

/** Production: the claims API Gateway's JWT authorizer verified. */
export function apiGatewayAuth(adminGroup: string): Authenticate {
  return async (c) => {
    const env = c.env as { requestContext?: { authorizer?: { jwt?: { claims?: Claims } } } } | undefined
    const claims = env?.requestContext?.authorizer?.jwt?.claims
    return claims ? identityFromClaims(claims, adminGroup) : null
  }
}

/** Local development: tokens from the dev sign-in. */
export function devAuth(secret: string, adminGroup: string): Authenticate {
  const key = new TextEncoder().encode(secret)
  return async (c) => {
    const token = (c.req.header('authorization') ?? '').match(/^Bearer\s+(\S+)$/i)?.[1]
    if (!token) return null
    try {
      const { payload } = await jwtVerify(token, key, { issuer: DEV_ISSUER, algorithms: ['HS256'] })
      return identityFromClaims(payload, adminGroup)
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
  user: { email: string; name: string; groups: string[] },
  ttlSeconds = 7 * 24 * 3600,
): Promise<string> {
  return new SignJWT({ email: user.email, name: user.name, 'cognito:groups': user.groups, token_use: 'id' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(devSubject(user.email))
    .setIssuer(DEV_ISSUER)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(new TextEncoder().encode(secret))
}
