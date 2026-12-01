/**
 * Credits: who made a prompt or a skill, when it isn't the poster's own work, and how that is put into words. The link
 * previews (backend), the cards and pages (frontend) and the import script say it the same way.
 *
 * Pure, and with no imports at run time, so the tests on both sides can load it as it is.
 */

/** One of the people (or organisations) who made it. */
export interface CreditAuthor {
  /** A handle ("danielmiessler") or a name ("Ben Camp"). */
  name: string
  /** Their profile, if it is known. */
  url?: string
}

/** What a card needs. Everything but the authors is optional. */
export interface Credit {
  authors: CreditAuthor[]
  /** Exactly where it is from: for GitHub, the file at one commit. */
  sourceUrl?: string
  /** An SPDX name: "MIT", "Apache-2.0", "CC0-1.0", "CC-BY-4.0". */
  license?: string
}

/** What a page shows on top of that. */
export interface CreditDetail extends Credit {
  /** The licence's text. */
  licenseUrl?: string
  /** What differs from the source, in one sentence ("The file's YAML header is left out."). Nothing: nothing differs. */
  changes?: string
  /** What the licence asks to be kept with a copy: the copyright line, the permission notice, a NOTICE file. */
  notice?: string
}

const LICENSE_LABELS: Record<string, string> = {
  MIT: 'MIT licence',
  'Apache-2.0': 'Apache 2.0 licence',
  'BSD-2-Clause': 'BSD 2-Clause licence',
  'BSD-3-Clause': 'BSD 3-Clause licence',
  'CC0-1.0': 'CC0 1.0 (public domain)',
  'CC-BY-3.0': 'CC BY 3.0 licence',
  'CC-BY-4.0': 'CC BY 4.0 licence',
  'CC-BY-SA-3.0': 'CC BY-SA 3.0 licence',
  'CC-BY-SA-4.0': 'CC BY-SA 4.0 licence',
  Unlicense: 'Unlicense (public domain)',
}

/** "MIT licence", "CC0 1.0 (public domain)". An unknown name stays as it is. */
export function licenseLabel(license: string): string {
  return LICENSE_LABELS[license] ?? license
}

/** Short, for a card: "MIT", "Apache 2.0", "CC0", "CC BY 4.0". */
export function licenseShort(license: string): string {
  if (license === 'CC0-1.0') return 'CC0'
  return license
    .replace(/^CC-BY-SA-/, 'CC BY-SA ')
    .replace(/^CC-BY-/, 'CC BY ')
    .replace(/^Apache-/, 'Apache ')
}

/** "@danielmiessler" where the name is the account their link leads to, else the name as it is ("Ben Camp"). */
export function authorLabel({ name, url }: CreditAuthor): string {
  const account = /^https?:\/\/(?:www\.)?[^/]+\/@?([^/?#]+)\/?$/.exec(url ?? '')?.[1]
  return account && account.toLowerCase() === name.toLowerCase() ? `@${name}` : name
}

/** "@a", "@a and @b", "@a, @b and @c". */
export function authorList(authors: readonly CreditAuthor[]): string {
  const labels = authors.map(authorLabel)
  return labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}` : (labels[0] ?? '')
}

/** The first one, and how many more: "@a +2". For a card's narrow corner. */
export function authorsShort(authors: readonly CreditAuthor[]): string {
  const [first, ...others] = authors
  if (!first) return ''
  return others.length ? `${authorLabel(first)} +${others.length}` : authorLabel(first)
}

export interface CreditSource {
  /** "GitHub", or the site's host name. */
  site: string
  /** GitHub: "danielmiessler/Fabric". */
  repo?: string
  /** GitHub: the file in it. */
  path?: string
  /** GitHub: the commit, shortened ("77d64de"), or the branch. */
  ref?: string
}

const COMMIT = /^[0-9a-f]{40}$/

/** What a source's address says about it. Null: not an address. */
export function creditSource(sourceUrl: string | undefined): CreditSource | null {
  const match = /^https?:\/\/(?:www\.)?([^/?#]+)([^?#]*)/.exec(sourceUrl ?? '')
  if (!match) return null
  const [, host, path] = match
  if (host !== 'github.com') return { site: host! }
  const [owner, name, kind, ref, ...rest] = path!.split('/').filter(Boolean)
  if (!owner || !name) return { site: 'GitHub' }
  const source: CreditSource = { site: 'GitHub', repo: `${owner}/${name}` }
  if ((kind === 'blob' || kind === 'tree') && ref) {
    source.ref = COMMIT.test(ref) ? ref.slice(0, 7) : ref
    if (rest.length) source.path = rest.map(decode).join('/')
  }
  return source
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part)
  } catch {
    return part
  }
}

/** "danielmiessler/Fabric on GitHub", or the site's name: where a source is. Null: no address. */
export function sourceLabel(sourceUrl: string | undefined): string | null {
  const source = creditSource(sourceUrl)
  return source && (source.repo ? `${source.repo} on ${source.site}` : source.site)
}

/** "Originally by @danielmiessler · danielmiessler/Fabric on GitHub · MIT licence": the byline on its page. */
export function creditByline({ authors, sourceUrl, license }: Credit): string {
  const parts = [`Originally by ${authorList(authors)}`, sourceLabel(sourceUrl), license && licenseLabel(license)]
  return parts.filter(Boolean).join(' · ')
}

/** "Originally by @danielmiessler in danielmiessler/Fabric on GitHub, MIT licence": the whole credit as one sentence. */
export function creditSentence(credit: Credit): string {
  const source = creditSource(credit.sourceUrl)
  const where = source ? `${source.repo ? ` in ${source.repo}` : ''} on ${source.site}` : ''
  const license = credit.license ? `, ${licenseLabel(credit.license)}` : ''
  return `Originally by ${authorList(credit.authors)}${where}${license}`
}
