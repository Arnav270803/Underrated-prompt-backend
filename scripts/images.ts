/**
 * Example images of published prompts and skills, from the command line (docs/RUNBOOK.md, "Example images").
 *
 *   npm run images -- list [--missing] [--kind prompt|skill]        everything published, and how many images it has
 *   npm run images -- show --id <id>                                one item's images, with their IDs
 *   npm run images -- add --id <id> --file a.png [--alt "What it shows"] [--file b.jpg …]
 *   npm run images -- set --id <id> --file a.png …                  these and no others
 *   npm run images -- replace --id <id> --image <image id> --file a.png
 *   npm run images -- order --id <id> --image <image id> …          those first, in this order (the first is the cover)
 *   npm run images -- alt --id <id> --image <image id> --alt "What it shows"
 *   npm run images -- remove --id <id> --image <image id> … | --all
 *   npm run images -- bulk --dir <folder> | --manifest <file.json> [--set]      many items at once
 *
 * Where: the local database (.data/pglite, or DATABASE_URL; stop `npm run dev` first, only one process can open PGlite),
 *   --server <url>               a running local backend (http://localhost:8787), or
 *   --aws [--stage prod]         production, through the api Lambda. Uses the AWS CLI profile "underrated", and only the
 *                                confirmed account. It asks before it changes anything (--yes: it doesn't)
 *   --dry-run                    reads and checks everything, says what it would do, changes nothing
 *
 * At most 4 images per item. Files are JPEG, PNG, WebP or AVIF; both sizes are made here (scripts/images/prepare.ts), and
 * the server checks them as it checks every upload. Running something again is safe: a file an item has already isn't
 * added a second time.
 */
import { createInterface } from 'node:readline/promises'
import { loadConfig } from '../src/config'
import { IMAGE_ROLES, type ImageRole, ITEM_KINDS } from '../src/contract/catalog'
import { CONTENT_LIMITS } from '../src/contract/limits'
import { createDb } from '../src/db'
import { migrate } from '../src/db/migrate'
import { createLogger } from '../src/log'
import {
  type ImagesCommand,
  type ImagesListed,
  type ImagesRefused,
  type ImagesShown,
  runImagesCommand,
} from '../src/services/image-commands'
import { createStorage } from '../src/storage'
import { awsJson, invokeLambda, profile, stackNames, stackOutputs, verifyAccount } from './aws-cli'
import {
  type FileInput,
  fromFolder,
  fromManifest,
  idOf,
  type Job,
  type Plan,
  planAdd,
  planAlt,
  planOrder,
  planRemove,
  planReplace,
  planSet,
} from './images/plan'
import { hashOfImage, prepare } from './images/prepare'

const args = process.argv.slice(2)
const command = args[0] ?? ''
const all = (name: string) => args.flatMap((arg, i) => (arg === `--${name}` && args[i + 1] ? [args[i + 1]!] : []))
const flag = (name: string) => all(name)[0]
const has = (name: string) => args.includes(`--${name}`)

/** The migration that everything here needs. */
const MIGRATION = '0008_item_images.sql'

const USAGE =
  'Usage: npm run images -- list | show | add | set | replace | order | alt | remove | bulk   (see docs/RUNBOOK.md, "Example images")'

function stop(message: string): never {
  console.log(message)
  process.exit(1)
}

/* ---------------------------------------------------------------- where it goes */

/** Takes a command wherever it goes, and brings back the reply. */
type Ask = (command: ImagesCommand) => Promise<unknown>

interface Target {
  ask: Ask
  close: () => Promise<void>
}

/** Sends a command. What the other side refuses is thrown. */
async function send<T>(ask: Ask, command: ImagesCommand): Promise<T> {
  const reply = await ask(command)
  const refused = (reply as ImagesRefused | null)?.error
  if (refused) throw new Error(refused.message)
  return reply as T
}

