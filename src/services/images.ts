/**
 * Example images of prompts and skills (docs/ARCHITECTURE.md §4.11): up to 4 each. Creators add theirs when they share
 * something (`withImages`, from prompts.ts and skills.ts); the admin can change those of whatever is published, on the
 * site (the service below) or from the command line (image-commands.ts).
 */
import type { ItemKind } from '../contract/catalog'
import type { ItemImageInput, ItemImagesInput, ItemImagesResponse } from '../contract/schemas'
import { fail } from '../core/errors'
import { newImageId } from '../core/ids'
import { IMAGE_FORMATS } from '../core/image'
import { itemImageKey } from '../core/item-images'
import { setCuration } from '../db/sql/curation'
import { deleteImagesExcept, type ImageKeys, imagesOf, insertImage, updateImageMeta } from '../db/sql/images'
import { logAdminAction } from '../db/sql/moderation'
import { insertOutbox } from '../db/sql/publishing'
import { markUploadsAttached } from '../db/sql/uploads'
import type { Queryable } from '../db/types'
import { requireAdmin } from './accounts'
import { ensureOfficialAccount } from './official'
import type { Deps, Identity } from './types'
import { verifyUploads } from './uploads'
import { toImages } from './views'

/** `sourceHash`: the file it was made from, when it came from the command line. */
export type NewItemImage = ItemImageInput & { sourceHash?: string }

export interface ImageChange {
  kind: ItemKind
  itemId: string
  /** Whose uploads may be put to use. */
  ownerId: string
  /** All of them, in their order: new uploads, and those it keeps. */
  images: NewItemImage[]
}

/** Deletes private files that nothing needs any more. (One that can't be deleted is no reason to fail.) */
export async function deleteFiles({ storage, log }: Pick<Deps, 'storage' | 'log'>, keys: string[]): Promise<void> {
  await Promise.all(
    keys.map((key) =>
      storage.deletePrivate(key).catch((error) => log.warn('Could not delete an image file', { key, error })),
    ),
  )
}

export const filesOf = (images: ImageKeys[]): string[] => images.flatMap((image) => [image.full_key, image.thumb_key])

/**
 * Changes an item's images, in the transaction that `write` runs in (it calls `attach` once the item's row is there, and
 * locked). The checked files are stored first, so no row ever names a file that isn't there, under names that no upload
 * form can write to. After the transaction, what isn't needed any more is deleted: the uploads, and the files of images
 * that were left out. If it fails, the new files are.
 */
