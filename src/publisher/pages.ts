/** The two non-JSON files: link-preview pages and the sitemap. All user text is escaped. */
import { type Credit, creditByline } from '../contract/credit'
import type { PromptDetail, PublicImage, SkillDetail } from '../contract/schemas'

const SITE_NAME = 'Underrated Prompts'

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export const promptPath = (prompt: { id: string; slug: string }) => `/p/${prompt.slug}-${prompt.id}`
export const skillPath = (skill: { id: string; slug: string }) => `/skills/${skill.slug}-${skill.id}`

interface PreviewImage {
  url: string
  width: number
  height: number
  alt: string
}

/** Who made it, in the words its page has under the title: the credit and who posted it, or whoever did both. */
function byLines({ credit, author }: { credit?: Credit; author: { displayName: string; handle: string } }): string[] {
  const poster = `${author.displayName} @${author.handle}`
  return credit ? [creditByline(credit), `Posted by ${poster}`] : [`By ${poster}`]
}

/** The first thing it made, or else its first image. */
const coverOf = (images: readonly PublicImage[] = []) => images.find((i) => i.role === 'result') ?? images[0]

/** What link previews (chat apps, social sites) read for a prompt. */
export function ogPage(prompt: PromptDetail, baseUrl: string): string {
  return previewPage(baseUrl, {
    path: promptPath(prompt),
    title: prompt.title,
    heading: prompt.title,
    description: prompt.whatItDoes,
    by: byLines(prompt),
    image: coverOf(prompt.images),
  })
}

/** The same for a skill. */
export function skillOgPage(skill: SkillDetail, baseUrl: string): string {
  return previewPage(baseUrl, {
    path: skillPath(skill),
    title: `${skill.name} (agent skill)`,
    heading: skill.name,
    description: skill.whatItDoes,
    by: byLines(skill),
    image: coverOf(skill.images),
  })
}

/**
 * People who open a preview page are sent on to the real one. Its body is the head of that one: the title, what it does and
 * the byline.
 */
function previewPage(
  baseUrl: string,
  item: { path: string; title: string; heading: string; description: string; by: string[]; image?: PreviewImage },
): string {
  const { image } = item
  const base = baseUrl.replace(/\/+$/, '')
  const url = escapeHtml(`${base}${item.path}`)
  const path = escapeHtml(item.path)
  const title = escapeHtml(item.title)
  const description = escapeHtml(item.description)
  const lines = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${title} · ${SITE_NAME}</title>`,
    `<meta name="description" content="${description}">`,
    `<link rel="canonical" href="${url}">`,
    '<meta property="og:type" content="article">',
    `<meta property="og:site_name" content="${SITE_NAME}">`,
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
    `<meta property="og:url" content="${url}">`,
  ]
  if (image) {
    lines.push(
      `<meta property="og:image" content="${escapeHtml(`${base}${image.url}`)}">`,
      `<meta property="og:image:width" content="${image.width}">`,
      `<meta property="og:image:height" content="${image.height}">`,
      `<meta property="og:image:alt" content="${escapeHtml(image.alt || item.title)}">`,
      '<meta name="twitter:card" content="summary_large_image">',
    )
  } else {
    lines.push('<meta name="twitter:card" content="summary">')
  }
  lines.push(
    `<meta http-equiv="refresh" content="0; url=${path}">`,
    '</head>',
    '<body>',
    `<h1><a href="${path}">${escapeHtml(item.heading)}</a></h1>`,
    `<p>${description}</p>`,
    ...item.by.map((line) => `<p>${escapeHtml(line)}</p>`),
    '</body>',
    '</html>',
    '',
  )
  return lines.join('\n')
}

export function sitemap(
  baseUrl: string,
  entries: {
    prompts: Array<{ id: string; slug: string; published_at: Date }>
    skills: Array<{ id: string; slug: string; published_at: Date }>
    creators: Array<{ handle: string; last_published: Date }>
  },
): string {
  const base = baseUrl.replace(/\/+$/, '')
  const url = (path: string, lastmod?: Date) => {
    const date = lastmod ? `<lastmod>${lastmod.toISOString().slice(0, 10)}</lastmod>` : ''
    return `  <url><loc>${escapeHtml(`${base}${path}`)}</loc>${date}</url>`
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    url('/'),
    url('/trending'),
    url('/skills'),
    ...entries.prompts.map((p) => url(promptPath(p), p.published_at)),
    ...entries.skills.map((s) => url(skillPath(s), s.published_at)),
    ...entries.creators.map((c) => url(`/u/${encodeURIComponent(c.handle)}`, c.last_published)),
    '</urlset>',
    '',
  ].join('\n')
}
