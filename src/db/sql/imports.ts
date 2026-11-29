/** Rows the import script makes. What it already made is found by `import_key`. */
import type { PromptStatus } from '../../contract/catalog'
import type { CreditInput, InstallStep } from '../../contract/schemas'
import type { Queryable } from '../types'
import { creditAssignments, creditPlaceholders, creditValues } from './credits'
import type { PromptContent } from './prompts'

export interface ImportedRow {
  id: string
  slug: string
  status: PromptStatus
  import_hash: string | null
}

/** Locked until the transaction ends, so two imports at once take turns on it. */
export async function findImported(
  q: Queryable,
  table: 'prompts' | 'skills',
  key: string,
): Promise<ImportedRow | null> {
  const { rows } = await q.query<ImportedRow>(
    `SELECT id, slug, status, import_hash FROM ${table} WHERE import_key = $1 FOR UPDATE`,
    [key],
  )
  return rows[0] ?? null
}

/** Whether a prompt or a skill has this ID. (They are counted by ID alone, so none may be used twice.) */
export async function idTaken(q: Queryable, id: string): Promise<boolean> {
  const { rowCount } = await q.query(
    'SELECT 1 FROM prompts WHERE id = $1 UNION ALL SELECT 1 FROM skills WHERE id = $1',
    [id],
  )
  return rowCount > 0
}

interface Imported {
  id: string
  authorId: string
  credit: CreditInput
  key: string
  hash: string
  publishedAt: Date
  now: Date
}

/** Published from the start, and an Admin choice. */
export async function insertImportedPrompt(q: Queryable, prompt: PromptContent & Imported): Promise<void> {
  await q.query(
    `INSERT INTO prompts (id, author_id, status, admin_choice, title, slug, type, what_it_does, body, variables, tools,
                          tags, video_url, sample_output, tips, settings, content_hash, import_key, import_hash,
                          created_at, updated_at, submitted_at, published_at,
                          credit_authors, credit_source_url, credit_license, credit_license_url, credit_changes,
                          credit_notice)
     VALUES ($1, $2, 'published', true, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
             $18, $18, $18, $19, ${creditPlaceholders(20)})`,
    [
      prompt.id,
      prompt.authorId,
      prompt.title,
      prompt.slug,
      prompt.type,
      prompt.whatItDoes,
      prompt.body,
      prompt.variables,
      prompt.tools,
      prompt.tags,
      prompt.videoUrl,
      prompt.sampleOutput,
      prompt.tips,
      prompt.settings,
      prompt.contentHash,
      prompt.key,
      prompt.hash,
      prompt.now,
      prompt.publishedAt,
      ...creditValues(prompt.credit),
    ],
  )
}

/** Its text and credit as they are at the source now. The admin's flag, and when it was published, stay. */
export async function updateImportedPrompt(
  q: Queryable,
  id: string,
  prompt: PromptContent & Pick<Imported, 'credit' | 'hash' | 'now'>,
): Promise<void> {
  await q.query(
    `UPDATE prompts
     SET title = $2, slug = $3, type = $4, what_it_does = $5, body = $6, variables = $7, tools = $8, tags = $9,
         tips = $10, settings = $11, content_hash = $12, import_hash = $13, updated_at = $14, ${creditAssignments(15)}
     WHERE id = $1`,
    [
      id,
      prompt.title,
      prompt.slug,
      prompt.type,
      prompt.whatItDoes,
      prompt.body,
      prompt.variables,
      prompt.tools,
      prompt.tags,
      prompt.tips,
      prompt.settings,
      prompt.contentHash,
      prompt.hash,
      prompt.now,
      ...creditValues(prompt.credit),
    ],
  )
}

export interface SkillContent {
  name: string
  slug: string
  type: string
  whatItDoes: string
  body: string
  install: InstallStep[]
  requirements: string | null
  caveats: string[]
  language: string | null
}

export async function insertImportedSkill(q: Queryable, skill: SkillContent & Imported): Promise<void> {
  await q.query(
    `INSERT INTO skills (id, author_id, status, admin_choice, name, slug, type, what_it_does, body, install,
                         requirements, caveats, language, import_key, import_hash,
                         created_at, updated_at, published_at,
                         credit_authors, credit_source_url, credit_license, credit_license_url, credit_changes,
                         credit_notice)
     VALUES ($1, $2, 'published', true, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $14, $15,
             ${creditPlaceholders(16)})`,
    [
      skill.id,
      skill.authorId,
      skill.name,
      skill.slug,
      skill.type,
      skill.whatItDoes,
      skill.body,
      JSON.stringify(skill.install),
      skill.requirements,
      skill.caveats,
      skill.language,
      skill.key,
      skill.hash,
      skill.now,
      skill.publishedAt,
      ...creditValues(skill.credit),
    ],
  )
}

export async function updateImportedSkill(
  q: Queryable,
  id: string,
  skill: SkillContent & Pick<Imported, 'credit' | 'hash' | 'now'>,
): Promise<void> {
  await q.query(
    `UPDATE skills
     SET name = $2, slug = $3, type = $4, what_it_does = $5, body = $6, install = $7::jsonb, requirements = $8,
         caveats = $9, language = $10, import_hash = $11, updated_at = $12, ${creditAssignments(13)}
     WHERE id = $1`,
    [
      id,
      skill.name,
      skill.slug,
      skill.type,
      skill.whatItDoes,
      skill.body,
      JSON.stringify(skill.install),
      skill.requirements,
      skill.caveats,
      skill.language,
      skill.hash,
      skill.now,
      ...creditValues(skill.credit),
    ],
  )
}
