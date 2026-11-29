/**
 * The licence gate: what may be imported. Anything that isn't clearly allowed is refused, with the reason.
 *   1. what is never imported, whatever its licence says
 *   2. what the catalog itself says to skip
 *   3. what the catalog says the licence is
 *   4. what the licence file at that very commit says: it decides
 */
import { copyrightLines, detectLicense, mayRedistribute } from '../../src/core/licences'

/** Never imported: the owner's decision, or no licence at all. */
export const ALWAYS_SKIP: Readonly<Record<string, string>> = {
  'lieflat-charts': 'Never imported: PolyForm Noncommercial 1.0.0, so not for public redistribution here.',
  'geo-sleuth': 'Never imported: finding where a photo was taken can be misused to locate people (owner’s decision).',
  'excuse-agent': 'Never imported: the repository has no licence file.',
  'Mr. Ranedeer AI Tutor': 'Never imported: the repository has no licence file. A link only, in the source report.',
}

export interface CatalogEntry {
  /** A prompt's title, or a skill's name. */
  name: string
  /** As the catalog has it: "MIT", "MIT (code), CC0 (sounds)", "none detected". */
  license: string
  skipReason?: string
}

/** Why it isn't imported, going by the catalog alone. Null: its licence file decides. */
export function refusedByCatalog({ name, license, skipReason }: CatalogEntry): string | null {
  const never = Object.entries(ALWAYS_SKIP).find(([skipped]) => skipped.toLowerCase() === name.trim().toLowerCase())
  if (never) return never[1]
  if (skipReason) return skipReason
  if (!license.trim() || /\bnone\b|unknown|unclear|not detected/i.test(license))
    return 'No licence, so nothing allows posting it.'
  if (/non-?commercial|\bNC\b|no-?deriv|\bND\b|proprietary|all rights reserved/i.test(license)) {
    return `${license} doesn’t allow public redistribution.`
  }
  return null
}

export type Verdict = { ok: true; license: string; copyright: string[]; note?: string } | { ok: false; reason: string }

/** The first licence a catalog names, in SPDX terms ("MIT (code), CC0 (sounds)" → "MIT"). */
const claimed = (license: string) => license.split(/[\s,(]/)[0]!

/**
 * What the licence file decides. `file` is its name, for the reason. (A licence that differs from the catalog's is fine
 * as long as it allows redistribution: the file's is the one that counts, and the difference is noted.)
 */
export function judge(entry: CatalogEntry, file: { name: string; text: string } | null): Verdict {
  const refused = refusedByCatalog(entry)
  if (refused) return { ok: false, reason: refused }
  if (!file) return { ok: false, reason: 'The repository has no licence file at the pinned commit.' }
  const license = detectLicense(file.text)
  if (!license) return { ok: false, reason: `${file.name} isn’t a licence this can make out.` }
  if (!mayRedistribute(license)) {
    return { ok: false, reason: `${file.name} says ${license}, which doesn’t allow public redistribution.` }
  }
  const expected = claimed(entry.license)
  return {
    ok: true,
    license,
    copyright: copyrightLines(file.text),
    ...(license !== expected &&
      !entry.license.includes(license) && { note: `The catalog says ${entry.license}; ${file.name} says ${license}.` }),
  }
}

/** Where licence files are, in the order they are tried. */
export const LICENSE_FILES = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE', 'COPYING', 'UNLICENSE']

/* ---------------------------------------------------------------- what the licence asks to keep with a copy */

const CC_URL: Record<string, string> = {
  'CC0-1.0': 'https://creativecommons.org/publicdomain/zero/1.0/',
  'CC-BY-3.0': 'https://creativecommons.org/licenses/by/3.0/',
  'CC-BY-4.0': 'https://creativecommons.org/licenses/by/4.0/',
  'CC-BY-SA-3.0': 'https://creativecommons.org/licenses/by-sa/3.0/',
  'CC-BY-SA-4.0': 'https://creativecommons.org/licenses/by-sa/4.0/',
}

/** Creative Commons licences are linked where they live, others in the repository. */
export const licenseUrl = (license: string, fileUrl: string) => CC_URL[license] ?? fileUrl

export interface NoticeInput {
  license: string
  /** The licence file's text, as it is. */
  text: string
  /** The copyright line in the source file itself, if it has one. */
  copyright?: string | null
  /** The repository's NOTICE file, as it is. */
  noticeFile?: string | null
  /** Who made it, for licences that ask for that (Creative Commons). */
  authors: string[]
  sourceUrl: string
  /** Words the licensor asks for, as they wrote them. */
  asked?: string
}

const APACHE = `Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with the License. You may obtain a copy of the License at https://www.apache.org/licenses/LICENSE-2.0. Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the specific language governing permissions and limitations under the License.`

/**
 * The notice to keep with the text: the whole licence where it is short and says so (MIT, BSD), the copyright line and
 * the licence's own short notice (Apache), a NOTICE file in full, the attribution Creative Commons asks for.
 */
export function licenseNotice(input: NoticeInput): string {
  const { license, text, authors, sourceUrl } = input
  const parts: string[] = []
  if (license === 'Apache-2.0') {
    const lines = new Set([...(input.copyright ? [input.copyright] : []), ...copyrightLines(text)])
    parts.push(...lines, APACHE)
  } else if (license === 'CC0-1.0') {
    parts.push(
      'Dedicated to the public domain under CC0 1.0 Universal. Nothing is asked for; the credit is a courtesy.',
    )
  } else if (license.startsWith('CC-BY')) {
    const url = CC_URL[license]
    parts.push(input.asked ?? `By ${authors.join(', ')}.`, `Source: ${sourceUrl}`, `Licence: ${license} (${url})`)
  } else {
    parts.push(text.trim())
  }
  if (input.noticeFile) parts.push(`NOTICE file of the repository:\n\n${input.noticeFile.trim()}`)
  return parts.join('\n\n')
}
