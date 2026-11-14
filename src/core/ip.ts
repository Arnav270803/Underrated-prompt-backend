import { hmacBase64Url } from './hash'

export type IpSource = 'cloudfront-viewer-address' | 'x-forwarded-for' | 'socket' | 'none'

type HeaderGetter = (name: string) => string | undefined

/**
 * The visitor's IP address.
 *  1. CloudFront-Viewer-Address (set by CloudFront; visitors can't fake it).
 *  2. X-Forwarded-For, counting `trustedHops` entries from the right (the proxies we run add those).
 *  3. The socket address (local development).
 */
export function clientIp(
  header: HeaderGetter,
  socketIp: string | undefined,
  trustedHops: number,
): { ip: string; source: IpSource } {
  const viewer = header('cloudfront-viewer-address')
  if (viewer) {
    // "198.51.100.10:46532" or "2001:db8::1:46532": the port is after the last colon.
    const cut = viewer.lastIndexOf(':')
    const ip = (cut > 0 ? viewer.slice(0, cut) : viewer).replace(/^\[|\]$/g, '')
    if (ip) return { ip, source: 'cloudfront-viewer-address' }
  }
  if (trustedHops > 0) {
    const chain = (header('x-forwarded-for') ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
    const ip = chain[chain.length - trustedHops]
    if (ip) return { ip, source: 'x-forwarded-for' }
  }
  if (socketIp) return { ip: socketIp.replace(/^::ffff:/, ''), source: 'socket' }
  return { ip: '0.0.0.0', source: 'none' }
}

/**
 * IP addresses are never stored. Limits use this scrambled form, whose key changes every day,
 * so yesterday's hashes can't be linked to today's.
 */
export function ipHash(ip: string, secret: string, day: string): string {
  return hmacBase64Url(`${secret}:${day}`, ip).slice(0, 22)
}

const BOT =
  /bot|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|embedly|quora link|whatsapp|telegram/i

export function looksLikeBot(userAgent: string | undefined): boolean {
  return !userAgent || BOT.test(userAgent)
}
