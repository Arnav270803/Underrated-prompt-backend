/** The two non-JSON files: link-preview pages and the sitemap. All user text is escaped. */
import type { PromptDetail } from '../contract/schemas'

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

/**
 * What link previews (chat apps, social sites) read for a prompt. People who open it are sent on to the
 * real page.
 */
export function ogPage(prompt: PromptDetail, baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  const url = escapeHtml(`${base}${promptPath(prompt)}`)
  const path = escapeHtml(promptPath(prompt))
  const image = prompt.images.find((i) => i.role === 'result') ?? prompt.images[0]
  const title = escapeHtml(prompt.title)
  const description = escapeHtml(prompt.whatItDoes)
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
      `<meta property="og:image:alt" content="${escapeHtml(image.alt || prompt.title)}">`,
      '<meta name="twitter:card" content="summary_large_image">',
    )
  } else {
    lines.push('<meta name="twitter:card" content="summary">')
  }
  lines.push(
    `<meta http-equiv="refresh" content="0; url=${path}">`,
    '</head>',
    '<body>',
    `<p><a href="${path}">${title}</a> by ${escapeHtml(prompt.author.displayName)}</p>`,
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
    ...entries.prompts.map((p) => url(promptPath(p), p.published_at)),
    ...entries.creators.map((c) => url(`/u/${encodeURIComponent(c.handle)}`, c.last_published)),
    '</urlset>',
    '',
  ].join('\n')
}
