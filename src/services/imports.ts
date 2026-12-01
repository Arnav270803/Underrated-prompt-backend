/**
 * Posts prompts and skills made by others, as the site's own account, credited, published and marked as Admin choice.
 * What to post is put together on the command line (scripts/import-admin-choice.ts: the sources, the exact texts, the
 * licence check); this writes it, and can be run again:
 *
 *   created     it wasn't here
 *   updated     it is here, and its source (or what is said about it) has changed since the last import
 *   unchanged   it is here, as it was imported (or as the admin has edited it since)
 *   removed     it was here and was taken down or deleted: it stays away
 *   duplicate   the same text is on the site already, posted by somebody: nothing is imported
 *
 * An item is known by its `key`, never by its title, so running this twice can't post anything twice.
 */
import { z } from 'zod'
import { PROMPT_TYPES, TOOLS } from '../contract/catalog'
import { CONTENT_LIMITS as L } from '../contract/limits'
import { creditRequest, installStepSchema, tagSchema } from '../contract/schemas'
import { extractVariables, slugify } from '../contract/text'
import { isUniqueViolation } from '../core/errors'
import { sha256Hex } from '../core/hash'
import { newPromptId } from '../core/ids'
import { mayRedistribute } from '../core/licences'
import { findDeletedImport } from '../db/sql/deletion'
import {
  findImported,
  idTaken,
  insertImportedPrompt,
  insertImportedSkill,
  updateImportedPrompt,
  updateImportedSkill,
} from '../db/sql/imports'
import { logAdminAction } from '../db/sql/moderation'
import { findLiveByHash } from '../db/sql/prompts'
import { ensureStatsRow, insertOutbox } from '../db/sql/publishing'
import { ensureSkillStatsRow } from '../db/sql/skills'
import type { Queryable } from '../db/types'
import { ensureOfficialAccount, OFFICIAL_ACCOUNT } from './official'
import { contentHash } from './prompts'
import type { Deps } from './types'

const line = z.string().trim().min(1).max(L.imported.line)
const body = z
  .string()
  .max(L.imported.body)
  .refine((text) => text.trim().length > 0, 'There is no text')

const shared = {
  /** Where it is from, as a name that stays the same when the source gets a new commit. */
  key: z.string().min(1).max(500),
  type: z.enum(PROMPT_TYPES),
  whatItDoes: z.string().trim().min(L.whatItDoes.min).max(L.whatItDoes.max),
  /** As it is at the source: never trimmed or rewritten here. */
  body,
  credit: creditRequest.refine((credit) => credit.sourceUrl && mayRedistribute(credit.license), {
    message: 'Needs its source, and a licence that allows posting it',
    path: ['license'],
  }),
  publishedAt: z.iso.datetime(),
}

export const importItemSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('prompt'),
    ...shared,
    title: z.string().trim().min(1).max(120),
    tools: z.array(z.enum(TOOLS)).max(L.tools).default([]),
    tags: z.array(tagSchema).max(L.tags).default([]),
    tips: z.string().trim().max(L.tips).default(''),
  }),
  z.object({
    kind: z.literal('skill'),
    ...shared,
    name: z.string().trim().min(1).max(80),
    install: z.array(installStepSchema).min(1).max(L.imported.steps),
    requirements: z.string().trim().max(1000).default(''),
    caveats: z.array(line).max(L.imported.caveats).default([]),
    language: z.string().trim().max(40).default(''),
  }),
])

export const importRequest = z.object({ items: z.array(importItemSchema).min(1).max(200) })

export type ImportItem = z.output<typeof importItemSchema>
export type ImportItemInput = z.input<typeof importItemSchema>
type PromptItem = Extract<ImportItem, { kind: 'prompt' }>
type SkillItem = Extract<ImportItem, { kind: 'skill' }>

export type ImportOutcome = 'created' | 'updated' | 'unchanged' | 'removed' | 'duplicate' | 'failed'

export interface ImportResult {
  kind: ImportItem['kind']
  key: string
  outcome: ImportOutcome
  /** Of the item itself, or (duplicate) of the one that has the text. */
  id?: string
  slug?: string
  /** Why it failed. */
  problem?: string
}

