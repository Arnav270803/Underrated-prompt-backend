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

// Telegram's link-preview fetcher ("TelegramBot") is caught by "bot". "Telegram" alone would also catch people
// reading the site in Telegram's in-app browser on Android, whose user agent ends in "Telegram-Android/…".
const BOT = /bot|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|embedly|quora link|whatsapp/i
// Scripts, command-line tools and health checks, by what they call themselves unless told otherwise. Only at the start:
// every browser, in-app ones included, starts with "Mozilla/" (Opera Mini with "Opera/").
const TOOL =
  /^(curl|wget|python|aiohttp|go-http-client|java|okhttp|apache-httpclient|axios|node|undici|got|libwww|ruby|php|dart|k6|postmanruntime|insomnia|httpie|elb-healthchecker|amazon-route53|pingdom|uptime)\b/i

export function looksLikeBot(userAgent: string | undefined): boolean {
  return !userAgent || BOT.test(userAgent) || TOOL.test(userAgent)
}

/** The user-agent token of this project's own test tools (scripts/smoke.ts). */
export const TEST_CLIENT_TOKEN = 'underrated-smoke'

/**
 * This project's own smoke test. The server registers its browser (so likes and copies can be tried) but never
 * counts it as a visitor, shows it as live, or counts its impressions, uses and copies. Claiming to be one only takes
 * your own browser out of the counts, so there's nothing to gain by faking it.
 */
export function isTestClient(userAgent: string | undefined): boolean {
  return Boolean(userAgent?.toLowerCase().includes(TEST_CLIENT_TOKEN))
}
