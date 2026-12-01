/** Small text helpers that must behave the same in the browser and on the server. */

const VARIABLE = String.raw`\{\{\s*([A-Za-z][\w .-]{0,30}?)\s*\}\}`

export type PromptSegment = { kind: 'text'; value: string } | { kind: 'var'; name: string; raw: string }

export function splitByVariables(text: string): PromptSegment[] {
  const parts: PromptSegment[] = []
  let last = 0
  for (const match of text.matchAll(new RegExp(VARIABLE, 'g'))) {
    const start = match.index ?? 0
    if (start > last) parts.push({ kind: 'text', value: text.slice(last, start) })
    parts.push({ kind: 'var', name: (match[1] ?? '').trim(), raw: match[0] })
    last = start + match[0].length
  }
  if (last < text.length) parts.push({ kind: 'text', value: text.slice(last) })
  return parts
}

/** Names of the {{blanks}} in a prompt, in order of first appearance. */
export function extractVariables(text: string): string[] {
  const names = new Set<string>()
  for (const part of splitByVariables(text)) if (part.kind === 'var') names.add(part.name)
  return [...names]
}

export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '')
  return slug || 'prompt'
}

export function normalizeTag(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/^#/, '')
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24)
}

/** Two prompts are "the same" if they match after lower-casing and collapsing whitespace. */
export function normalizeForDuplicateCheck(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * Characters nobody sees (control characters, zero-width ones, text direction overrides, "tags"), but not those that emoji
 * and some scripts are put together with. An agent reads them all the same: they could tell it what no reviewer saw.
 */
const HIDDEN = /(?!\n|\t|\u200C|\u200D|\uFE0E|\uFE0F)[\p{Cc}\p{DI}]/gu

export const withoutHidden = (text: string): string => text.replace(HIDDEN, '')

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

export const HANDLE_PATTERN = /^[a-z][a-z0-9._]{2,23}$/
export const TAG_PATTERN = /^[a-z0-9][a-z0-9-]{1,23}$/
export const PROMPT_ID_PATTERN = /^[0-9A-Za-z]{10}$/
export const UPLOAD_ID_PATTERN = /^[0-9A-Za-z]{16}$/
