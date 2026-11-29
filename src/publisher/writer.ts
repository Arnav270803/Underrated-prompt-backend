/**
 * Writes public files, skipping any whose content hasn't changed since it was last written (S3 charges per
 * write, and an unchanged file needn't reach the CDN again). The hash leaves out `generatedAt`, so a file
 * rebuilt from the same data is recognised as unchanged. It includes the file's cache rule, so a file whose
 * rule changes in the code is written once more, with the new rule.
 */
import { sha256Hex } from '../core/hash'
import { forgetPublishedFiles, recordPublishedFiles } from '../db/sql/publishing'
import type { Queryable } from '../db/types'
import { CACHE } from '../storage'
import type { Storage } from '../storage/types'

export interface WriteStats {
  written: number
  unchanged: number
  deleted: number
  images: number
}

export class FileWriter {
  readonly stats: WriteStats = { written: 0, unchanged: 0, deleted: 0, images: 0 }
  /** Keys written in this run (for the run log). */
  readonly writtenKeys: string[] = []
  readonly #db: Queryable
  readonly #storage: Storage
  readonly #now: Date
  readonly #hashes: Map<string, string>
  readonly #record = new Map<string, string>()
  readonly #forget = new Set<string>()
  readonly #invalidate = new Set<string>()

  constructor(db: Queryable, storage: Storage, hashes: Map<string, string>, now: Date) {
    this.#db = db
    this.#storage = storage
    this.#hashes = hashes
    this.#now = now
  }

  has(key: string): boolean {
    return this.#hashes.has(key)
  }

  keys(): string[] {
    return [...this.#hashes.keys()]
  }

  /** A JSON file: `{ v: 1, generatedAt, ...content }`. Returns whether it was written. */
  async json(key: string, content: Record<string, unknown>, cacheControl: string): Promise<boolean> {
    const hash = sha256Hex(`${cacheControl}\n${JSON.stringify(content)}`)
    if (this.#hashes.get(key) === hash) {
      this.stats.unchanged++
      return false
    }
    const body = JSON.stringify({ v: 1, generatedAt: this.#now.toISOString(), ...content })
    await this.#storage.putPublic(key, body, { contentType: 'application/json', cacheControl })
    this.#remember(key, hash)
    this.stats.written++
    return true
  }

  async text(key: string, body: string, contentType: string, cacheControl: string): Promise<boolean> {
    const hash = sha256Hex(`${cacheControl}\n${body}`)
    if (this.#hashes.get(key) === hash) {
      this.stats.unchanged++
      return false
    }
    await this.#storage.putPublic(key, body, { contentType, cacheControl })
    this.#remember(key, hash)
    this.stats.written++
    return true
  }

  /** Copies an image to the public side. Image files never change, so each is copied once. */
  async image(
    privateKey: string,
    publicKey: string,
    contentType: string,
    cacheControl: string = CACHE.image,
  ): Promise<boolean> {
    const hash = `copy:${privateKey}`
    if (this.#hashes.get(publicKey) === hash) return false
    await this.#storage.copyToPublic(privateKey, publicKey, { contentType, cacheControl })
    this.#remember(publicKey, hash)
    this.stats.images++
    return true
  }

  /** Deletes a public file (also when it isn't on record, which is harmless). */
  async delete(key: string, options: { invalidate?: boolean } = {}): Promise<void> {
    await this.#storage.deletePublic(key)
    if (this.#hashes.delete(key)) this.stats.deleted++
    this.#record.delete(key)
    this.#forget.add(key)
    if (options.invalidate) this.#invalidate.add(`/${key}`)
  }

  invalidate(path: string): void {
    this.#invalidate.add(path)
  }

  /** Saves the new hashes and asks the CDN to drop deleted files. */
  async flush(): Promise<void> {
    const record = [...this.#record].map(([key, hash]) => ({ key, hash }))
    const forget = [...this.#forget]
    const paths = [...this.#invalidate]
    this.#record.clear()
    this.#forget.clear()
    this.#invalidate.clear()
    await recordPublishedFiles(this.#db, record, this.#now)
    await forgetPublishedFiles(this.#db, forget)
    if (paths.length) await this.#storage.requestInvalidation(paths)
  }

  #remember(key: string, hash: string) {
    this.writtenKeys.push(key)
    this.#hashes.set(key, hash)
    this.#record.set(key, hash)
    this.#forget.delete(key)
  }
}