async function localDatabase(): Promise<Target> {
  const config = loadConfig({ PGLITE_DIR: '.data/pglite', ...process.env })
  if (config.DB_HOST) throw new Error('DB_HOST is set: use --aws for AWS')
  const log = createLogger('warn', {}, { pretty: true })
  const db = await createDb(config, log)
  await migrate(db, { local: true })
  const deps = { db, storage: await createStorage(config), config, clock: () => new Date(), log }
  return { ask: (input) => runImagesCommand(deps, input), close: () => db.close() }
}

function localServer(url: string): Target {
  if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(url))
    throw new Error('--server is for a local backend only')
  return {
    ask: async (input) => {
      const response = await fetch(`${url.replace(/\/$/, '')}/dev/images`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      })
      if (!response.ok) throw new Error(`The backend answered ${response.status}: ${await response.text()}`)
      return response.json()
    },
    close: async () => undefined,
  }
}

/** The api Lambda, among what the app stack made. */
function apiFunctionOf(stack: string): string | undefined {
  const resources: Array<{ LogicalResourceId: string; PhysicalResourceId: string; ResourceType: string }> =
    awsJson(['cloudformation', 'list-stack-resources', '--stack-name', stack]).StackResourceSummaries ?? []
  return resources.find(
    ({ ResourceType, LogicalResourceId }) =>
      ResourceType === 'AWS::Lambda::Function' && /^ApiFunction[0-9A-F]{8}$/.test(LogicalResourceId),
  )?.PhysicalResourceId
}

function aws(stage: string): Target {
  const identity = verifyAccount()
  const names = stackNames(stage)
  const migrateFunction = stackOutputs(names.data).MigrateFunctionName
  if (!migrateFunction) throw new Error(`Stack ${names.data} not found. Deploy the backend first.`)
  const status = invokeLambda(migrateFunction, { action: 'status' })
  if (!status.ok) throw new Error(`Could not ask the migrate Lambda: ${status.body}`)
  if (!status.body.includes(MIGRATION)) {
    throw new Error(`${MIGRATION} isn't applied yet. Deploy the backend first (docs/RUNBOOK.md, "Routine deploys").`)
  }
  const apiFunction = apiFunctionOf(names.app)
  if (!apiFunction) throw new Error(`No api Lambda in stack ${names.app}. Deploy the backend first.`)
  console.log(`AWS account ${identity.Account}, profile "${profile}", Lambda ${apiFunction}`)
  return {
    ask: async (input) => {
      const reply = invokeLambda(apiFunction, { action: 'images', command: input })
      if (!reply.ok) throw new Error(`The api Lambda failed: ${reply.body}`)
      return JSON.parse(reply.body)
    },
    close: async () => undefined,
  }
}

async function confirm(question: string): Promise<boolean> {
  if (has('yes')) return true
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(`${question} Type "yes" to continue: `)
  rl.close()
  return answer.trim().toLowerCase() === 'yes'
}

/* ---------------------------------------------------------------- what was asked for */

/** `--file`, each with the `--alt` and `--role` that follow it. */
function filesGiven(): FileInput[] {
  const files: FileInput[] = []
  args.forEach((arg, i) => {
    const value = args[i + 1] ?? ''
    const last = files.at(-1)
    if (arg === '--file') files.push({ path: value, alt: '', role: 'result' })
    else if (arg === '--alt' && last) last.alt = value
    else if (arg === '--role' && last) {
      if (!(IMAGE_ROLES as readonly string[]).includes(value)) stop(`--role is ${IMAGE_ROLES.join(' or ')}`)
      last.role = value as ImageRole
    }
  })
  return files
}

function idGiven(): string {
  const value = flag('id')
  if (!value) stop(`--id is missing (a prompt's or a skill's: the last 10 characters of its address)\n${USAGE}`)
  return idOf(value) ?? stop(`"${value}" is not an ID (the last 10 characters of an address)`)
}

const imagesGiven = () => {
  const ids = all('image')
  return ids.length ? ids : stop('--image is missing (the ID of one of its images: see "show")')
}

