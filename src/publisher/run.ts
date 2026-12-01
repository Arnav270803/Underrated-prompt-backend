/**
 * The publisher: turns the database into the files the site reads. It runs once a minute.
 *
 *   every run     add up the tallies → the two stats files; apply content changes from the outbox
 *   every 5 min   rankings: feeds, trending and the list of skills (also straight after any content change)
 *   hourly        creators' totals and badges, a 24th of the "More like this" lists, the sitemap, clean-up, and a check
 *                 that the images of everything live are out
 *   daily         like counters and the Visitors total re-checked against their tables, yesterday's "already counted"
 *                 marks cleared, the digest
 *   weekly        every prompt and skill page rebuilt (in batches across runs), then files that shouldn't exist deleted
 *
 * Outbox events are deleted only after their files are written, so a run that fails halfway is redone by the
 * next one. Every file is a pure function of the database, and unchanged files are never rewritten.
 */
import { FEED_SCOPES, type ItemKind, SORT_KEYS, TREND_WINDOWS } from '../contract/catalog'
import { summarizeCreator } from '../contract/creator'
import { FILE_PATHS } from '../contract/files'
import { FEED_LIMITS } from '../contract/limits'
import type { Card } from '../contract/schemas'
import { avatarFolder, avatarFormat, avatarKey } from '../core/avatar'
import { randomId } from '../core/ids'
import { IMAGE_FORMATS } from '../core/image'
import { PUBLISHER, UPLOADS } from '../core/limits'
import { mapLimit } from '../core/pool'
import { points, sortIds, windowOrder } from '../core/ranking'
import { RelatedIndex } from '../core/related'
import { addMs, DAY, HOUR, MINUTE, SECOND, utcDay, utcHour } from '../core/time'
import { loadCards, loadCardsByAuthors } from '../db/sql/cards'
import { deleteImageRows, imagesOf, liveImageRefs, markImagesPublished } from '../db/sql/images'
import { getPrompt, markPromptLive } from '../db/sql/prompts'
import {
  allPromptStats,
  type CreatorRow,
  countTallies,
  creatorIdsWithNewStats,
  creatorIdsWithPublished,
  creatorsById,
  deleteHourlyBefore,
  deleteOutboxEvents,
  deleteSeenBefore,
  getRelated,
  loadPublishedFiles,
  type OutboxEvent,
  pendingCount,
  promptsReferencing,
  publishedAvatarRefs,
  publishedIdsAfter,
  publishedIdsByAuthor,
  publishedPromptIds,
  type RemovalEvent,
  rankInputs,
  readOutbox,
  reconcileLikes,
  reconcileVisitors,
  refreshLive,
  relatedCorpus,
  retireStaleUploads,
  saveRelated,
  sitemapEntries,
  statsOfPrompts,
} from '../db/sql/publishing'
import { deleteExpiredCounters } from '../db/sql/rate'
import {
  allSkillStats,
  getSkill,
  liveSkillIds,
  liveSkillIdsByAuthor,
  loadSkills,
  loadSkillsByAuthors,
  markSkillLive,
  type SkillCardRow,
} from '../db/sql/skills'
import { acquireLease, getState, releaseLease, setState } from '../db/sql/state'
import { countPublishedByAuthor, findUserByHandle, markAvatarLive } from '../db/sql/users'
import type { Deps } from '../services/types'
import {
  publicImageKeys,
  toCard,
  toCreatorItem,
  toDetail,
  toProfile,
  toSkillCard,
  toSkillDetail,
} from '../services/views'
import { CACHE } from '../storage'
import { ogPage, sitemap, skillOgPage } from './pages'
import { FileWriter, type WriteStats } from './writer'

export type PublisherTask = 'ranking' | 'hourly' | 'daily' | 'rebuild'

export interface PublisherResult {
  ran: boolean
  ms: number
  /** Events (likes, copies, impressions, uses) added up in this run. */
  tallies: number
  /** Unique visitors: the all-time total. */
  visitors: number
  /** Browsers on the site right now. */
  live: number
  /** Content changes applied (approvals, removals, profile edits). */
  events: number
  tasks: string[]
  files: WriteStats
  /** Milliseconds per step, for the run log. */
  steps: Record<string, number>
  /** The first few files written, for the run log. */
  written: string[]
  /** True while a weekly rebuild still has batches to go. */
  rebuilding: boolean
}

