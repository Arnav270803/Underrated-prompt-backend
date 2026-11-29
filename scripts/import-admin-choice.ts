/**
 * Imports the "Admin choice" prompts and skills: made by others on GitHub, posted word for word by the site's own account,
 * with credit (docs/RUNBOOK.md, "Importing Admin choice content").
 *
 *   npm run import:admin-choice -- --dry-run                 reads and checks everything, writes only the manifest
 *   npm run import:admin-choice                              into the local database (.data/pglite, or DATABASE_URL).
 *                                                            Stop `npm run dev` first: only one process can open PGlite
 *   npm run import:admin-choice -- --server <url>            into a running local backend (http://localhost:8787)
 *   npm run import:admin-choice -- --aws [--stage prod] [--yes]
 *                                                            into production, through the migrate Lambda. Uses the AWS
 *                                                            CLI profile "underrated", and only the confirmed account
 *
 *   --manifest <path>   where the manifest goes (default scripts/admin-choice-import-manifest; .json and .md are added)
 *   --only <words>      only entries with these words in their title
 *
 * What to import is in scripts/admin-choice: the catalogs, and sources.ts. Each text is read from GitHub at a pinned
 * commit, and each licence from the same commit: what isn't clearly allowed is skipped. Running it again makes no
 * duplicates (src/services/imports.ts says what it does instead).
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { loadConfig } from '../src/config'
import { createDb } from '../src/db'
import { migrate } from '../src/db/migrate'
import { createLogger } from '../src/log'
import { type ImportItemInput, type ImportResult, importItems, importRequest } from '../src/services/imports'
import { OFFICIAL_ACCOUNT } from '../src/services/official'
import { build, type Catalogs } from './admin-choice/build'
import { githubReader } from './admin-choice/github'
import { type Mode, toManifest, toMarkdown } from './admin-choice/manifest'
import { invokeLambda, profile, stackNames, stackOutputs, verifyAccount } from './aws-cli'

const args = process.argv.slice(2)
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const has = (name: string) => args.includes(`--${name}`)

/** The migration that everything here needs. */
const MIGRATION = '0007_credits_choice_skills.sql'

type Send = (items: ImportItemInput[]) => Promise<ImportResult[]>

/* ---------------------------------------------------------------- where it goes */

async function intoLocalDatabase(): Promise<Send> {
  const config = loadConfig({ PGLITE_DIR: '.data/pglite', ...process.env })
  if (config.DB_HOST) throw new Error('DB_HOST is set: use --aws to import into AWS')
  const log = createLogger(config.LOG_LEVEL, {}, { pretty: true })
  return async (items) => {
    const db = await createDb(config, log)
    try {
      await migrate(db, { local: true })
      const parsed = importRequest.parse({ items })
      return (await importItems({ db, clock: () => new Date(), log }, parsed.items)).results
    } finally {
      await db.close()
    }
  }
}

function intoServer(url: string): Send {
  if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(url))
    throw new Error('--server is for a local backend only')
  return async (items) => {
    const response = await fetch(`${url.replace(/\/$/, '')}/dev/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items }),
    })
    if (!response.ok) throw new Error(`The backend answered ${response.status}: ${await response.text()}`)
    return ((await response.json()) as { results: ImportResult[] }).results
  }
}

/** An invocation may carry 6 MB; this stays far below, and each one is done in a few seconds. */
const BATCH_BYTES = 800_000

function batches(items: ImportItemInput[]): ImportItemInput[][] {
  const all: ImportItemInput[][] = []
  let size = Number.POSITIVE_INFINITY
  for (const item of items) {
    const bytes = Buffer.byteLength(JSON.stringify(item))
    if (size + bytes > BATCH_BYTES) {
      all.push([])
      size = 0
    }
    all.at(-1)!.push(item)
    size += bytes
  }
  return all
}

function intoAws(stage: string): Send {
  const identity = verifyAccount()
  const functionName = stackOutputs(stackNames(stage).data).MigrateFunctionName
  if (!functionName) throw new Error(`Stack ${stackNames(stage).data} not found. Deploy the backend first.`)
  console.log(`AWS account ${identity.Account}, profile "${profile}", Lambda ${functionName}`)
  const status = invokeLambda(functionName, { action: 'status' })
  if (!status.ok) throw new Error(`Could not ask the migrate Lambda: ${status.body}`)
  if (!status.body.includes(MIGRATION)) {
    throw new Error(`${MIGRATION} isn't applied yet. Deploy the backend first (docs/RUNBOOK.md, "Routine deploys").`)
  }
  return async (items) => {
    const results: ImportResult[] = []
    for (const [i, batch] of batches(items).entries()) {
      const reply = invokeLambda(functionName, { action: 'import', items: batch })
      if (!reply.ok) throw new Error(`Batch ${i + 1} failed (running this again is safe): ${reply.body}`)
      results.push(...(JSON.parse(reply.body) as { results: ImportResult[] }).results)
      console.log(`  ${results.length} of ${items.length} sent`)
    }
    return results
  }
}