export async function withImages<T>(
  deps: Deps,
  { kind, itemId, ownerId, images }: ImageChange,
  write: (q: Queryable, attach: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const now = deps.clock()
  const uploadIds = images.flatMap((image) => image.uploadId ?? [])
  const kept = images.flatMap((image) => image.imageId ?? [])
  if (new Set(kept).size !== kept.length) throw fail.validation({ images: 'The same image was added twice.' })

  const verified = await verifyUploads(deps, ownerId, uploadIds)
  const added = new Map(
    [...verified].map(([uploadId, { format }]) => {
      const id = newImageId()
      const fullKey = itemImageKey(itemId, id, 'full', format)
      return [uploadId, { id, fullKey, thumbKey: itemImageKey(itemId, id, 'thumb', format) }]
    }),
  )
  let leftOut: ImageKeys[] = []

  async function attach(q: Queryable) {
    const claimed = await markUploadsAttached(q, uploadIds, ownerId)
    if (claimed.length !== uploadIds.length) {
      throw fail.validation({ images: 'An image was already used. Add it again.' })
    }
    leftOut = await deleteImagesExcept(q, kind, itemId, kept)
    for (const [position, { uploadId, imageId, role, alt, sourceHash }] of images.entries()) {
      if (imageId) {
        if (!(await updateImageMeta(q, kind, imageId, itemId, { position, role, alt }))) {
          throw fail.validation({ images: 'One of the images no longer exists. Add it again.' })
        }
        continue
      }
      const { full, thumb, format } = verified.get(uploadId!)!
      await insertImage(q, kind, {
        ...added.get(uploadId!)!,
        itemId,
        position,
        role,
        alt,
        width: full.width,
        height: full.height,
        thumbWidth: thumb.width,
        thumbHeight: thumb.height,
        fullBytes: full.bytes.length,
        thumbBytes: thumb.bytes.length,
        format,
        sourceHash,
        now,
      })
    }
  }

  let result: T
  try {
    await Promise.all(
      [...verified].flatMap(([uploadId, { full, thumb, format }]) => {
        const { fullKey, thumbKey } = added.get(uploadId)!
        const { contentType } = IMAGE_FORMATS[format]
        return [
          deps.storage.putPrivate(fullKey, full.bytes, contentType),
          deps.storage.putPrivate(thumbKey, thumb.bytes, contentType),
        ]
      }),
    )
    result = await deps.db.tx((q) => write(q, () => attach(q)))
  } catch (error) {
    await deleteFiles(
      deps,
      [...added.values()].flatMap(({ fullKey, thumbKey }) => [fullKey, thumbKey]),
    )
    throw error
  }
  await deleteFiles(deps, filesOf([...[...verified.values()].map(({ upload }) => upload), ...leftOut]))
  return result
}

/**
 * The admin's change of something published: in one transaction the images, the publisher's event (it copies new ones out,
 * rewrites what shows them, and takes the others down) and the log.
 */
export async function setItemImages(
  deps: Deps,
  actorSub: string,
  kind: ItemKind,
  id: string,
  { images, before }: { images: NewItemImage[]; before?: string[] },
): Promise<void> {
  const now = deps.clock()
  const account = await deps.db.tx((q) => ensureOfficialAccount(q, now))
  await withImages(deps, { kind, itemId: id, ownerId: account.id, images }, async (q, attach) => {
    // (Nothing about it changes but the time; its row is locked, so two changes at once take turns.)
    if (!(await setCuration(q, kind === 'prompt' ? 'prompts' : 'skills', id, {}, now))) {
      throw fail.notFound(`That ${kind} isn’t published.`)
    }
    const had = (await imagesOf(q, kind, [id])).map((image) => image.id)
    if (before && before.join() !== had.join()) {
      throw fail.conflict('Its images were changed in the meantime. Have another look, then try again.')
    }
    await attach()
    const has = (await imagesOf(q, kind, [id])).map((image) => image.id)
    await insertOutbox(q, kind === 'prompt' ? 'publish' : 'skill', id)
    await logAdminAction(q, {
      actorSub,
      action: 'images',
      targetType: kind,
      targetId: id,
      detail: {
        images: has,
        added: has.filter((image) => !had.includes(image)).length,
        removed: had.filter((image) => !has.includes(image)).length,
      },
      now,
    })
  })
}

export function createImageService(deps: Deps) {
  const { db, storage } = deps

  async function list(kind: ItemKind, id: string): Promise<ItemImagesResponse> {
    const { rows } = await db.query(`SELECT 1 FROM ${kind}s WHERE id = $1 AND status = 'published'`, [id])
    if (!rows.length) throw fail.notFound(`That ${kind} isn’t published.`)
    return { images: await toImages(await imagesOf(db, kind, [id]), storage, true) }
  }

  return {
    /** Admin: every image it has, those that aren't on the site yet as well. */
    async list(identity: Identity, kind: ItemKind, id: string): Promise<ItemImagesResponse> {
      requireAdmin(identity)
      return list(kind, id)
    },

    /** Admin: adds, replaces, reorders and removes, all at once. */
    async set(identity: Identity, kind: ItemKind, id: string, input: ItemImagesInput): Promise<ItemImagesResponse> {
      requireAdmin(identity)
      await setItemImages(deps, identity.sub, kind, id, input)
      return list(kind, id)
    },
  }
}

export type ImageService = ReturnType<typeof createImageService>
