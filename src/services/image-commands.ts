/**
 * What `npm run images` (scripts/images.ts) asks for: which images the published prompts and skills have, and changes to
 * them. In AWS the `api` Lambda answers, invoked directly with IAM, never through the site (src/lambda/api.ts); locally
 * the script calls this itself, or the dev server does.
 *
 *   list     everything published, and how many images each has
 *   show     one item's images
 *   upload   the two files of one image, checked like any upload; returns its ID, for `set`
 *   set      all images of one item, in their order: uploads, and those it keeps (what is left out is deleted)
 */
import { z } from 'zod'
import { CONTENT_LIMITS, IMAGE_LIMITS } from '../contract/limits'
import { imageIdSchema, itemImageRequest, promptIdSchema } from '../contract/schemas'
import { AppError, fail } from '../core/errors'
import { findPublishedItem, imagesOf, publishedItems } from '../db/sql/images'
import { setItemImages } from './images'
import { OFFICIAL_ACCOUNT } from './official'
import type { Deps } from './types'
import { createUploadService } from './uploads'
import { publicImageKeys } from './views'

/** A file as base64: a third longer than it is. */
const file = (maxBytes: number) => z.string().max(Math.ceil(maxBytes / 3) * 4, 'That image is too large')

const newImage = itemImageRequest.and(
  z.object({
    /** SHA-256 of the file it was made from. */
    sourceHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  }),
)

export const imagesCommand = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list') }),
  z.object({ op: z.literal('show'), id: promptIdSchema }),
  z.object({
    op: z.literal('upload'),
    contentType: z.enum(IMAGE_LIMITS.contentTypes),
    full: file(IMAGE_LIMITS.full.maxBytes),
    thumb: file(IMAGE_LIMITS.thumb.maxBytes),
  }),
  z.object({
    op: z.literal('set'),
    id: promptIdSchema,
    images: z.array(newImage).max(CONTENT_LIMITS.images, `Up to ${CONTENT_LIMITS.images} images`),
    before: z.array(imageIdSchema).optional(),
  }),
])
export type ImagesCommand = z.input<typeof imagesCommand>

export interface ImagesListed {
  items: Awaited<ReturnType<typeof publishedItems>>
}

export interface ImagesShown {
  item: NonNullable<Awaited<ReturnType<typeof findPublishedItem>>>
  images: Array<{
    id: string
    role: string
    alt: string
    width: number
    height: number
    /** Where it is on the site, if it is there yet. */
    url: string | null
    sourceHash: string | null
  }>
}

export type ImagesReply = ImagesListed | ImagesShown | { uploadId: string }
export interface ImagesRefused {
  error: { code: string; message: string; fields?: Record<string, string> }
}

/** What the `api` Lambda takes for a command: API Gateway's events always have a requestContext, and these never do. */
export function isImagesEvent(event: unknown): event is { action: 'images'; command: unknown } {
  if (typeof event !== 'object' || event === null || 'requestContext' in event) return false
  return (event as { action?: unknown }).action === 'images'
}

async function show({ db }: Pick<Deps, 'db'>, id: string): Promise<ImagesShown> {
  const item = await findPublishedItem(db, id)
  if (!item) throw fail.notFound(`Nothing published has the ID ${id}.`)
  const images = await imagesOf(db, item.kind, [id])
  return {
    item,
    images: images.map((image) => ({
      id: image.id,
      role: image.role,
      alt: image.alt,
      width: image.width,
      height: image.height,
      url: image.published_at ? `/${publicImageKeys(id, image).full}` : null,
      sourceHash: image.source_hash,
    })),
  }
}

async function run(deps: Deps, command: z.output<typeof imagesCommand>): Promise<ImagesReply> {
  switch (command.op) {
    case 'list':
      return { items: await publishedItems(deps.db) }
    case 'show':
      return show(deps, command.id)
    case 'upload': {
      const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'base64'))
      const { contentType, full, thumb } = command
      const files = { contentType, full: bytes(full), thumb: bytes(thumb) }
      return { uploadId: await createUploadService(deps).putAdminUpload(files) }
    }
    case 'set': {
      const { item } = await show(deps, command.id)
      await setItemImages(deps, OFFICIAL_ACCOUNT.sub, item.kind, item.id, command)
      return show(deps, command.id)
    }
  }
}

/** Runs one. What is wrong with it is a reply, too; anything else that fails is thrown. */
export async function runImagesCommand(deps: Deps, input: unknown): Promise<ImagesReply | ImagesRefused> {
  const parsed = imagesCommand.safeParse(input)
  if (!parsed.success) {
    const [issue] = parsed.error.issues
    return {
      error: {
        code: 'validation',
        message: issue ? `${issue.path.join('.') || 'command'}: ${issue.message}` : 'Invalid',
      },
    }
  }
  try {
    return await run(deps, parsed.data)
  } catch (error) {
    if (!(error instanceof AppError)) throw error
    const { code, fields } = error
    // (A field's own problem says more than "Some fields need fixing".)
    return { error: { code, message: Object.values(fields ?? {})[0] ?? error.message, fields } }
  }
}
