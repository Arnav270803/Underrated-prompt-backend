/**
 * Puts together what the import posts: for each entry of the catalogs, the licence gate, the exact text from GitHub, and
 * the credit. Whatever can't be done the way it should be is skipped, with the reason. Reads, and writes nothing.
 */
import type { PromptType, Tool } from '../../src/contract/catalog'
import type { CreditAuthor } from '../../src/contract/credit'
import type { InstallStep } from '../../src/contract/schemas'
import { sha256Hex } from '../../src/core/hash'
import { mapLimit } from '../../src/core/pool'
import { type ImportItemInput, importItemSchema } from '../../src/services/imports'
import {
  csvRecordAt,
  decodeText,
  fencedBlock,
  headerField,
  notebookCell,
  notebookCopyright,
  pythonString,
  splitFrontMatter,
  withoutBlankEdges,
} from './extract'
import {
  type CatalogEntry,
  judge,
  LICENSE_FILES,
  licenseNotice,
  licenseUrl,
  refusedByCatalog,
  type Verdict,
} from './gate'
import { blobUrl, type GitHubFile, isPinned, parseBlobUrl, parseRepoUrl, type ReadFile, rawUrl } from './github'
import {
  AUTHOR_LINKS,
  LICENSE_SOURCES,
  PROMPT_SOURCES,
  type PromptSource,
  type Recipe,
  SKILL_SOURCES,
  type SkillSource,
} from './sources'

/* ---------------------------------------------------------------- the catalogs */

export interface PromptEntry {
  list: string
  category: string
  title: string
  tool: string
  author: string
  file: string
  license: string
  skip_reason?: string
  link_only?: boolean
}

export interface SkillEntry {
  name: string
  category: string
  does: string
  author: string
  repo: string
  license: string
  always_skip?: boolean
  skip_reason?: string
}

export interface Catalogs {
  prompts: PromptEntry[]
  skills: SkillEntry[]
}

/* ---------------------------------------------------------------- what comes out */

/** One line of the manifest. */
export interface ManifestEntry {
  kind: 'prompt' | 'skill'
  list?: string
  category: string
  title: string
  authors: string[]
  /** The catalog's licence, and the one the licence file grants. */
  license: { catalog: string; found?: string; file?: string; note?: string }
  source?: string
  /** What was read, and from which address. */
  raw?: string
  key?: string
  text?: { characters: number; sha256: string; changes: string }
  decision: 'import' | 'skip'
  /** Why it is skipped. */
  reason?: string
  /** What happened when it was imported (not in a dry run). */
  result?: { outcome: string; id?: string; path?: string; problem?: string }
}

export interface Built {
  /** What is posted. Not for what is skipped. */
  item?: ImportItemInput
  entry: ManifestEntry
}

/** Something isn't the way it should be: this entry is skipped, and this is the reason. */
class Skip extends Error {}

const assert: (ok: unknown, reason: string) => asserts ok = (ok, reason) => {
  if (!ok) throw new Skip(reason)
}

/* ---------------------------------------------------------------- shared */

/** White space as single spaces, for looking for a passage whatever its line breaks. */
const flat = (text: string) => text.replace(/\s+/g, ' ').trim()

const names = (author: string) =>
  author
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)

export function creditAuthors(author: string): CreditAuthor[] {
  return names(author).map((name) => {
    const link = name in AUTHOR_LINKS ? AUTHOR_LINKS[name] : /\s/.test(name) ? null : `https://github.com/${name}`
    return link ? { name, url: link } : { name }
  })
}

const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/') + 1)
const repoOf = ({ owner, repo }: Pick<GitHubFile, 'owner' | 'repo'>) => `${owner}/${repo}`

async function readText(read: ReadFile, file: GitHubFile): Promise<string | null> {
  const bytes = await read(file)
  return bytes && decodeText(bytes)
}

/** The first of these files that exists. */
async function firstOf(read: ReadFile, at: GitHubFile, paths: string[]) {
  for (const path of paths) {
    const text = await readText(read, { ...at, path })
    if (text !== null) return { path, text }
  }
  return null
}

interface Licence {
  verdict: Extract<Verdict, { ok: true }>
  file: { path: string; text: string }
  noticeFile: string | null
}

