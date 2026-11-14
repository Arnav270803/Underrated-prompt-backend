/** Error codes the API returns in `{ error: { code, message } }`. The frontend can switch on these. */
export const ERROR_CODES = {
  badRequest: 'bad_request',
  validation: 'validation',
  unauthorized: 'unauthorized',
  forbidden: 'forbidden',
  notFound: 'not_found',
  conflict: 'conflict',
  rateLimited: 'rate_limited',
  payloadTooLarge: 'payload_too_large',
  unknownVisitor: 'unknown_visitor',
  banned: 'banned',
  profileRequired: 'profile_required',
  internal: 'internal',
} as const

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]