interface RebuildState {
  startedAt: string
  cursor: string
  done: boolean
  completedAt?: string
}

/** A profile edit. */
interface AuthorEvent {
  oldHandle?: string
  /** Their name, handle or picture changed, so every card of theirs does. */
  cards?: boolean
  /** The admin took their picture down. */
  takedown?: boolean
}

const STATE = {
  ranking: 'publisher:ranking',
  hourly: 'publisher:hourly',
  daily: 'publisher:daily',
  rebuild: 'publisher:rebuild',
} as const

const CONCURRENCY = 8
const DOC_BATCH = 200

/** One publisher run. Returns `ran: false` if another run holds the lease. */
export async function runPublisher(deps: Deps, options: { force?: PublisherTask[] } = {}): Promise<PublisherResult> {
  const started = performance.now()
  const now = deps.clock()
  const owner = randomId(12)
  if (!(await acquireLease(deps.db, 'publisher', owner, now, PUBLISHER.leaseSeconds))) {
    deps.log.info('Another publisher run is in progress; skipped')
    return {
      ran: false,
      ms: 0,
      tallies: 0,
      visitors: 0,
      live: 0,
      events: 0,
      tasks: [],
      files: { written: 0, unchanged: 0, deleted: 0, images: 0 },
      steps: {},
      written: [],
      rebuilding: false,
    }
  }
  try {
    const result = await new Run(deps, now, options.force ?? []).execute()
    return { ...result, ms: Math.round(performance.now() - started) }
  } finally {
    await releaseLease(deps.db, 'publisher', owner).catch((error) =>
      deps.log.warn('Could not release the publisher lease', { error }),
    )
  }
}

class Run {
  readonly tasks: string[] = []
  /** What this run has to (re)write. */
  readonly docs = new Set<string>()
  readonly skillDocs = new Set<string>()
  readonly creators = new Set<string>()
  readonly oldHandles = new Set<string>()
  /** Images that aren't their item's any more, by item: they go once no page shows them. */
  readonly oldImages = new Map<string, string[]>()
  lists = false
  skills = false
  search = false
  sitemap = false
  allCreators = false
  sweep = false
  feedKeys = new Set<string>()
  nextRebuild: RebuildState | null = null
  writer!: FileWriter
  readonly steps: Record<string, number> = {}
  #related: RelatedIndex | null = null

  constructor(
    readonly deps: Deps,
    readonly now: Date,
    readonly force: PublisherTask[],
  ) {}

  get db() {
    return this.deps.db
  }

  get storage() {
    return this.deps.storage
  }