/** The licence that covers a file, as its repository has it at that commit, if it lets the site post it. */
async function licenceOf(read: ReadFile, entry: CatalogEntry, at: GitHubFile): Promise<Licence> {
  const source = LICENSE_SOURCES[repoOf(at)]
  const folder = folderOf(at.path)
  // A skill's folder can have a licence of its own.
  const folders = folder && /SKILL\.md$/.test(at.path) ? [folder, ''] : ['']
  const usual = folders.flatMap((prefix) => LICENSE_FILES.map((name) => prefix + name))
  const file = await firstOf(read, at, source?.file ? [source.file] : usual)
  const verdict = judge(entry, file && { name: file.path, text: file.text })
  if (!verdict.ok) throw new Skip(verdict.reason)
  if (source?.scope) {
    const scope = await readText(read, { ...at, path: source.scope.file })
    assert(
      scope !== null && flat(scope).includes(flat(source.scope.says)),
      `${source.scope.file} no longer says that ${file!.path} covers this.`,
    )
  }
  const notices = folders.flatMap((prefix) => ['NOTICE', 'NOTICE.txt', 'NOTICE.md'].map((name) => prefix + name))
  const notice = verdict.license === 'Apache-2.0' ? await firstOf(read, at, notices) : null
  return { verdict, file: file!, noticeFile: notice?.text ?? null }
}

/** The licence as the manifest has it. */
const licenceFacts = (catalog: string, licence?: Licence): ManifestEntry['license'] => ({
  catalog,
  ...(licence && {
    found: licence.verdict.license,
    file: licence.file.path,
    ...(licence.verdict.note && { note: licence.verdict.note }),
  }),
})

function creditOf(
  at: GitHubFile,
  licence: Licence,
  details: { authors: CreditAuthor[]; sourceUrl: string; changes: string; copyright?: string | null },
) {
  const { verdict, file, noticeFile } = licence
  const { license } = verdict
  return {
    authors: details.authors,
    sourceUrl: details.sourceUrl,
    license,
    licenseUrl: licenseUrl(license, blobUrl({ ...at, path: file.path, line: undefined })),
    changes: details.changes,
    notice: licenseNotice({
      license,
      text: file.text,
      copyright: details.copyright,
      noticeFile,
      authors: details.authors.map(({ name }) => name),
      sourceUrl: details.sourceUrl,
      asked: LICENSE_SOURCES[repoOf(at)]?.asked,
    }),
  }
}

/** Checked before anything is sent: what the server would refuse is a reason to skip. */
function valid(item: ImportItemInput): ImportItemInput {
  const parsed = importItemSchema.safeParse(item)
  if (parsed.success) return item
  const [issue] = parsed.error.issues
  throw new Skip(`Not importable: ${issue?.path.join('.')} ${issue?.message}`)
}

async function attempt(entry: ManifestEntry, fn: () => Promise<ImportItemInput>): Promise<Built> {
  try {
    return { item: await fn(), entry: { ...entry, decision: 'import' } }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { entry: { ...entry, decision: 'skip', reason } }
  }
}

/* ---------------------------------------------------------------- prompts */

/** The site's tools by the catalog's names. A source that names none has none here. */
const TOOL_OF: Readonly<Record<string, Tool[]>> = {
  'GPT Image': ['GPT Image'],
  Veo: ['Veo'],
  Sora: ['Sora'],
  Suno: ['Suno'],
  Lyria: ['Lyria'],
  Gemini: ['Gemini'],
  Claude: ['Claude'],
  ChatGPT: ['ChatGPT'],
  'Any chatbot': ['Any chatbot'],
  'Image model not specified in source': [],
  'Song generator not specified in source': [],
}

interface Extracted {
  text: string
  changes: string
  /** The part of the key that says where in the file it is. */
  part: string
  copyright?: string | null
}

const ONE_OF_MANY = 'One prompt out of the file, word for word.'

function extract(file: string, at: GitHubFile, entry: PromptEntry, { recipe }: PromptSource): Extracted {
  switch (recipe.from) {
    case 'csv': {
      assert(at.line, 'The address names no line of the CSV file.')
      const row = csvRecordAt(file, at.line)
      assert(row.act === entry.title, `Line ${at.line} is “${row.act}”, not this prompt.`)
      assert(row.contributor === entry.author, `Line ${at.line} is by ${row.contributor}, not ${entry.author}.`)
      assert(row.prompt, `Line ${at.line} has no prompt.`)
      return { text: row.prompt, changes: ONE_OF_MANY, part: `#${row.act} (${row.contributor})` }
    }
    case 'file': {
      const { header, body } = splitFrontMatter(file)
      const changes =
        header === null ? 'Word for word.' : 'The file’s YAML header is left out; otherwise word for word.'
      return { text: body, changes, part: '' }
    }
    case 'block':
      return { text: fencedBlock(file, recipe.nth), changes: ONE_OF_MANY, part: `#block=${recipe.nth}` }
    case 'cell':
      return { ...extractCell(file, recipe), copyright: notebookCopyright(file) }
  }
}

