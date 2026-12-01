/**
 * What `npm run delete` (scripts/delete.ts) asks for: deleting for good something that the site's own account posted (what
 * an import brought, say), in that account's name. Nobody can sign in as it. (On the site, an admin can.)
 *
 * In AWS the `api` Lambda answers, invoked directly with IAM, never through the site (src/lambda/api.ts); locally the dev
 * server does. Other than that it is the site's Delete button: the same service, and what others posted is refused.
 */
import { z } from 'zod'
import { ITEM_KINDS, type ItemKind, type PromptStatus } from '../contract/catalog'
import { promptIdSchema } from '../contract/schemas'
import { AppError, fail } from '../core/errors'
import { lockItem } from '../db/sql/deletion'
import { createDeletionService } from './deletion'
import { OFFICIAL_ACCOUNT } from './official'
import type { Deps, Identity } from './types'

const deleteCommand = z.object({
  kind: z.enum(ITEM_KINDS),
  id: promptIdSchema,
  /** What it is called, to be sure that it is the one that was meant. Without it the reply says what it is, and that is all. */
  title: z.string().optional(),
})
export type DeleteCommand = z.input<typeof deleteCommand>

export interface DeleteReply {
  item: { kind: ItemKind; id: string; title: string; status: PromptStatus }
  deleted: boolean
}
export interface DeleteRefused {
  error: { code: string; message: string }
}

/** No admin: it may delete what it posted, as anybody may. */
const SITE: Identity = {
  sub: OFFICIAL_ACCOUNT.sub,
  email: OFFICIAL_ACCOUNT.email,
  name: OFFICIAL_ACCOUNT.displayName,
  isAdmin: false,
}

/** What the `api` Lambda takes for this: API Gateway's events always have a requestContext, and these never do. */
export function isDeleteEvent(event: unknown): event is { action: 'delete'; command: unknown } {
  if (typeof event !== 'object' || event === null || 'requestContext' in event) return false
  return (event as { action?: unknown }).action === 'delete'
}

async function run(deps: Deps, { kind, id, title }: z.output<typeof deleteCommand>): Promise<DeleteReply> {
  const found = await deps.db.tx((q) => lockItem(q, kind, id))
  if (!found) throw fail.notFound(`No ${kind} has the ID ${id}.`)
  if (found.handle !== OFFICIAL_ACCOUNT.handle) {
    throw fail.forbidden(
      `@${found.handle} posted it. Only what @${OFFICIAL_ACCOUNT.handle} posted can be deleted here.`,
    )
  }
  const item = { kind, id, title: found.title, status: found.status }
  if (title === undefined) return { item, deleted: false }
  if (title !== found.title) throw fail.conflict(`It is called “${found.title}”. Nothing was deleted.`)
  await createDeletionService(deps).remove(SITE, kind, id)
  return { item, deleted: true }
}

/** Runs one. What is wrong with it is a reply, too; anything else that fails is thrown. */
export async function runDeleteCommand(deps: Deps, input: unknown): Promise<DeleteReply | DeleteRefused> {
  const parsed = deleteCommand.safeParse(input)
  if (!parsed.success) {
    const [issue] = parsed.error.issues
    const message = issue ? `${issue.path.join('.') || 'command'}: ${issue.message}` : 'Invalid'
    return { error: { code: 'validation', message } }
  }
  try {
    return await run(deps, parsed.data)
  } catch (error) {
    if (!(error instanceof AppError)) throw error
    return { error: { code: error.code, message: error.message } }
  }
}
