import type { Config } from '../config'
import { LocalStorage } from './local'
import type { Storage } from './types'

export type { PresignedUpload, PutOptions, Storage } from './types'
export { LocalStorage }

export async function createStorage(config: Config): Promise<Storage> {
  if (config.STORAGE_MODE === 'local') {
    return new LocalStorage(config.LOCAL_DATA_DIR, { signingSecret: config.DEV_AUTH_SECRET })
  }
  if (!config.PUBLIC_BUCKET || !config.PRIVATE_BUCKET) {
    throw new Error('PUBLIC_BUCKET and PRIVATE_BUCKET are required when STORAGE_MODE=s3')
  }
  const { S3Storage } = await import('./s3')
  return new S3Storage({
    publicBucket: config.PUBLIC_BUCKET,
    privateBucket: config.PRIVATE_BUCKET,
    region: config.AWS_REGION,
  })
}

/** Cache headers per kind of public file. */
export const CACHE = {
  /** Prompt pages, creator pages: short, so changes show within about a minute. */
  data: 'public, max-age=10, s-maxage=30, stale-while-revalidate=60',
  /**
   * Feeds and the Trending lists. The All list is the busiest file on the site, so the CDN nearly always holds a
   * copy, while a category opened for the first time comes fresh from storage: with long cache times All could
   * miss a new prompt that its category already shows. The CDN keeps these 10 s (plus up to 20 s while it
   * fetches the new version), so every list catches up within about 30 s of the publisher's run. Browsers check
   * with the CDN each time (a tiny 304 when nothing changed). Reaching S3 a few times a minute per file is free
   * in practice: GETs cost $0.0004 per 1,000.
   */
  lists: 'public, max-age=0, s-maxage=10, stale-while-revalidate=20',
  stats: 'public, max-age=20, s-maxage=30, stale-while-revalidate=30',
  search: 'public, max-age=60, s-maxage=300, stale-while-revalidate=300',
  og: 'public, max-age=300, s-maxage=600',
  sitemap: 'public, max-age=3600',
  /** Image files never change (a new image gets a new name). */
  image: 'public, max-age=31536000, immutable',
  /**
   * Neither do creators' pictures. But they can be replaced and removed as often as their rate limit allows, and
   * CDN invalidations cost money past 1,000 a month: an hour in the CDN, and a picture that is gone is gone there too,
   * without one. (Only the admin's removals are invalidated, to take effect at once.)
   */
  avatar: 'public, max-age=86400, s-maxage=3600',
} as const