function extractCell(file: string, recipe: Extract<Recipe, { from: 'cell' }>): Extracted {
  const source = notebookCell(file, recipe.cell)
  const part = `#cell=${recipe.cell}`
  if ('block' in recipe) {
    return { text: fencedBlock(source, recipe.block), changes: ONE_OF_MANY, part: `${part}:block=${recipe.block}` }
  }
  if (!('strings' in recipe)) return { text: source, changes: ONE_OF_MANY, part }
  const { strings, slots } = recipe
  const texts = strings.map((name) => withoutBlankEdges(pythonString(source, name, slots)))
  const changes = slots
    ? `One prompt out of the file. Its slots (${Object.keys(slots).join(', ')}) are written as {{blanks}}; otherwise word for word.`
    : strings.length > 1
      ? `Two texts out of the file, the system instruction and the prompt, word for word.`
      : ONE_OF_MANY
  return { text: texts.join('\n\n'), changes, part: `${part}:${strings.join('+')}` }
}

async function buildPrompt(entry: PromptEntry, read: ReadFile): Promise<Built> {
  const authors = creditAuthors(entry.author)
  const facts: ManifestEntry = {
    kind: 'prompt',
    list: entry.list,
    category: entry.category,
    title: entry.title,
    authors: authors.map(({ name }) => name),
    license: licenceFacts(entry.license),
    source: entry.file,
    decision: 'skip',
  }
  return attempt(facts, async () => {
    const catalogEntry: CatalogEntry = {
      name: entry.title,
      license: entry.license,
      skipReason: entry.skip_reason ?? (entry.link_only ? 'A link only, in the source report.' : undefined),
    }
    const refused = refusedByCatalog(catalogEntry)
    assert(!refused, refused ?? '')
    const source = PROMPT_SOURCES[entry.title]
    assert(source, 'Nobody has said yet where in its file this prompt is (sources.ts).')
    const at = parseBlobUrl(entry.file)
    assert(at, 'The source isn’t a file on GitHub.')
    assert(isPinned(at), 'The source isn’t pinned to a commit.')
    const tools = TOOL_OF[entry.tool]
    assert(tools, `The site has no tool called ${entry.tool}.`)
    const licence = await licenceOf(read, catalogEntry, at)
    facts.license = licenceFacts(entry.license, licence)
    facts.raw = rawUrl(at)
    const file = await readText(read, at)
    assert(file !== null, 'The file isn’t there any more.')

    const found = extract(file, at, entry, source)
    const text = withoutBlankEdges(found.text)
    assert(text, 'There is no text.')
    assert(!source.starts || text.startsWith(source.starts), `The text doesn’t begin with “${source.starts}”.`)
    const credited = source.authors ?? authors
    facts.authors = credited.map(({ name }) => name)
    facts.key = `github:${repoOf(at)}:${at.path}${found.part}`
    facts.text = { characters: text.length, sha256: sha256Hex(text), changes: found.changes }
    return valid({
      kind: 'prompt',
      key: facts.key,
      title: entry.title,
      type: entry.category as PromptType,
      whatItDoes: source.what,
      body: text,
      tools,
      tags: source.tags,
      credit: creditOf(at, licence, {
        authors: credited,
        sourceUrl: entry.file,
        changes: found.changes,
        copyright: found.copyright,
      }),
      publishedAt: new Date(0).toISOString(),
    })
  })
}

/* ---------------------------------------------------------------- skills */

/** What a step says to run must be in the repository's own words. */
function checkInstall(source: SkillSource, passages: string) {
  for (const { command, check } of source.install) {
    const lines = check ? [check] : (command?.split('\n') ?? [])
    for (const line of lines) assert(passages.includes(flat(line)), `The README doesn’t have “${line}”.`)
  }
}

