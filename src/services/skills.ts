/**
 * A creator's own skills: submit, edit while waiting or rejected, withdraw or delete, and "my skills". The same rules as
 * for prompts (prompts.ts), and the same limits: what waits for review, and what is shared in a day, counts together.
 */
import type { MySkillsResponse, SkillInput, SkillSubmission } from '../contract/schemas'
import { slugify } from '../contract/text'
import { fail } from '../core/errors'
import { newPromptId } from '../core/ids'
import { imagesOf } from '../db/sql/images'
import { idTaken } from '../db/sql/imports'
import { insertOutbox } from '../db/sql/publishing'
import {
  deleteSkill,
  findLiveSkillByText,
  getSkill,
  insertSkill,
  listSkillsByAuthor,
  removePublishedSkill,
  type SkillContent,
  statsOfSkills,
  updateSkillContent,
} from '../db/sql/skills'
import type { Queryable } from '../db/types'
import { requireActiveCreator, requireProfile } from './accounts'
import { deleteFiles, filesOf, withImages } from './images'
import { checkWaiting, countSubmission } from './prompts'
import type { Deps, Identity } from './types'
import { NO_SKILL_STATS, toSkillSubmission } from './views'

/** Prompts and skills are counted by ID alone, so none may be used twice. */
async function newSkillId(q: Queryable): Promise<string> {
  for (;;) {
    const id = newPromptId()
    if (!(await idTaken(q, id))) return id
  }
}

function toContent(input: SkillInput): SkillContent {
  const slug = slugify(input.name)
  return {
    name: input.name,
    slug,
    type: input.type,
    whatItDoes: input.whatItDoes,
    body: input.body,
    install: input.command
      ? [{ label: 'Install', command: input.command }]
      : [{ label: 'By hand', text: `Save the SKILL.md below as ${slug}/SKILL.md in your agent’s skills folder.` }],
    requirements: input.requirements || null,
    caveats: [],
    language: null,
  }
}

async function refuseDuplicate(q: Queryable, body: string, exceptId?: string): Promise<void> {
  const same = await findLiveSkillByText(q, body, exceptId)
  if (!same) return
  const message = `This exact skill is already on the site: “${same.name}”.`
  throw fail.conflict(message, { body: message })
}

export function createSkillService(deps: Deps) {
  const { db, storage, clock } = deps

  async function view(id: string, author: { handle: string; display_name: string }): Promise<SkillSubmission> {
    const skill = await getSkill(db, id)
    if (!skill) throw fail.notFound()
    const images = await imagesOf(db, 'skill', [id])
    const stats = await statsOfSkills(db, [id])
    return toSkillSubmission(skill, author, images, stats.get(id) ?? NO_SKILL_STATS, storage)
  }

  return {
    async submit(identity: Identity, input: SkillInput): Promise<SkillSubmission> {
      const now = clock()
      const user = await requireActiveCreator(db, identity)
      const { images } = input
      if (images.some((i) => i.imageId)) throw fail.validation({ images: 'Add new images as uploads.' })
      await checkWaiting(db, user.id)
      const id = await newSkillId(db)
      await withImages(deps, { kind: 'skill', itemId: id, ownerId: user.id, images }, async (q, attach) => {
        await countSubmission(q, user.id, now, 'prompts and skills')
        await refuseDuplicate(q, input.body)
        await insertSkill(q, { ...toContent(input), id, authorId: user.id, now })
        await attach()
      })
      return view(id, user)
    },

    async update(identity: Identity, id: string, input: SkillInput): Promise<SkillSubmission> {
      const now = clock()
      const user = await requireActiveCreator(db, identity)
      const existing = await getSkill(db, id)
      if (!existing || existing.author_id !== user.id || existing.removed_by === 'author') throw fail.notFound()
      if (existing.status !== 'pending' && existing.status !== 'rejected') {
        throw fail.conflict('Published skills can’t be edited.')
      }
      if (existing.status === 'rejected') await checkWaiting(db, user.id, id)
      const { images } = input
      await withImages(deps, { kind: 'skill', itemId: id, ownerId: user.id, images }, async (q, attach) => {
        await refuseDuplicate(q, input.body, id)
        if (!(await updateSkillContent(q, id, toContent(input), now))) {
          throw fail.conflict('Published skills can’t be edited.')
        }
        await attach()
      })
      return view(id, user)
    },

    /** Waiting or rejected: deleted for good. Published: taken down (kept for the record) and unpublished. */
    async remove(identity: Identity, id: string): Promise<{ ok: true }> {
      const now = clock()
      const user = await requireProfile(db, identity)
      const existing = await getSkill(db, id)
      if (!existing || existing.author_id !== user.id || existing.status === 'removed') throw fail.notFound()

      if (existing.status === 'published') {
        await db.tx(async (q) => {
          if (!(await removePublishedSkill(q, id, 'author', 'Deleted by the author', now))) throw fail.notFound()
          await insertOutbox(q, 'unskill', id)
        })
        return { ok: true }
      }

      const images = await imagesOf(db, 'skill', [id])
      // (Approved this very moment: it's there to be taken down, not to disappear.)
      if (!(await deleteSkill(db, id))) throw fail.conflict('It has just changed. Have another look.')
      await deleteFiles(deps, filesOf(images))
      return { ok: true }
    },

    async listMine(identity: Identity): Promise<MySkillsResponse> {
      const user = await requireProfile(db, identity)
      const skills = await listSkillsByAuthor(db, user.id)
      const ids = skills.map((skill) => skill.id)
      const images = await imagesOf(db, 'skill', ids)
      const stats = await statsOfSkills(db, ids)
      const items = await Promise.all(
        skills.map((skill) =>
          toSkillSubmission(
            skill,
            user,
            images.filter((image) => image.item_id === skill.id),
            stats.get(skill.id) ?? NO_SKILL_STATS,
            storage,
          ),
        ),
      )
      return { items }
    },
  }
}

export type SkillService = ReturnType<typeof createSkillService>
