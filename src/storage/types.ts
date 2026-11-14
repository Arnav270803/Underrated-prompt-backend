/**
 * File storage. Two places:
 *  - public: what the CDN serves (site data files, link previews, approved images)
 *  - private: creators' uploads and anything not yet approved; never reachable through the CDN
 */
export interface PresignedUpload {
  url: string
  fields: Record<string, string>
}

export interface PutOptions {
  contentType: string
  cacheControl: string
}

export interface Storage {
  putPublic(key: string, body: string | Uint8Array, options: PutOptions): Promise<void>
  deletePublic(key: string): Promise<void>
  /** Copies an approved private file to the public side. */
  copyToPublic(privateKey: string, publicKey: string, options: PutOptions): Promise<void>

  putPrivate(key: string, body: string | Uint8Array, contentType: string): Promise<void>
  /** Reads a private file, or just a byte range of it. Null if it doesn't exist. */
  readPrivate(key: string, range?: { start: number; end: number }): Promise<{ bytes: Uint8Array; size: number } | null>
  headPrivate(key: string): Promise<{ size: number } | null>
  deletePrivate(key: string): Promise<void>

  /** A short-lived form upload straight from the browser, restricted to one key, type and size. */
  presignUpload(
    key: string,
    options: { contentType: string; maxBytes: number; expiresSeconds: number },
  ): Promise<PresignedUpload>
  /** A short-lived link to view a private file (review queue, my submissions). */
  presignGet(key: string, expiresSeconds: number): Promise<string>

  /** The URL path the site uses for a public key, e.g. "/img/…". */
  publicUrl(key: string): string
  /** Asks the CDN to forget these paths (removed images). A no-op without a CDN. */
  requestInvalidation(paths: string[]): Promise<void>
}
