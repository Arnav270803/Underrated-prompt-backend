import { ERROR_CODES, type ErrorCode } from '../contract/errors'

/** An error the API turns into `{ error: { code, message, fields? } }` with an HTTP status. */
export class AppError extends Error {
  readonly status: number
  readonly code: ErrorCode
  readonly fields?: Record<string, string>

  constructor(status: number, code: ErrorCode, message: string, fields?: Record<string, string>) {
    super(message)
    this.name = 'AppError'
    this.status = status
    this.code = code
    this.fields = fields
  }
}

export const fail = {
  badRequest: (message: string) => new AppError(400, ERROR_CODES.badRequest, message),
  validation: (fields: Record<string, string>, message = 'Some fields need fixing.') =>
    new AppError(400, ERROR_CODES.validation, message, fields),
  unauthorized: (message = 'Sign in first.') => new AppError(401, ERROR_CODES.unauthorized, message),
  forbidden: (message = "You can't do that.") => new AppError(403, ERROR_CODES.forbidden, message),
  notFound: (message = 'Not found.') => new AppError(404, ERROR_CODES.notFound, message),
  conflict: (message: string, fields?: Record<string, string>) =>
    new AppError(409, ERROR_CODES.conflict, message, fields),
  rateLimited: (message = 'Slow down a little and try again.') => new AppError(429, ERROR_CODES.rateLimited, message),
  unknownVisitor: () =>
    new AppError(403, ERROR_CODES.unknownVisitor, 'This browser has not checked in yet. Reload and try again.'),
  banned: () => new AppError(403, ERROR_CODES.banned, 'Your account can no longer share prompts.'),
  profileRequired: () => new AppError(403, ERROR_CODES.profileRequired, 'Create your profile first.'),
}

/** PostgreSQL gave up one of two transactions that were waiting for each other; it can simply be tried again. */
export function isDeadlock(error: unknown): boolean {
  return Boolean(error) && typeof error === 'object' && (error as { code?: unknown }).code === '40P01'
}

/** PostgreSQL unique-violation, from either driver. */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as { code?: unknown; constraint?: unknown; message?: unknown }
  if (e.code !== '23505') return false
  if (!constraint) return true
  return e.constraint === constraint || (typeof e.message === 'string' && e.message.includes(constraint))
}