type Hashed = FileInput & { hash: string }
type MakePlan = (current: ImagesShown['images'], files: Hashed[]) => Plan

/** What to do with whom. `problems`: files that go nowhere. */
interface Given {
  jobs: Job[]
  makePlan: MakePlan
  problems: string[]
}

async function jobsGiven(): Promise<Given> {
  const one = (makePlan: MakePlan, files: FileInput[] = []): Given => ({
    jobs: [{ id: idGiven(), files }],
    makePlan,
    problems: [],
  })
  const files = filesGiven()
  const needFiles = () => (files.length ? files : stop('--file is missing'))
  switch (command) {
    case 'add':
      return one(planAdd, needFiles())
    case 'set':
      return one(planSet, needFiles())
    case 'replace': {
      const [imageId] = imagesGiven()
      if (needFiles().length > 1) stop('replace takes one --file')
      return one((current, [file]) => planReplace(current, imageId!, file!), files)
    }
    case 'order': {
      const ids = imagesGiven()
      return one((current) => planOrder(current, ids))
    }
    case 'alt': {
      const [imageId] = imagesGiven()
      const alt = flag('alt') ?? stop('--alt is missing')
      return one((current) => planAlt(current, imageId!, alt))
    }
    case 'remove': {
      const ids = has('all') ? null : imagesGiven()
      return one((current) => planRemove(current, ids ?? current.map(({ id }) => id)))
    }
    case 'bulk': {
      const dir = flag('dir')
      const manifest = flag('manifest')
      if (!dir === !manifest) stop('bulk takes a --dir or a --manifest')
      const path = dir ?? manifest!
      const { jobs, problems } = await withFile(path, dir ? fromFolder : fromManifest)
      return { jobs, problems, makePlan: has('set') ? planSet : planAdd }
    }
    default:
      return stop(USAGE)
  }
}

/* ---------------------------------------------------------------- doing it */

const addressOf = ({ kind, slug, id }: ImagesShown['item']) => `/${kind === 'skill' ? 'skills' : 'p'}/${slug}-${id}`
const many = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

function print({ item, images }: ImagesShown) {
  console.log(`${item.id}  ${item.kind}  ${item.title}  ${addressOf(item)}`)
  for (const [i, image] of images.entries()) {
    const where = image.url ?? 'not on the site yet'
    console.log(
      `  ${i + 1}. ${image.id}  ${image.width} × ${image.height}  ${image.role}  ${where}  ${image.alt || '(no description)'}`,
    )
  }
  if (!images.length) console.log('  no images')
}

interface Planned {
  shown: ImagesShown
  plan: Plan
}

/** Something done with a file; what goes wrong names it. */
async function withFile<T>(path: string, work: (path: string) => Promise<T>): Promise<T> {
  try {
    return await work(path)
  } catch (error) {
    throw new Error(`${path}: ${reason(error)}`)
  }
}

/** Looks at every file and at the item. Nothing is changed. */
async function look(ask: Ask, { id, files }: Job, makePlan: MakePlan): Promise<Planned> {
  const hashed: Hashed[] = []
  for (const file of files) hashed.push({ ...file, hash: await withFile(file.path, hashOfImage) })
  const shown = await send<ImagesShown>(ask, { op: 'show', id })
  return { shown, plan: makePlan(shown.images, hashed) }
}

/** The rest of what could go wrong with the new files. */
async function tryOut({ plan }: Planned): Promise<void> {
  for (const next of plan.next) if ('file' in next) await withFile(next.file.path, prepare)
}

/** Uploads what is new, then changes the images, all at once. */
async function carryOut(ask: Ask, { shown, plan }: Planned): Promise<ImagesShown> {
  const images: Extract<ImagesCommand, { op: 'set' }>['images'] = []
  for (const next of plan.next) {
    if ('imageId' in next) {
      images.push(next)
      continue
    }
    const { path, hash, role, alt } = next.file
    const { contentType, full, thumb } = await withFile(path, prepare)
    const { uploadId } = await send<{ uploadId: string }>(ask, {
      op: 'upload',
      contentType,
      full: full.toString('base64'),
      thumb: thumb.toString('base64'),
    })
    images.push({ uploadId, role, alt, sourceHash: hash })
  }
  return send(ask, { op: 'set', id: shown.item.id, images, before: shown.images.map((image) => image.id) })
}

