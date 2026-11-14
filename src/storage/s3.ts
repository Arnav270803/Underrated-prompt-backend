import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { createPresignedPost } from '@aws-sdk/s3-presigned-post'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { randomId } from '../core/ids'
import type { PresignedUpload, PutOptions, Storage } from './types'

function isMissing(error: unknown): boolean {
  const name = (error as { name?: string })?.name
  return (
    name === 'NoSuchKey' ||
    name === 'NotFound' ||
    (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 404
  )
}

/** The two S3 buckets. Inside the VPC this goes through the free S3 gateway endpoint. */
export class S3Storage implements Storage {
  readonly #s3: S3Client
  readonly #public: string
  readonly #private: string

  constructor(options: { publicBucket: string; privateBucket: string; region: string; client?: S3Client }) {
    this.#s3 = options.client ?? new S3Client({ region: options.region })
    this.#public = options.publicBucket
    this.#private = options.privateBucket
  }

  async putPublic(key: string, body: string | Uint8Array, options: PutOptions) {
    await this.#s3.send(
      new PutObjectCommand({
        Bucket: this.#public,
        Key: key,
        Body: body,
        ContentType: options.contentType,
        CacheControl: options.cacheControl,
      }),
    )
  }

  async deletePublic(key: string) {
    await this.#s3.send(new DeleteObjectCommand({ Bucket: this.#public, Key: key }))
  }

  async copyToPublic(privateKey: string, publicKey: string, options: PutOptions) {
    await this.#s3.send(
      new CopyObjectCommand({
        Bucket: this.#public,
        Key: publicKey,
        CopySource: `${this.#private}/${privateKey.split('/').map(encodeURIComponent).join('/')}`,
        MetadataDirective: 'REPLACE',
        ContentType: options.contentType,
        CacheControl: options.cacheControl,
      }),
    )
  }

  async putPrivate(key: string, body: string | Uint8Array, contentType: string) {
    await this.#s3.send(new PutObjectCommand({ Bucket: this.#private, Key: key, Body: body, ContentType: contentType }))
  }

  async readPrivate(key: string, range?: { start: number; end: number }) {
    try {
      const result = await this.#s3.send(
        new GetObjectCommand({
          Bucket: this.#private,
          Key: key,
          Range: range ? `bytes=${range.start}-${range.end}` : undefined,
        }),
      )
      const bytes = result.Body ? await result.Body.transformToByteArray() : new Uint8Array()
      const total = result.ContentRange?.split('/')[1]
      const size = total && total !== '*' ? Number(total) : (result.ContentLength ?? bytes.length)
      return { bytes, size }
    } catch (error) {
      if (isMissing(error)) return null
      throw error
    }
  }

  async headPrivate(key: string) {
    try {
      const result = await this.#s3.send(new HeadObjectCommand({ Bucket: this.#private, Key: key }))
      return { size: result.ContentLength ?? 0 }
    } catch (error) {
      if (isMissing(error)) return null
      throw error
    }
  }

  async deletePrivate(key: string) {
    await this.#s3.send(new DeleteObjectCommand({ Bucket: this.#private, Key: key }))
  }

  async presignUpload(
    key: string,
    options: { contentType: string; maxBytes: number; expiresSeconds: number },
  ): Promise<PresignedUpload> {
    const { url, fields } = await createPresignedPost(this.#s3, {
      Bucket: this.#private,
      Key: key,
      Fields: { 'Content-Type': options.contentType },
      Conditions: [
        ['content-length-range', 1, options.maxBytes],
        ['eq', '$Content-Type', options.contentType],
      ],
      Expires: options.expiresSeconds,
    })
    return { url, fields }
  }

  presignGet(key: string, expiresSeconds: number) {
    return getSignedUrl(this.#s3, new GetObjectCommand({ Bucket: this.#private, Key: key }), {
      expiresIn: expiresSeconds,
    })
  }

  publicUrl(key: string) {
    return `/${key}`
  }

  /**
   * The publisher runs in the private network and can't reach CloudFront's API, so it leaves a note in the
   * private bucket; the ops function (outside the network) turns notes into CDN invalidations.
   */
  async requestInvalidation(paths: string[]) {
    if (!paths.length) return
    await this.putPrivate(
      `ops/invalidations/${Date.now()}-${randomId(6)}.json`,
      JSON.stringify({ paths: paths.map((p) => (p.startsWith('/') ? p : `/${p}`)) }),
      'application/json',
    )
  }
}
