import { createReadStream } from 'node:fs'
import { copyFile, mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { Hono } from 'hono'
import { hmacBase64Url } from '../core/hash'
import type { PresignedUpload, PutOptions, Storage } from './types'

const TYPES: Record<string, string> = {
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.html': 'text/html; charset=utf-8',
  '.xml': 'application/xml',
}

/**
 * Storage in a local folder, for development and tests:
 *   <root>/public   what the dev server serves at /data, /img, /og and /sitemap.xml
 *   <root>/private  uploads, reachable only through signed /dev-storage links
 *
 * Signed uploads and downloads work like S3's, so the frontend uses the same code in both places.
 */
export class LocalStorage implements Storage {
  readonly publicDir: string
  readonly privateDir: string
  readonly #secret: string
  readonly #baseUrl: string

  constructor(root: string, options: { signingSecret: string; baseUrl?: string }) {
    this.publicDir = resolve(root, 'public')
    this.privateDir = resolve(root, 'private')
    this.#secret = options.signingSecret
    this.#baseUrl = options.baseUrl ?? ''
  }

  #path(dir: string, key: string): string {
    const full = resolve(dir, key)
    if (!full.startsWith(dir + sep)) throw new Error(`Unsafe storage key: ${key}`)
    return full
  }

  async #write(dir: string, key: string, body: string | Uint8Array) {
    const full = this.#path(dir, key)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, body)
  }

  putPublic(key: string, body: string | Uint8Array, _options: PutOptions) {
    return this.#write(this.publicDir, key, body)
  }

  async deletePublic(key: string) {
    await rm(this.#path(this.publicDir, key), { force: true })
  }

  async copyToPublic(privateKey: string, publicKey: string, _options: PutOptions) {
    const target = this.#path(this.publicDir, publicKey)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(this.#path(this.privateDir, privateKey), target)
  }

  putPrivate(key: string, body: string | Uint8Array, _contentType: string) {
    return this.#write(this.privateDir, key, body)
  }

  async readPrivate(key: string, range?: { start: number; end: number }) {
    const full = this.#path(this.privateDir, key)
    try {
      if (!range) {
        const bytes = new Uint8Array(await readFile(full))
        return { bytes, size: bytes.length }
      }
      const handle = await open(full, 'r')
      try {
        const { size } = await handle.stat()
        const length = Math.max(0, Math.min(range.end, size - 1) - range.start + 1)
        const buffer = new Uint8Array(length)
        await handle.read(buffer, 0, length, range.start)
        return { bytes: buffer, size }
      } finally {
        await handle.close()
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  async headPrivate(key: string) {
    try {
      return { size: (await stat(this.#path(this.privateDir, key))).size }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  async deletePrivate(key: string) {
    await rm(this.#path(this.privateDir, key), { force: true })
  }

  async presignUpload(
    key: string,
    options: { contentType: string; maxBytes: number; expiresSeconds: number },
  ): Promise<PresignedUpload> {
    const policy = Buffer.from(
      JSON.stringify({
        key,
        contentType: options.contentType,
        maxBytes: options.maxBytes,
        exp: Date.now() + options.expiresSeconds * 1000,
      }),
    ).toString('base64url')
    return {
      url: `${this.#baseUrl}/dev-storage/upload`,
      fields: { key, 'Content-Type': options.contentType, policy, signature: hmacBase64Url(this.#secret, policy) },
    }
  }

  async presignGet(key: string, expiresSeconds: number) {
    const exp = Date.now() + expiresSeconds * 1000
    const signature = hmacBase64Url(this.#secret, `${key}|${exp}`)
    return `${this.#baseUrl}/dev-storage/private/${key}?exp=${exp}&sig=${signature}`
  }

  publicUrl(key: string) {
    return `/${key}`
  }

  async requestInvalidation(_paths: string[]) {
    // No CDN in local development.
  }

  /** The signed upload and download endpoints, mounted by the dev server at /dev-storage. */
  routes(): Hono {
    const app = new Hono()

    app.post('/upload', async (c) => {
      const form = await c.req.formData().catch(() => null)
      if (!form) return c.text('Expected a multipart form', 400)
      const policy = String(form.get('policy') ?? '')
      if (hmacBase64Url(this.#secret, policy) !== form.get('signature')) return c.text('Bad signature', 403)
      const rules = JSON.parse(Buffer.from(policy, 'base64url').toString()) as {
        key: string
        contentType: string
        maxBytes: number
        exp: number
      }
      if (Date.now() > rules.exp) return c.text('Upload link expired', 403)
      if (form.get('key') !== rules.key || form.get('Content-Type') !== rules.contentType) {
        return c.text('Fields do not match the upload policy', 403)
      }
      const file = form.get('file')
      if (!(file instanceof Blob)) return c.text('Missing file', 400)
      if (file.size < 1 || file.size > rules.maxBytes) return c.text('File too large', 400)
      await this.putPrivate(rules.key, new Uint8Array(await file.arrayBuffer()), rules.contentType)
      return c.body(null, 204)
    })

    app.get('/private/*', async (c) => {
      const key = c.req.path.replace(/^.*?\/private\//, '')
      const exp = Number(c.req.query('exp'))
      const sig = c.req.query('sig')
      if (!exp || Date.now() > exp || hmacBase64Url(this.#secret, `${key}|${exp}`) !== sig) {
        return c.text('Link expired or invalid', 403)
      }
      const full = this.#path(this.privateDir, key)
      const info = await stat(full).catch(() => null)
      if (!info) return c.text('Not found', 404)
      return c.body(Readable.toWeb(createReadStream(full)) as ReadableStream, 200, {
        'Content-Type': TYPES[extname(key)] ?? 'application/octet-stream',
        'Cache-Control': 'private, max-age=300',
      })
    })

    return app
  }
}