async function change({ ask }: Target, { jobs, makePlan, problems }: Given, inAws: boolean): Promise<boolean> {
  for (const problem of problems) console.log(`  skipped  ${problem}`)
  const planned: Planned[] = []
  let failed = problems.length
  let unchanged = 0
  for (const job of jobs) {
    try {
      const one = await look(ask, job, makePlan)
      const { shown, plan } = one
      if (has('dry-run')) await tryOut(one)
      const label = `${shown.item.id}  ${shown.item.title}`
      if (plan.unchanged) {
        unchanged++
        console.log(`  as it is ${label}: ${many(shown.images.length, 'image')}`)
      } else {
        planned.push(one)
        console.log(`  to do    ${label}: ${plan.added} to add, ${plan.removed} to remove, ${plan.next.length} then`)
      }
    } catch (error) {
      failed++
      console.log(`  FAILED   ${job.id}: ${reason(error)}`)
    }
  }
  if (has('dry-run')) {
    console.log(
      `Dry run, nothing was changed: ${planned.length} to change, ${unchanged} as they are, ${failed} failed.`,
    )
    return failed === 0
  }
  if (
    planned.length &&
    inAws &&
    !(await confirm(`Change the images of ${many(planned.length, 'item')} IN PRODUCTION?`))
  )
    stop('Nothing was changed.')

  let changed = 0
  for (const one of planned) {
    const label = `${one.shown.item.id}  ${one.shown.item.title}`
    try {
      const now = await carryOut(ask, one)
      changed++
      console.log(`  done     ${label}: ${many(now.images.length, 'image')}`)
      if (jobs.length === 1) print(now)
    } catch (error) {
      failed++
      console.log(`  FAILED   ${label}: ${reason(error)}`)
    }
  }
  console.log(`${changed} changed, ${unchanged} as they were, ${failed} failed.`)
  if (changed) console.log('The publisher puts it on the site on its next run (within a minute or two).')
  if (failed) console.log('Running this again is safe.')
  return failed === 0
}

if (!command || command.startsWith('--')) stop(USAGE)
const kind = flag('kind')
if (kind && !(ITEM_KINDS as readonly string[]).includes(kind)) stop(`--kind is ${ITEM_KINDS.join(' or ')}`)
const inAws = has('aws')
const server = flag('server')

// Whatever is wrong with what was asked for is said before anything is opened.
const id = command === 'show' ? idGiven() : ''
const given = command === 'list' || command === 'show' ? null : await jobsGiven().catch((error) => stop(reason(error)))
let target: Target
try {
  target = inAws ? aws(flag('stage') ?? 'prod') : server ? localServer(server) : await localDatabase()
} catch (error) {
  stop(reason(error))
}

let ok = true
try {
  if (given) {
    ok = await change(target, given, inAws)
  } else if (command === 'show') {
    print(await send<ImagesShown>(target.ask, { op: 'show', id }))
  } else {
    const { items } = await send<ImagesListed>(target.ask, { op: 'list' })
    const shown = items.filter((item) => (!kind || item.kind === kind) && (!has('missing') || item.images === 0))
    for (const { id, kind, title, images, admin_choice } of shown) {
      console.log(
        `${id}  ${images} of ${CONTENT_LIMITS.images}  ${kind.padEnd(6)}  ${admin_choice ? '★' : ' '}  ${title}`,
      )
    }
    console.log(`${many(shown.length, 'item')}${has('missing') ? ' without images' : ''} (★ Admin choice)`)
  }
} catch (error) {
  ok = false
  console.log(reason(error))
} finally {
  await target.close()
}
process.exit(ok ? 0 : 1)
