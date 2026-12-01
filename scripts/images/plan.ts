/**
 * What `npm run images` is going to do, worked out before anything is changed: which files go to which item (from the
 * command line, a folder or a manifest), and what that makes of the images it has.
 */
import { readdir, readFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { z } from 'zod'
import { IMAGE_ROLES, type ImageRole } from '../../src/contract/catalog'
import { CONTENT_LIMITS } from '../../src/contract/limits'
import { PROMPT_ID_PATTERN } from '../../src/contract/text'
import type { ImagesShown } from '../../src/services/image-commands'

export interface FileInput {
  path: string
  /** What it shows, for people who can't see it. */
  alt: string
  role: ImageRole
}

export interface Job {
  id: string
  files: FileInput[]
}

/** An ID as it is, or at the end of whatever it's part of: an address, a path, a folder's name. */
export function idOf(value: string): string | null {
  const id = /([0-9A-Za-z]+)\/?$/.exec(value.trim())?.[1] ?? ''
  return PROMPT_ID_PATTERN.test(id) ? id : null
}

/* ---------------------------------------------------------------- what goes where */

const IMAGE_FILE = /\.(jpe?g|png|webp|avif|gif|heic|svg)$/i
/** 2.png comes before 10.png. */
const byName = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true })

/** What is written in "1.txt" beside "1.png": what the picture shows. */
async function altBeside(path: string): Promise<string> {
  const text = await readFile(path.slice(0, -extname(path).length).concat('.txt'), 'utf8').catch(() => '')
  return text.replace(/\s+/g, ' ').trim().slice(0, CONTENT_LIMITS.alt)
}

/**
 * A folder with images for many items. Each in a folder of its own, whose name is the item's ID or ends with it
 * ("k7Qp2xRm4T", "cinematic-travel-portrait-k7Qp2xRm4T"); or beside each other, named by it ("k7Qp2xRm4T.png",
 * "k7Qp2xRm4T-2.png"). In the order of their names.
 */
export async function fromFolder(folder: string): Promise<{ jobs: Job[]; problems: string[] }> {
  const files = new Map<string, string[]>()
  const problems: string[] = []
  const add = (id: string, path: string) => files.set(id, [...(files.get(id) ?? []), path])
  const entries = (await readdir(folder, { withFileTypes: true })).sort((a, b) => byName(a.name, b.name))
  for (const entry of entries) {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) {
      const id = idOf(entry.name)
      if (!id) {
        problems.push(`${entry.name}: its name doesn’t end with an ID`)
        continue
      }
      for (const name of (await readdir(path)).sort(byName)) if (IMAGE_FILE.test(name)) add(id, join(path, name))
    } else if (IMAGE_FILE.test(entry.name)) {
      const name = basename(entry.name, extname(entry.name))
      const id = idOf(name) ?? idOf(name.replace(/[-_. ]\d{1,2}$/, ''))
      if (id) add(id, path)
      else problems.push(`${entry.name}: its name doesn’t have an ID`)
    }
  }
  const jobs = await Promise.all(
    [...files].map(async ([id, paths]) => ({
      id,
      files: await Promise.all(
        paths.map(async (path) => ({ path, alt: await altBeside(path), role: 'result' as const })),
      ),
    })),
  )
  return { jobs, problems }
}

const manifestSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      images: z.array(
        z.preprocess(
          // A file's path alone is enough.
          (image) => (typeof image === 'string' ? { file: image } : image),
          z.object({
            file: z.string().min(1),
            alt: z.string().trim().max(CONTENT_LIMITS.alt).default(''),
            role: z.enum(IMAGE_ROLES).default('result'),
          }),
        ),
      ),
    }),
  ),
})

function itemsIn(manifest: string): z.infer<typeof manifestSchema>['items'] {
  let content: unknown
  try {
    content = JSON.parse(manifest)
  } catch (error) {
    throw new Error(`not JSON (${error instanceof Error ? error.message : error})`)
  }
  const parsed = manifestSchema.safeParse(content)
  if (parsed.success) return parsed.data.items
  throw new Error(
    parsed.error.issues.map(({ path, message }) => `${path.join('.') || 'all of it'}: ${message}`).join('; '),
  )
}

