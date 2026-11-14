/** Signed-in actions: profile, uploads, prompts, admin. API Gateway checks the Cognito token first. */
import { createHttpHandler } from './http'

export const handler = await createHttpHandler('api')