async function confirm(question: string): Promise<boolean> {
  if (has('yes')) return true
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(`${question} Type "yes" to continue: `)
  rl.close()
  return answer.trim().toLowerCase() === 'yes'
}

/* ---------------------------------------------------------------- run */

const catalog = (name: string) =>
  JSON.parse(readFileSync(new URL(`./admin-choice/catalogs/${name}.json`, import.meta.url), 'utf8')).items
const only = flag('only')?.toLowerCase()
const wanted = (title: string) => !only || title.toLowerCase().includes(only)
const catalogs: Catalogs = {
  prompts: (catalog('prompts') as Catalogs['prompts']).filter(({ title }) => wanted(title)),
  skills: (catalog('skills') as Catalogs['skills']).filter(({ name }) => wanted(name)),
}

const mode: Mode = has('dry-run') ? 'dry-run' : has('aws') ? 'aws' : 'local'
const server = flag('server')
// Whatever can fail on this side does so before anything is read.
const send =
  mode === 'dry-run'
    ? null
    : mode === 'aws'
      ? intoAws(flag('stage') ?? 'prod')
      : server
        ? intoServer(server)
        : await intoLocalDatabase()

const now = new Date()
console.log(`Reading ${catalogs.prompts.length} prompts and ${catalogs.skills.length} skills from GitHub...`)
const built = await build(catalogs, githubReader(), now)
const posted = built.filter(({ item }) => item)
for (const { entry } of built.filter(({ item }) => !item)) console.log(`  skipped: ${entry.title}: ${entry.reason}`)

let failed = 0
if (send && posted.length) {
  const question = `Post ${posted.length} items as @${OFFICIAL_ACCOUNT.handle} ${mode === 'aws' ? 'IN PRODUCTION' : 'locally'}?`
  if (mode === 'aws' && !(await confirm(question))) process.exit(1)
  const results = await send(posted.map(({ item }) => item!))
  // (A prompt and a skill can't have the same key: they're from different files.)
  const byKey = new Map(results.map((result) => [result.key, result]))
  for (const { entry } of posted) {
    const result = byKey.get(entry.key!)
    if (!result || result.outcome === 'failed') failed++
    const { outcome = 'failed', id, slug, problem } = result ?? {}
    const path = id && slug ? `/${entry.kind === 'skill' ? 'skills' : 'p'}/${slug}-${id}` : undefined
    entry.result = { outcome, ...(id && { id }), ...(path && { path }), ...(problem && { problem }) }
  }
}

const manifest = toManifest(built, { now, mode, account: OFFICIAL_ACCOUNT.handle })
const path = flag('manifest') ?? 'scripts/admin-choice-import-manifest'
writeFileSync(`${path}.json`, `${JSON.stringify(manifest, null, 2)}\n`)
writeFileSync(`${path}.md`, toMarkdown(manifest))

for (const [kind, { imported, skipped, outcomes }] of Object.entries(manifest.counts)) {
  const details = Object.entries(outcomes).map(([outcome, n]) => `${n} ${outcome}`)
  console.log(`${kind}: ${imported} to import, ${skipped} skipped${details.length ? ` (${details.join(', ')})` : ''}`)
}
console.log(`Manifest: ${path}.json and ${path}.md`)
if (mode === 'dry-run') console.log('Dry run: nothing was written.')
else if (failed) console.log(`${failed} failed: see the manifest. Running this again is safe.`)
else console.log('The publisher puts them on the site on its next run (within a minute or two).')
process.exit(failed ? 1 : 0)
