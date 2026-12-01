/**
 * Signed-in actions: profile, uploads, prompts, skills, admin. API Gateway checks the Cognito token first.
 *
 * It is also invoked directly, with IAM, by `npm run images` (scripts/images.ts): { "action": "images", "command" }. It has
 * what that takes, the database and the uploads. Nothing that comes through the site is ever taken for it.
 */
import { isImagesEvent, runImagesCommand } from '../services/image-commands'
import { createHttpHandler } from './http'

const { http, deps } = await createHttpHandler('api')

export const handler = async (event: Parameters<typeof http>[0], context: Parameters<typeof http>[1]) => {
  if (!isImagesEvent(event)) return http(event, context)
  const reply = await runImagesCommand(deps, event.command)
  deps.log.info('Images command', {
    op: (event.command as { op?: unknown } | null)?.op,
    ...('error' in reply && { refused: reply.error.message }),
  })
  return reply
}