async function buildSkill(entry: SkillEntry, read: ReadFile): Promise<Built> {
  const authors = creditAuthors(entry.author)
  const facts: ManifestEntry = {
    kind: 'skill',
    category: entry.category,
    title: entry.name,
    authors: authors.map(({ name }) => name),
    license: licenceFacts(entry.license),
    source: entry.repo,
    decision: 'skip',
  }
  return attempt(facts, async () => {
    const catalogEntry: CatalogEntry = {
      name: entry.name,
      license: entry.license,
      skipReason: entry.skip_reason ?? (entry.always_skip ? 'The catalog says to skip it.' : undefined),
    }
    const refused = refusedByCatalog(catalogEntry)
    assert(!refused, refused ?? '')
    const source = SKILL_SOURCES[entry.name]
    assert(source, 'Nobody has said yet where its SKILL.md is (sources.ts).')
    const repo = parseRepoUrl(entry.repo)
    assert(repo, 'The source isn’t a repository on GitHub.')
    const at: GitHubFile = { ...repo, ref: source.commit, path: source.path }
    assert(isPinned(at), 'The source isn’t pinned to a commit.')
    facts.source = blobUrl(at)
    facts.raw = rawUrl(at)
    const licence = await licenceOf(read, catalogEntry, at)
    facts.license = licenceFacts(entry.license, licence)
    const body = await readText(read, at)
    assert(body !== null, 'Its SKILL.md isn’t there.')
    const { header } = splitFrontMatter(body)
    assert(header !== null, 'Its SKILL.md has no YAML header.')
    const name = headerField(header, 'name')
    assert(name === entry.name, `Its SKILL.md is of “${name}”, not this skill.`)

    const readme = (await readText(read, { ...at, path: 'README.md' })) ?? ''
    const passages = flat(`${readme}\n${body}`)
    checkInstall(source, passages)
    let requirements = ''
    if (source.requirements === 'header') {
      requirements = headerField(header, 'compatibility') ?? ''
      assert(requirements, 'Its header says nothing about what it needs.')
    } else if (source.requirements) {
      assert(
        passages.includes(flat(source.requirements.says)),
        `The README doesn’t have “${source.requirements.says}”.`,
      )
      requirements = source.requirements.text
    }

    const changes = 'The whole file, word for word.'
    facts.key = `github:${repoOf(at)}:${at.path}`
    facts.text = { characters: body.length, sha256: sha256Hex(body), changes }
    const install: InstallStep[] = source.install.map(({ label, command, text }) => ({
      label,
      ...(command && { command }),
      ...(text && { text }),
    }))
    return valid({
      kind: 'skill',
      key: facts.key,
      name: entry.name,
      type: entry.category as PromptType,
      whatItDoes: entry.does,
      body,
      install,
      requirements,
      caveats: source.caveats ?? [],
      language: source.language ?? '',
      credit: creditOf(at, licence, { authors, sourceUrl: facts.source, changes }),
      publishedAt: new Date(0).toISOString(),
    })
  })
}

/* ---------------------------------------------------------------- all of it */

/**
 * Takes turns: the first of each category, then the second of each, and so on. The first one is the newest, so lists that
 * rank new things first start with one of everything.
 */
export function takeTurns<T>(items: readonly T[], categoryOf: (item: T) => string): T[] {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const group = groups.get(categoryOf(item))
    if (group) group.push(item)
    else groups.set(categoryOf(item), [item])
  }
  const longest = Math.max(0, ...[...groups.values()].map((group) => group.length))
  return Array.from({ length: longest }, (_, i) =>
    [...groups.values()].flatMap((group) => group.slice(i, i + 1)),
  ).flat()
}

const SECOND = 1000
/** Entries read at the same time. */
const AT_ONCE = 6

/** Everything in the catalogs, in their order: what to post, and what not and why. */
export async function build(catalogs: Catalogs, read: ReadFile, now: Date): Promise<Built[]> {
  const prompts = await mapLimit(catalogs.prompts, AT_ONCE, (entry) => buildPrompt(entry, read))
  const skills = await mapLimit(catalogs.skills, AT_ONCE, (entry) => buildSkill(entry, read))
  for (const built of [prompts, skills]) {
    const posted = takeTurns(
      built.filter(({ item }) => item),
      ({ entry }) => entry.category,
    )
    for (const [i, { item }] of posted.entries()) {
      item!.publishedAt = new Date(now.getTime() - i * SECOND).toISOString()
    }
  }
  return [...prompts, ...skills]
}