/** What was imported, in short. When it was published isn't part of it: that never changes again. */
function hashOf({ publishedAt: _, ...item }: ImportItem): string {
  return sha256Hex(JSON.stringify(item))
}

async function newId(q: Queryable): Promise<string> {
  for (;;) {
    const id = newPromptId()
    if (!(await idTaken(q, id))) return id
  }
}

const promptContent = (item: PromptItem) => ({
  title: item.title,
  slug: slugify(item.title),
  type: item.type,
  whatItDoes: item.whatItDoes,
  body: item.body,
  variables: extractVariables(item.body),
  tools: item.tools,
  tags: item.tags,
  videoUrl: null,
  sampleOutput: null,
  tips: item.tips || null,
  settings: null,
  contentHash: contentHash(item.body),
})

const skillContent = (item: SkillItem) => ({
  name: item.name,
  slug: slugify(item.name),
  type: item.type,
  whatItDoes: item.whatItDoes,
  body: item.body,
  install: item.install,
  requirements: item.requirements || null,
  caveats: item.caveats,
  language: item.language || null,
})

type Written = Pick<ImportResult, 'outcome' | 'id' | 'slug'>

async function writeItem(q: Queryable, item: ImportItem, authorId: string, now: Date): Promise<Written> {
  const prompt = item.kind === 'prompt'
  const hash = hashOf(item)
  const existing = await findImported(q, prompt ? 'prompts' : 'skills', item.key)
  if (existing) {
    const { id, slug } = existing
    if (existing.status !== 'published') return { outcome: 'removed', id, slug }
    if (existing.import_hash === hash) return { outcome: 'unchanged', id, slug }
  } else {
    const deleted = await findDeletedImport(q, item.kind, item.key)
    if (deleted) return { outcome: 'removed', id: deleted }
  }

  const id = existing?.id ?? (await newId(q))
  const { credit, key } = item
  const common = { id, authorId, credit, key, hash, now, publishedAt: new Date(item.publishedAt) }
  let slug: string
  if (item.kind === 'prompt') {
    const content = promptContent(item)
    slug = content.slug
    const same = await findLiveByHash(q, content.contentHash)
    if (same && same.id !== id) return { outcome: 'duplicate', id: same.id }
    if (existing) await updateImportedPrompt(q, id, { ...content, credit, hash, now })
    else await insertImportedPrompt(q, { ...content, ...common })
    await ensureStatsRow(q, id, now)
  } else {
    const content = skillContent(item)
    slug = content.slug
    if (existing) await updateImportedSkill(q, id, { ...content, credit, hash, now })
    else await insertImportedSkill(q, { ...content, ...common })
    await ensureSkillStatsRow(q, id, now)
  }
  await insertOutbox(q, prompt ? 'publish' : 'skill', id)
  await logAdminAction(q, {
    actorSub: OFFICIAL_ACCOUNT.sub,
    action: existing ? 'import-update' : 'import',
    targetType: item.kind,
    targetId: id,
    detail: { key, source: credit.sourceUrl, license: credit.license },
    now,
  })
  return { outcome: existing ? 'updated' : 'created', id, slug }
}

/** Each item in a transaction of its own: one that fails doesn't take the others along. */
export async function importItems(
  { db, clock, log }: Pick<Deps, 'db' | 'clock' | 'log'>,
  items: ImportItem[],
): Promise<{ account: string; results: ImportResult[] }> {
  const now = clock()
  const account = await db.tx((q) => ensureOfficialAccount(q, now))
  const results: ImportResult[] = []
  for (const item of items) {
    const { kind, key } = item
    try {
      results.push({ kind, key, ...(await db.tx((q) => writeItem(q, item, account.id, now))) })
    } catch (error) {
      if (isUniqueViolation(error, 'import_key')) {
        // Another run was posting the same thing at the same moment, and did.
        results.push({ kind, key, outcome: 'unchanged' })
        continue
      }
      log.error('Could not import an item', { kind, key, error })
      results.push({ kind, key, outcome: 'failed', problem: error instanceof Error ? error.message : String(error) })
    }
  }
  return { account: account.handle, results }
}
