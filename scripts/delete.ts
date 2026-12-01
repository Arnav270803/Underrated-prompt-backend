/**
 * Deletes for good something that the site's own account posted: what an import brought, say. Nobody can sign in as that
 * account; on the site, an admin can delete it (docs/RUNBOOK.md, "Deleting a prompt or a skill").
 *
 *   npm run delete -- --kind prompt|skill --id <id> [--title "Its exact title"]
 *     --aws [--stage prod]    production, through the api Lambda. Uses the AWS CLI profile "underrated", and only the
 *                             confirmed account
 *     --server <url>          a running local backend (http://localhost:8787)
 *
 * It says what the ID belongs to, and deletes it once its title has been typed (or given with --title).
 */
import { createInterface } from 'node:readline/promises'
import { ITEM_KINDS, type ItemKind } from '../src/contract/catalog'
import type { DeleteCommand, DeleteRefused, DeleteReply } from '../src/services/delete-command'
import { apiFunctionOf, invokeLambda, profile, stackNames, verifyAccount } from './aws-cli'
import { idOf } from './images/plan'

const args = process.argv.slice(2)
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}

function stop(message: string): never {
  console.log(message)
  process.exit(1)
}

/* ---------------------------------------------------------------- where it goes */

type Ask = (command: DeleteCommand) => Promise<unknown>

function localServer(url: string): Ask {
  if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(url)) stop('--server is for a local backend only')
  return async (command) => {
    const response = await fetch(`${url.replace(/\/$/, '')}/dev/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(command),
    })
    if (!response.ok) throw new Error(`The backend answered ${response.status}: ${await response.text()}`)
    return response.json()
  }
}

function aws(stage: string): Ask {
  const identity = verifyAccount()
  const { app } = stackNames(stage)
  const lambda = apiFunctionOf(app) ?? stop(`No api Lambda in stack ${app}. Deploy the backend first.`)
  console.log(`AWS account ${identity.Account}, profile "${profile}", Lambda ${lambda}`)
  return async (command) => {
    const reply = invokeLambda(lambda, { action: 'delete', command })
    if (!reply.ok) throw new Error(`The api Lambda failed: ${reply.body}`)
    return JSON.parse(reply.body)
  }
}

/* ---------------------------------------------------------------- what was asked for */

const kind = flag('kind') as ItemKind
if (!ITEM_KINDS.includes(kind)) stop('--kind is prompt or skill')
const id = idOf(flag('id') ?? '') ?? stop('--id is missing (the last 10 characters of its address)')
const server = flag('server')
if (Boolean(server) === args.includes('--aws')) stop('Where? --aws, or --server <url>')
const ask = server ? localServer(server) : aws(flag('stage') ?? 'prod')

async function send(command: DeleteCommand): Promise<DeleteReply> {
  const reply = (await ask(command)) as DeleteReply | DeleteRefused
  return 'error' in reply ? stop(reply.error.message) : reply
}

async function titleTyped(): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question('Type its title to delete it for good: ')
  rl.close()
  return answer.trim()
}

const { item } = await send({ kind, id })
console.log(`${item.id}  ${item.kind}  ${item.title}  (${item.status})`)
const title = flag('title') ?? (await titleTyped())
if (title !== item.title) stop('That is not what it is called. Nothing was deleted.')
await send({ kind, id, title })
console.log('Deleted. It is off the site within a minute or two.')
