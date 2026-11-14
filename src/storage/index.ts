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
  /** Feeds, prompt pages, creator pages: short, so changes show within about a minute. */
  data: 'public, max-age=10, s-maxage=30, stale-while-revalidate=60',
  stats: 'public, max-age=20, s-maxage=30, stale-while-revalidate=30',
  search: 'public, max-age=60, s-maxage=300, stale-while-revalidate=300',
  og: 'public, max-age=300, s-maxage=600',
  sitemap: 'public, max-age=3600',
  /** Image files never change (a new image gets a new name). */
  image: 'public, max-age=31536000, immutable',
} as const