/** { "items": [{ "id", "images": [{ "file", "alt"?, "role"? }] }] }. The files' paths are relative to the manifest. */
export async function fromManifest(path: string): Promise<{ jobs: Job[]; problems: string[] }> {
  const items = itemsIn(await readFile(path, 'utf8'))
  const problems: string[] = []
  const jobs = items.flatMap((item) => {
    const id = idOf(item.id)
    if (!id) problems.push(`${item.id}: not an ID`)
    const files = item.images.map(({ file, alt, role }) => ({ path: resolve(dirname(path), file), alt, role }))
    return id ? [{ id, files }] : []
  })
  return { jobs, problems }
}

/* ---------------------------------------------------------------- what that makes of an item */

/** One of its images: one it keeps, or a file to upload. */
export type Next = { imageId: string; role: ImageRole; alt: string } | { file: FileInput & { hash: string } }

export interface Plan {
  next: Next[]
  added: number
  removed: number
  /** Nothing to do. */
  unchanged: boolean
}

type Current = ImagesShown['images']

const keep = ({ id, role, alt }: Current[number]): Next => ({ imageId: id, role: role as ImageRole, alt })

function plan(current: Current, next: Next[]): Plan {
  if (next.length > CONTENT_LIMITS.images) {
    throw new Error(`that would be ${next.length} images, and ${CONTENT_LIMITS.images} is the most`)
  }
  const kept = next.flatMap((image) => ('imageId' in image ? [image] : []))
  const same =
    kept.length === next.length &&
    kept.length === current.length &&
    kept.every(({ imageId, role, alt }, i) => {
      const now = current[i]!
      return imageId === now.id && role === now.role && alt === now.alt
    })
  return { next, added: next.length - kept.length, removed: current.length - kept.length, unchanged: same }
}

/** After what it has. A file that is there already stays where it is; a description given with it counts. */
export function planAdd(current: Current, files: Array<FileInput & { hash: string }>): Plan {
  const there = new Set(current.map(({ sourceHash }) => sourceHash))
  const fresh = files.filter(({ hash }, i) => !there.has(hash) && files.findIndex((file) => file.hash === hash) === i)
  const kept = current.map((image) =>
    keep({ ...image, alt: files.find(({ hash }) => hash === image.sourceHash)?.alt || image.alt }),
  )
  return plan(current, [...kept, ...fresh.map((file) => ({ file }))])
}

/** These and no others, in this order. A file that is there already isn't uploaded again. */
export function planSet(current: Current, files: Array<FileInput & { hash: string }>): Plan {
  const once = files.filter(({ hash }, i) => files.findIndex((file) => file.hash === hash) === i)
  return plan(
    current,
    once.map((file) => {
      const there = current.find(({ sourceHash }) => sourceHash === file.hash)
      // (Without a description of its own, the one it has stays.)
      return there ? { imageId: there.id, role: file.role, alt: file.alt || there.alt } : { file }
    }),
  )
}

/** A file in the place of one it has. */
export function planReplace(current: Current, imageId: string, file: FileInput & { hash: string }): Plan {
  if (!current.some(({ id }) => id === imageId)) throw new Error(`it has no image ${imageId}`)
  return plan(
    current,
    current.map((image) => (image.id === imageId ? { file: { ...file, alt: file.alt || image.alt } } : keep(image))),
  )
}

/** Those named first, in that order; the others after them. */
export function planOrder(current: Current, imageIds: string[]): Plan {
  for (const id of imageIds) if (!current.some((image) => image.id === id)) throw new Error(`it has no image ${id}`)
  const first = [...new Set(imageIds)].map((id) => current.find((image) => image.id === id)!)
  return plan(current, [...first, ...current.filter(({ id }) => !imageIds.includes(id))].map(keep))
}

export function planRemove(current: Current, imageIds: string[]): Plan {
  for (const id of imageIds) if (!current.some((image) => image.id === id)) throw new Error(`it has no image ${id}`)
  return plan(current, current.filter(({ id }) => !imageIds.includes(id)).map(keep))
}

export function planAlt(current: Current, imageId: string, alt: string): Plan {
  if (!current.some(({ id }) => id === imageId)) throw new Error(`it has no image ${imageId}`)
  return plan(
    current,
    current.map((image) => keep(image.id === imageId ? { ...image, alt } : image)),
  )
}