  /** Times a step for the run log. */
  async step<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const started = performance.now()
    try {
      return await fn()
    } finally {
      this.steps[name] = Math.round((this.steps[name] ?? 0) + performance.now() - started)
    }
  }

  /** The "More like this" index, loaded on first use (and again after a prompt goes live). */
  async relatedIndex(): Promise<RelatedIndex> {
    this.#related ??= new RelatedIndex(await relatedCorpus(this.db))
    return this.#related
  }

  async execute(): Promise<Omit<PublisherResult, 'ms'>> {
    const { db, now } = this
    const daily = await this.isDue('daily')
    const hourly = await this.isDue('hourly')
    const ranking = await this.isDue('ranking')

    // 1. Counting. Once a day the like counters are also re-derived from the likes table, in the same snapshot as the
    //    counting, so a like arriving meanwhile is neither lost nor counted twice; and the Visitors total is checked
    //    against the visitors table.
    const counted = await this.step('count', () =>
      daily
        ? db.tx(
            async (q) => {
              const result = await countTallies(q, now)
              await reconcileLikes(q)
              return result
            },
            { isolation: 'repeatable read' },
          )
        : countTallies(db, now),
    )
    if (daily && (await this.step('count', () => reconcileVisitors(db)))) {
      this.deps.log.warn('The Visitors total had drifted; re-derived it')
    }
    const site = await this.step('live', () => refreshLive(db, now))
    this.writer = new FileWriter(db, this.storage, await this.step('load', () => loadPublishedFiles(db)), now)

    // 2. Content changes, then the counters (which cover every live prompt, including any that just went live).
    const events = await readOutbox(db, PUBLISHER.outboxBatch)
    await this.step('events', async () => {
      for (const event of events) await this.apply(event)
    })
    await this.step('stats', () => this.writeStats(site.visitors, site.live))

    // 3. Weekly rebuild, one batch per run.
    await this.rebuildStep()

    // 4. Hourly work.
    if (hourly) await this.step('hourly', () => this.hourly())

    // 5. Rankings.
    if (ranking || this.lists) await this.step('lists', () => this.writeLists())
    if (ranking || this.skills) await this.step('skills', () => this.writeSkillList())

    // 6. Pages.
    await this.step('pages', () => this.writeDocs())
    await this.step('skills', () => this.writeSkillDocs())
    await this.step('creators', () => this.writeCreators())
    if (this.search) await this.step('search', () => this.writeSearch())
    if (this.sitemap) await this.step('sitemap', () => this.writeSitemap())
    await this.step('images', () => this.deleteOldImages())
    if (this.sweep) await this.step('sweep', () => this.sweepOrphans())
    await this.step('flush', () => this.writer.flush())

    // 7. Done: forget the events, run the daily chores, remember what ran when.
    await deleteOutboxEvents(
      db,
      events.map((e) => e.id),
    )
    if (daily) await this.daily()
    if (this.tasks.includes('ranking')) await setState(db, STATE.ranking, { at: now.toISOString() }, now)
    if (hourly) await setState(db, STATE.hourly, { hour: utcHour(now), at: now.toISOString() }, now)
    if (daily) await setState(db, STATE.daily, { day: utcDay(now) }, now)
    if (this.nextRebuild) await setState(db, STATE.rebuild, this.nextRebuild, now)

    return {
      ran: true,
      tallies: counted.tallies,
      visitors: site.visitors,
      live: site.live,
      events: events.length,
      tasks: this.tasks,
      files: this.writer.stats,
      steps: this.steps,
      written: this.writer.writtenKeys.slice(0, 20),
      rebuilding: Boolean(this.nextRebuild && !this.nextRebuild.done),
    }
  }

  async isDue(task: Exclude<PublisherTask, 'rebuild'>): Promise<boolean> {
    if (this.force.includes(task)) return true
    if (task === 'ranking') {
      const last = await getState<{ at: string }>(this.db, STATE.ranking)
      // A little slack so a run that starts a few seconds early still counts as 5 minutes later.
      return !last || this.now.getTime() - Date.parse(last.at) >= PUBLISHER.rankingEveryMinutes * MINUTE - 10 * SECOND
    }
    if (task === 'hourly') return (await getState<{ hour: string }>(this.db, STATE.hourly))?.hour !== utcHour(this.now)
    return (await getState<{ day: string }>(this.db, STATE.daily))?.day !== utcDay(this.now)
  }

  /* ---------------------------------------------------------------- counters */

  async writeStats(visitors: number, live: number) {
    // Whoever reads the file is online, so Live is never shown as 0.
    await this.writer.json(FILE_PATHS.siteStats, { visitors, live: Math.max(1, live) }, CACHE.stats)
    const prompts: Record<string, [likes: number, copies: number, used: number, impressions: number]> = {}
    for (const s of await allPromptStats(this.db)) prompts[s.id] = [s.likes, s.copies, s.used, s.impressions]
    await this.writer.json(FILE_PATHS.promptStats, { prompts }, CACHE.stats)
    const skills: Record<string, [used: number, impressions: number]> = {}
    for (const s of await allSkillStats(this.db)) skills[s.id] = [s.used, s.impressions]
    await this.writer.json(FILE_PATHS.skillStats, { skills }, CACHE.stats)
  }

  /* ---------------------------------------------------------------- content changes */

  async apply(event: OutboxEvent) {
    switch (event.kind) {
      case 'publish':
        return this.publish(event.ref)
      case 'unpublish':
        return this.unpublish(event.ref, event.payload as RemovalEvent)
      case 'skill':
        return this.publishSkill(event.ref)
      case 'unskill':
        return this.unpublishSkill(event.ref, event.payload as RemovalEvent)
      case 'author':
        return this.author(event.ref, event.payload as AuthorEvent)
    }
  }

  /**
   * An approval: copy the images out, then mark the prompt live so lists can show it. (Or a change to a live one: the
   * admin's flag, its credit or its images. Then every page that shows its card is rewritten as well.)
   */
  async publish(promptId: string) {
    const prompt = await getPrompt(this.db, promptId)
    if (prompt?.status !== 'published') return // removed again before this run got to it
    if (prompt.live_at) for (const id of await promptsReferencing(this.db, [promptId])) this.docs.add(id)
    await this.syncImages('prompt', promptId)
    // Their first prompt out brings their picture along.
    await this.syncAvatar(prompt.author_id)
    await markPromptLive(this.db, promptId, this.now)
    this.#related = null
    this.docs.add(promptId)
    this.creators.add(prompt.author_id)
    this.lists = this.search = this.sitemap = true
  }

  /**
   * Taken down, or deleted: its page, preview and images go, and every list and page that showed it is fixed. (Once it is
   * deleted, all that is known about it is in the event.)
   */
  async unpublish(promptId: string, removal: RemovalEvent) {
    await this.deletePrivateFiles(promptId, removal)
    if (removal.public === false) return
    const author = (await getPrompt(this.db, promptId))?.author_id ?? removal.author
    await this.removeImages('prompt', promptId)
    await this.writer.delete(FILE_PATHS.prompt(promptId), { invalidate: true })
    await this.writer.delete(FILE_PATHS.og(promptId), { invalidate: true })
    if (author) this.creators.add(author)
    this.lists = this.search = this.sitemap = true
    // The CDN would keep these two for minutes, and the first has all of its text.
    for (const key of [FILE_PATHS.searchIndex, FILE_PATHS.sitemap]) this.writer.invalidate(`/${key}`)
    // Pages whose "More like this" showed it get a new list now, so nothing links to a missing page.
    await this.refreshRelated(await promptsReferencing(this.db, [promptId]))
  }

  /** A skill that is published or was changed: its images, then it is live, and its page and the list show it. */
  async publishSkill(skillId: string) {
    const skill = await getSkill(this.db, skillId)
    if (skill?.status !== 'published') return
    await this.syncImages('skill', skillId)
    await this.syncAvatar(skill.author_id)
    await markSkillLive(this.db, skillId, this.now)
    this.skillDocs.add(skillId)
    this.creators.add(skill.author_id)
    this.skills = this.sitemap = true
  }

  /** The same for a skill: every list that showed it is rewritten. */
  async unpublishSkill(skillId: string, removal: RemovalEvent) {
    await this.deletePrivateFiles(skillId, removal)
    if (removal.public === false) return
    const author = (await getSkill(this.db, skillId))?.author_id ?? removal.author
    await this.removeImages('skill', skillId)
    await this.writer.delete(FILE_PATHS.skill(skillId), { invalidate: true })
    await this.writer.delete(FILE_PATHS.og(skillId), { invalidate: true })
    if (author) this.creators.add(author)
    this.skills = this.sitemap = true
    this.writer.invalidate(`/${FILE_PATHS.sitemap}`)
  }

  /**
   * The images, as they were checked, of something deleted. The API has deleted them already, unless storage failed it just
   * then. (They were never public, so if it fails again, that is no reason to keep the site from being updated.)
   */
  async deletePrivateFiles(itemId: string, { files = [] }: RemovalEvent) {
    await mapLimit(files, CONCURRENCY, (key) =>
      this.storage
        .deletePrivate(key)
        .catch((error) => this.deps.log.error('Could not delete a file of something deleted', { itemId, key, error })),
    )
  }

  /**
   * Puts an item's images on the site, before anything that shows them is written (cards and pages only have those that
   * are out). Whatever else is in its folder was removed or replaced, and goes once the pages are written without it.
   */
  async syncImages(kind: ItemKind, itemId: string) {
    const shown = new Set<string>()
    const copied: string[] = []
    const missing: string[] = []
    for (const image of await imagesOf(this.db, kind, [itemId])) {
      const keys = publicImageKeys(itemId, image)
      if (!this.isOut(keys)) {
        const [full, thumb] = await Promise.all([
          this.storage.headPrivate(image.full_key),
          this.storage.headPrivate(image.thumb_key),
        ])
        if (!full || !thumb) {
          missing.push(image.id)
          continue
        }
        const { contentType } = IMAGE_FORMATS[image.format]
        await this.writer.image(image.full_key, keys.full, contentType)
        await this.writer.image(image.thumb_key, keys.thumb, contentType)
      }
      shown.add(keys.full).add(keys.thumb)
      if (!image.published_at) copied.push(image.id)
    }
    if (missing.length) {
      // Can't happen in normal use (the files are there before the row is); published without them.
      this.deps.log.error('Image files missing at publish; published without them', { kind, itemId, images: missing })
      await deleteImageRows(this.db, kind, missing)
    }
    await markImagesPublished(this.db, kind, copied, this.now)
    const folder = FILE_PATHS.imageFolder(itemId)
    this.oldImages.set(
      itemId,
      this.writer.keys().filter((key) => key.startsWith(folder) && !shown.has(key)),
    )
  }

  isOut(keys: { full: string; thumb: string }): boolean {
    return this.writer.has(keys.full) && this.writer.has(keys.thumb)
  }

  /** Images that were removed or replaced. Only the admin does that to something live, so the CDN is told each time. */
  async deleteOldImages() {
    for (const [itemId, keys] of this.oldImages) {
      for (const key of keys) await this.writer.delete(key)
      if (keys.length) this.writer.invalidate(`/${FILE_PATHS.imageFolder(itemId)}*`)
    }
  }

  /** Every image of something that is taken down. */
  async removeImages(kind: ItemKind, itemId: string) {
    const folder = FILE_PATHS.imageFolder(itemId)
    const keys = new Set(this.writer.keys().filter((key) => key.startsWith(folder)))
    for (const image of await imagesOf(this.db, kind, [itemId])) {
      const { full, thumb } = publicImageKeys(itemId, image)
      keys.add(full).add(thumb)
    }
    for (const key of keys) await this.writer.delete(key)
    if (keys.size) this.writer.invalidate(`/${folder}*`)
  }

  /** A profile edit: the creator's page, and if the name, handle or picture changed, every card of theirs. */
  async author(userId: string, payload: AuthorEvent) {
    this.creators.add(userId)
    await this.syncAvatar(userId)
    // The whole folder, whichever picture the admin saw.
    if (payload.takedown) this.writer.invalidate(`/${FILE_PATHS.avatarFolder(avatarFolder(userId))}*`)
    const [user] = await creatorsById(this.db, [userId])
    if (payload.oldHandle && payload.oldHandle !== user?.handle) {
      this.oldHandles.add(payload.oldHandle)
      this.sitemap = true
    }
    if (payload.cards === false) return
    const ids = await publishedIdsByAuthor(this.db, userId)
    for (const id of ids) this.docs.add(id)
    for (const id of await promptsReferencing(this.db, ids)) this.docs.add(id)
    for (const id of await liveSkillIdsByAuthor(this.db, userId)) this.skillDocs.add(id)
    this.lists = this.skills = this.search = true
  }

  /**
   * Puts a creator's picture on the site (before anything that shows it is written) and takes down the one before. The
   * folder is theirs alone, so whatever else is in it can go, whichever run failed halfway before this one.
   */
  async syncAvatar(userId: string) {
    const [user] = await creatorsById(this.db, [userId])
    if (!user) return
    let live: string | null = null
    if (user.avatar) {
      const publicKey = FILE_PATHS.avatar(avatarFolder(user.id), user.avatar)
      const privateKey = avatarKey(user.id, user.avatar)
      if (this.writer.has(publicKey) || (await this.storage.headPrivate(privateKey))) {
        const { contentType } = IMAGE_FORMATS[avatarFormat(user.avatar)]
        await this.writer.image(privateKey, publicKey, contentType, CACHE.avatar)
        live = user.avatar
      } else {
        // Replaced or removed since this run read the row: that change has its own event, for this run or the next.
        this.deps.log.warn('A picture was gone before it was published', { userId })
      }
    }
    await this.setLiveAvatar(user, live)
  }

  /**
   * What the public files may show from now on, and nothing else left in the creator's folder. (The CDN drops a deleted
   * picture within the hour by itself: CACHE.avatar.)
   */
  async setLiveAvatar(user: CreatorRow, live: string | null) {
    const folder = FILE_PATHS.avatarFolder(avatarFolder(user.id))
    for (const key of this.writer.keys()) {
      if (key.startsWith(folder) && key !== `${folder}${live}`) await this.writer.delete(key)
    }
    if (live !== user.avatar_live) await markAvatarLive(this.db, user.id, live)
  }

  /** Recomputes "More like this" for `ids`; pages whose list changed get rewritten. */
  async refreshRelated(ids: string[]) {
    if (!ids.length) return
    const index = await this.relatedIndex()
    const saved = await getRelated(this.db, ids)
    for (const id of ids) {
      if (!index.has(id)) continue
      const related = index.related(id, FEED_LIMITS.related)
      if ((saved.get(id) ?? []).join(',') === related.join(',')) continue
      await saveRelated(this.db, id, related, this.now)
      this.docs.add(id)
    }
  }

  /* ---------------------------------------------------------------- scheduled work */

  async rebuildStep() {
    const forced = this.force.includes('rebuild')
    let state = await getState<RebuildState>(this.db, STATE.rebuild)
    const stale = state?.done && this.now.getTime() - Date.parse(state.completedAt ?? '') >= 7 * DAY
    if (!state || stale || forced) state = { startedAt: this.now.toISOString(), cursor: '', done: false }
    if (state.done) return
    this.tasks.push('rebuild')
    const batch = await publishedIdsAfter(this.db, state.cursor, PUBLISHER.weeklyBatchSize)
    for (const id of batch) this.docs.add(id)
    if (batch.length < PUBLISHER.weeklyBatchSize) {
      // Last batch: everything else, then delete what shouldn't exist.
      for (const id of await liveSkillIds(this.db)) this.skillDocs.add(id)
      this.allCreators = this.search = this.sitemap = this.lists = this.skills = this.sweep = true
      this.nextRebuild = { ...state, cursor: '', done: true, completedAt: this.now.toISOString() }
    } else {
      this.nextRebuild = { ...state, cursor: batch.at(-1)! }
    }
  }

  async hourly() {
    this.tasks.push('hourly')
    const { db, now } = this
    // Creators whose counters moved since the last time: their totals and badges. (Unchanged files aren't rewritten.)
    const last = await getState<{ at?: string }>(db, STATE.hourly)
    if (last?.at) for (const id of await creatorIdsWithNewStats(db, new Date(last.at))) this.creators.add(id)
    else this.allCreators = true

    // "More like this": a different 24th of all prompts each hour, so every list is refreshed daily.
    const ids = await publishedPromptIds(db)
    const slice = now.getUTCHours() % PUBLISHER.relatedSlices
    await this.refreshRelated(ids.filter((_, i) => i % PUBLISHER.relatedSlices === slice))
    this.sitemap = true

    // Everything live has its images out. (Not so if its change was applied by a publisher from before skills had images,
    // or if one of those swept them away: a deploy that was rolled back.)
    const lost = new Map<string, ItemKind>()
    for (const image of await liveImageRefs(db)) {
      if (!image.published || !this.isOut(publicImageKeys(image.item_id, image))) lost.set(image.item_id, image.kind)
    }
    for (const [id, kind] of lost) await (kind === 'prompt' ? this.publish(id) : this.publishSkill(id))

    await deleteExpiredCounters(db, now)
    await deleteHourlyBefore(db, addMs(now, -PUBLISHER.hourlyStatsKeepDays * DAY))
    const stale = await retireStaleUploads(db, addMs(now, -UPLOADS.unattachedHours * HOUR), 500)
    await mapLimit(stale, CONCURRENCY, async (upload) => {
      await this.storage.deletePrivate(upload.full_key)
      await this.storage.deletePrivate(upload.thumb_key)
    })
  }

  async daily() {
    this.tasks.push('daily')
    const day = utcDay(this.now)
    await deleteSeenBefore(this.db, day)
    // The "prompts waiting for review" note. The ops Lambda emails it (the publisher has no internet access).
    const pending = await pendingCount(this.db)
    if (pending > 0) {
      await this.storage.putPrivate(`ops/digest/${day}.json`, JSON.stringify({ day, pending }), 'application/json')
    }
    this.deps.log.info('Daily digest', { pending })
  }

  /* ---------------------------------------------------------------- files */

  async cards(ids: Iterable<string>): Promise<Map<string, Card>> {
    const rows = await loadCards(this.db, [...new Set(ids)])
    return new Map(rows.map((row) => [row.id, toCard(row, this.storage)]))
  }

  /**
   * Every feed: each sort × all, each type and the admin's choice, 20 cards a page, with as many pages as it takes. Every
   * live prompt is on every list it belongs to (All has all of them, whatever their type), so nothing approved goes
   * missing.
   */
  async writeLists() {
    this.tasks.push('ranking')
    const { pageSize, trendingSize } = FEED_LIMITS
    const inputs = await rankInputs(this.db, this.now)
    const byId = new Map(inputs.map((i) => [i.id, i]))
    const files: Array<{ key: string; ids: string[]; content: (items: Card[]) => Record<string, unknown> }> = []
    const feedKeys = this.writer.keys().filter((key) => key.startsWith('data/feed/'))

    for (const sort of SORT_KEYS) {
      const ordered = sortIds(inputs, sort)
      for (const type of FEED_SCOPES) {
        const ids = ordered.filter((id) => {
          const input = byId.get(id)!
          return type === 'all' || (type === 'choice' ? input.adminChoice : input.type === type)
        })
        const pages = Math.max(1, Math.ceil(ids.length / pageSize))
        for (let page = 1; page <= pages; page++) {
          files.push({
            key: FILE_PATHS.feed(sort, type, page),
            ids: ids.slice((page - 1) * pageSize, page * pageSize),
            content: (items) => ({ sort, type, page, pages, total: ids.length, items }),
          })
        }
        // A list that got shorter: its old last pages go.
        const folder = FILE_PATHS.feedPages(sort, type)
        for (const key of feedKeys) {
          if (key.startsWith(folder) && Number.parseInt(key.slice(folder.length), 10) > pages) {
            await this.writer.delete(key)
          }
        }
      }
    }
    for (const window of TREND_WINDOWS) {
      files.push({
        key: FILE_PATHS.trending(window),
        ids: windowOrder(inputs, window, trendingSize),
        content: (items) => ({ window, items: items.map((card, i) => ({ ...card, rank: i + 1 })) }),
      })
    }

    const cards = await this.cards(files.flatMap((f) => f.ids))
    await mapLimit(files, CONCURRENCY, (file) =>
      this.writer.json(file.key, file.content(file.ids.flatMap((id) => cards.get(id) ?? [])), CACHE.lists),
    )
    this.feedKeys = new Set(files.map((f) => f.key))
  }

  async writeDocs() {
    const ids = [...this.docs]
    for (let i = 0; i < ids.length; i += DOC_BATCH) {
      const rows = await loadCards(this.db, ids.slice(i, i + DOC_BATCH))
      const live = rows.map((r) => r.id)
      const related = await getRelated(this.db, live)
      const missing = live.filter((id) => !related.has(id))
      if (missing.length) {
        const index = await this.relatedIndex()
        for (const id of missing) {
          const list = index.related(id, FEED_LIMITS.related)
          await saveRelated(this.db, id, list, this.now)
          related.set(id, list)
        }
      }
      const relatedCards = await this.cards([...related.values()].flat())
      await mapLimit(rows, CONCURRENCY, async (row) => {
        const prompt = toDetail(row, this.storage)
        const more = (related.get(row.id) ?? []).flatMap((id) => relatedCards.get(id) ?? [])
        await this.writer.json(FILE_PATHS.prompt(row.id), { prompt, related: more }, CACHE.data)
        await this.writer.text(
          FILE_PATHS.og(row.id),
          ogPage(prompt, this.deps.config.PUBLIC_BASE_URL),
          'text/html; charset=utf-8',
          CACHE.og,
        )
      })
    }
  }

  /** Every live skill's card in one file, most popular first (the points prompts are ranked by), newer first on ties. */
  async writeSkillList() {
    const score = (row: SkillCardRow) => points(row.impressions, row.used)
    // (Newest first already, and the sort is stable.)
    const rows = (await loadSkills(this.db)).sort((a, b) => score(b) - score(a))
    await this.writer.json(FILE_PATHS.skills, { items: rows.map((row) => toSkillCard(row, this.storage)) }, CACHE.lists)
  }

  async writeSkillDocs() {
    const rows = await loadSkills(this.db, [...this.skillDocs])
    await mapLimit(rows, CONCURRENCY, async (row) => {
      const skill = toSkillDetail(row, this.storage)
      await this.writer.json(FILE_PATHS.skill(row.id), { skill }, CACHE.data)
      await this.writer.text(
        FILE_PATHS.og(row.id),
        skillOgPage(skill, this.deps.config.PUBLIC_BASE_URL),
        'text/html; charset=utf-8',
        CACHE.og,
      )
    })
  }

  async writeCreators() {
    const ids = new Set(this.creators)
    if (this.allCreators) for (const id of await creatorIdsWithPublished(this.db)) ids.add(id)
    const all = [...ids]
    const shown = new Set<string>()
    for (let i = 0; i < all.length; i += PUBLISHER.creatorBatch) {
      const creators = await creatorsById(this.db, all.slice(i, i + PUBLISHER.creatorBatch))
      const cards = await loadCardsByAuthors(
        this.db,
        creators.map((c) => c.id),
      )
      const skills = await loadSkillsByAuthors(
        this.db,
        creators.map((c) => c.id),
      )
      const stats = await statsOfPrompts(
        this.db,
        [...cards.values()].flat().map((row) => row.id),
      )
      await mapLimit(creators, CONCURRENCY, async (creator) => {
        const key = FILE_PATHS.creator(creator.handle)
        const rows = cards.get(creator.id) ?? []
        const theirSkills = skills.get(creator.id) ?? []
        if (!rows.length && !theirSkills.length) {
          // Nothing of theirs is on the site (any more): no page, and no picture.
          if (this.writer.has(key)) await this.writer.delete(key, { invalidate: true })
          await this.setLiveAvatar(creator, null)
          return
        }
        shown.add(creator.handle)
        const content = {
          profile: toProfile(creator, this.storage),
          ...summarizeCreator(rows.map((row) => toCreatorItem(row, stats.get(row.id)))),
          prompts: rows.map((row) => toCard(row, this.storage)),
          skills: theirSkills.length ? theirSkills.map((row) => toSkillCard(row, this.storage)) : undefined,
        }
        await this.writer.json(key, content, CACHE.data)
      })
    }
    // A creator who changed handle: their old page goes, unless someone else now publishes under it.
    for (const handle of this.oldHandles) {
      if (shown.has(handle)) continue
      const owner = await findUserByHandle(this.db, handle)
      if (owner && (await countPublishedByAuthor(this.db, owner.id)) > 0) continue
      await this.writer.delete(FILE_PATHS.creator(handle), { invalidate: true })
    }
  }

  async writeSearch() {
    const items = (await loadCards(this.db)).map((row) => toCard(row, this.storage))
    await this.writer.json(FILE_PATHS.searchIndex, { items }, CACHE.search)
  }

  async writeSitemap() {
    const xml = sitemap(this.deps.config.PUBLIC_BASE_URL, await sitemapEntries(this.db))
    await this.writer.text(FILE_PATHS.sitemap, xml, 'application/xml', CACHE.sitemap)
  }

  /** Deletes every public file that no longer matches anything in the database. */
  async sweepOrphans() {
    this.tasks.push('sweep')
    const expected = new Set<string>([
      FILE_PATHS.siteStats,
      FILE_PATHS.promptStats,
      FILE_PATHS.searchIndex,
      FILE_PATHS.skills,
      FILE_PATHS.skillStats,
      FILE_PATHS.sitemap,
      ...this.feedKeys,
    ])
    for (const id of await liveSkillIds(this.db)) {
      expected.add(FILE_PATHS.skill(id))
      expected.add(FILE_PATHS.og(id))
    }
    for (const id of await publishedPromptIds(this.db)) {
      expected.add(FILE_PATHS.prompt(id))
      expected.add(FILE_PATHS.og(id))
    }
    for (const image of await liveImageRefs(this.db)) {
      if (!image.published) continue
      const { full, thumb } = publicImageKeys(image.item_id, image)
      expected.add(full).add(thumb)
    }
    for (const creator of (await sitemapEntries(this.db)).creators) expected.add(FILE_PATHS.creator(creator.handle))
    for (const user of await publishedAvatarRefs(this.db)) {
      expected.add(FILE_PATHS.avatar(avatarFolder(user.id), user.avatar_live))
    }
    for (const key of this.writer.keys()) {
      if (!expected.has(key)) await this.writer.delete(key, { invalidate: true })
    }
  }
}
