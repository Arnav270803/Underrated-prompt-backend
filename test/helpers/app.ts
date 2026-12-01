/**
 * A complete backend for tests: a fresh database, storage in a temp folder, a clock the test controls,
 * and the HTTP app with the dev sign-in.
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../../src/config'
import { IMAGE_LIMITS } from '../../src/contract/limits'
import type { PromptRequest, SkillRequest } from '../../src/contract/schemas'
import { createApp } from '../../src/http/app'
import { adminRule, devAuth, signDevToken } from '../../src/http/auth'
import { silentLogger } from '../../src/log'
import { createServices, type Deps } from '../../src/services'
import { LocalStorage } from '../../src/storage/local'
import { createTestDb } from './db'
import { jpegBytes, webpBytes } from './images'

export const START = new Date('2026-11-14T12:00:00.000Z')
export const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0 Safari/537.36'

export interface RequestOptions {
  body?: unknown
  token?: string
  visitor?: string
  ip?: string
  headers?: Record<string, string>
}

export async function createTestApp(env: Record<string, string> = {}) {
  const db = await createTestDb()
  const root = await mkdtemp(join(tmpdir(), 'up-test-'))
  const config = loadConfig({ IP_HASH_SECRET: 'test-ip-secret', DEV_AUTH_SECRET: 'test-auth-secret', ...env })
  const storage = new LocalStorage(root, { signingSecret: config.DEV_AUTH_SECRET })
  let now = new Date(START)
  const clock = () => new Date(now)
  const deps: Deps = { db, storage, config, clock, log: silentLogger }
  const services = createServices(deps)
  const app = createApp({
    surface: 'all',
    services,
    config,
    log: silentLogger,
    clock,
    socketIp: (c) => c.req.header('x-test-ip') ?? '203.0.113.7',
    authenticate: devAuth(config.DEV_AUTH_SECRET, adminRule(config)),
  })

  async function request(method: string, path: string, options: RequestOptions = {}) {
    const headers: Record<string, string> = { 'user-agent': BROWSER_UA, ...options.headers }
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    if (options.token) headers.authorization = `Bearer ${options.token}`
    if (options.visitor) headers['x-visitor-id'] = options.visitor
    if (options.ip) headers['x-test-ip'] = options.ip
    const res = await app.request(path, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
    const text = await res.text()
    // biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary JSON replies
    const json: any = text ? JSON.parse(text) : null
    return { status: res.status, headers: res.headers, json }
  }

  const creators = new Set<string>()
  let published = 0
  const t = {
    db,
    storage,
    config,
    deps,
    services,
    app,
    root,
    now: clock,
    advance(ms: number) {
      now = new Date(now.getTime() + ms)
    },
    setNow(date: Date) {
      now = new Date(date)
    },
    request,
    token(email: string, options: { admin?: boolean; name?: string; emailVerified?: boolean } = {}) {
      return signDevToken(config.DEV_AUTH_SECRET, {
        email,
        name: options.name ?? email.split('@')[0]!,
        groups: options.admin ? [config.ADMIN_GROUP] : [],
        emailVerified: options.emailVerified,
      })
    },

    /** A browser that has checked in (so its likes and copies are accepted). */
    async visitor(ip = '203.0.113.7') {
      const id = randomUUID()
      const res = await request('POST', '/api/presence', { visitor: id, ip, body: {} })
      if (res.status !== 200) throw new Error(`heartbeat failed: ${res.status} ${JSON.stringify(res.json)}`)
      return id
    },

    /** A signed-in creator with a profile (created on first use). */
    async creator(handle: string, options: { admin?: boolean } = {}) {
      const token = await t.token(`${handle}@example.com`, { ...options, name: handle })
      if (creators.has(handle)) return token
      const res = await request('POST', '/api/me', { token, body: { handle, displayName: `Creator ${handle}` } })
      if (res.status !== 201) throw new Error(`profile failed: ${res.status} ${JSON.stringify(res.json)}`)
      creators.add(handle)
      return token
    },

    /** An admin (admins don't need a profile to moderate). */
    admin() {
      return t.token('boss@example.com', { admin: true, name: 'Boss' })
    },

    /**
     * Submits a prompt and approves it. Returns its ID. Without a handle, a new creator takes over every
     * 5 prompts (the daily submission limit).
     */
    async publish(input: Partial<PromptRequest> = {}, handle?: string): Promise<string> {
      const token = await t.creator(handle ?? `maker${Math.floor(published++ / 5)}`)
      const submitted = await request('POST', '/api/prompts', { token, body: promptInput(input) })
      if (submitted.status !== 201)
        throw new Error(`submit failed: ${submitted.status} ${JSON.stringify(submitted.json)}`)
      const approved = await request('POST', `/api/admin/prompts/${submitted.json.id}/approve`, {
        token: await t.admin(),
      })
      if (approved.status !== 200)
        throw new Error(`approve failed: ${approved.status} ${JSON.stringify(approved.json)}`)
      return submitted.json.id
    },

    /** The same for a skill. */
    async publishSkill(input: Partial<SkillRequest> = {}, handle?: string): Promise<string> {
      const token = await t.creator(handle ?? `maker${Math.floor(published++ / 5)}`)
      const submitted = await request('POST', '/api/skills', { token, body: skillInput(input) })
      if (submitted.status !== 201)
        throw new Error(`submit failed: ${submitted.status} ${JSON.stringify(submitted.json)}`)
      const approved = await request('POST', `/api/admin/skills/${submitted.json.id}/approve`, {
        token: await t.admin(),
      })
      if (approved.status !== 200)
        throw new Error(`approve failed: ${approved.status} ${JSON.stringify(approved.json)}`)
      return submitted.json.id
    },

    /**
     * Takes an upload slot and puts both image files where the slot says, as the browser would. `admin`: a slot for an
     * image of something published.
     */
    async upload(
      token: string,
      options: {
        width?: number
        height?: number
        thumb?: Uint8Array
        full?: Uint8Array
        contentType?: 'image/webp' | 'image/jpeg'
        admin?: boolean
      } = {},
    ): Promise<string> {
      const contentType = options.contentType ?? 'image/webp'
      const path = options.admin ? '/api/admin/uploads' : '/api/uploads'
      const slot = await request('POST', path, { token, body: { contentType } })
      if (slot.status !== 201) throw new Error(`slot failed: ${slot.status} ${JSON.stringify(slot.json)}`)
      const width = options.width ?? 1200
      const height = options.height ?? 900
      const jpeg = contentType === 'image/jpeg'
      const full =
        options.full ??
        (jpeg ? jpegBytes(width, height, { size: 2048 }) : webpBytes('VP8X', width, height, { size: 2048 }))
      const thumbWidth = Math.round((width * IMAGE_LIMITS.thumb.maxSide) / Math.max(width, height))
      const thumbHeight = Math.round((height * IMAGE_LIMITS.thumb.maxSide) / Math.max(width, height))
      const thumb =
        options.thumb ??
        (jpeg
          ? jpegBytes(thumbWidth, thumbHeight, { size: 512 })
          : webpBytes('VP8', thumbWidth, thumbHeight, { size: 512 }))
      await storage.putPrivate(slot.json.full.fields.key, full, contentType)
      await storage.putPrivate(slot.json.thumb.fields.key, thumb, contentType)
      return slot.json.uploadId
    },

    async close() {
      await db.close()
      await rm(root, { recursive: true, force: true })
    },
  }
  return t
}

export type TestApp = Awaited<ReturnType<typeof createTestApp>>

let counter = 0
/** A valid prompt submission; each call has a different body so duplicates aren't triggered by accident. */
export function promptInput(overrides: Partial<PromptRequest> = {}): PromptRequest {
  counter += 1
  return {
    title: `Moody product photo ${counter}`,
    body: `Shoot a {{product}} on wet black slate, rim light from the left, shallow depth of field, variation ${counter} with {{mood}} tones.`,
    type: 'image',
    whatItDoes: 'Turns any product into a dramatic studio shot.',
    tools: ['Midjourney'],
    tags: ['product', 'photography'],
    ...overrides,
  }
}

/** A valid skill submission, different each time. */
export function skillInput(overrides: Partial<SkillRequest> = {}): SkillRequest {
  counter += 1
  return {
    name: `release-notes-${counter}`,
    type: 'coding',
    whatItDoes: 'Turns merged pull requests into release notes people read.',
    body: `---\nname: release-notes-${counter}\n---\n\n# Release notes\n\nFind the last tag, then group what was merged after it.\n`,
    command: `npx skills add ann/release-notes-${counter}`,
    ...overrides,
  }
}
