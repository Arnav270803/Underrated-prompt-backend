/**
 * The two non-JSON files: item pages and the sitemap. All user text is escaped.
 *
 * An item page (page/<id>.html, FILE_PATHS.og) is what every visitor to /p/<slug>-<id> or /skills/<slug>-<id> gets first, people and
 * bots alike (infra/router.ts): its own title, description, canonical link, link-preview tags, and the prompt's or
 * skill's text in plain HTML, inside #root. A small script then fetches /index.html (never cached) and adds the app's
 * stylesheet and scripts from it, so the app takes over #root as on any other page. Because the app's files are
 * looked up at view time, a frontend deploy never leaves these pages pointing at files that are gone.
 * The format is documented in ARCHITECTURE.md ("Item pages"); change both together.
 */
import { type Credit, creditByline } from '../contract/credit'
import type { PromptDetail, PublicImage, SkillDetail } from '../contract/schemas'

const SITE_NAME = 'Underrated Prompts'
/** Search engines show about this much of a description. */
export const DESCRIPTION_MAX = 160
/** The site's own share image (frontend/public/og-image.png), for anything without an image of its own. */
const DEFAULT_IMAGE = {
  url: '/og-image.png',
  width: 1200,
  height: 630,
  alt: 'Underrated Prompts: share and discover creative AI prompts',
}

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

/** One line, at most `max` characters, cut at a word with "…" when it is longer. */
export function summary(text: string, max = DESCRIPTION_MAX): string {
  const line = text.replace(/\s+/g, ' ').trim()
  if (line.length <= max) return line
  const cut = line.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s.,;:!?·-]+$/, '')}…`
}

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

const section = (heading: string, html: string) => `<section><h2>${escapeHtml(heading)}</h2>${html}</section>`
const pre = (field: string, text: string) => `<pre data-field="${field}">${escapeHtml(text)}</pre>`
const para = (field: string, text: string) => `<p data-field="${field}">${escapeHtml(text)}</p>`

/** A prompt's page. */
export function ogPage(prompt: PromptDetail, baseUrl: string): string {
  const content = [section('Prompt', pre('text', prompt.body))]
  if (prompt.variables.length) content.push(para('variables', `Fill in: ${prompt.variables.join(', ')}`))
  if (prompt.tools.length) content.push(para('tools', `Works with: ${prompt.tools.join(', ')}`))
  if (prompt.tips) content.push(section('Tips', pre('tips', prompt.tips)))
  if (prompt.settings) content.push(section('Settings', pre('settings', prompt.settings)))
  if (prompt.sampleOutput) content.push(section('Sample output', pre('sample-output', prompt.sampleOutput)))
  return itemPage(baseUrl, {
    kind: 'prompt',
    id: prompt.id,
    path: promptPath(prompt),
    title: prompt.title,
    heading: prompt.title,
    description: prompt.whatItDoes,
    by: byLines(prompt),
    image: coverOf(prompt.images),
    content,
  })
}

/** A skill's page. */
export function skillOgPage(skill: SkillDetail, baseUrl: string): string {
  const content: string[] = []
  if (skill.install.length) {
    const steps = skill.install.map((step) => {
      const parts = [escapeHtml(step.label)]
      if (step.command) parts.push(`<code>${escapeHtml(step.command)}</code>`)
      if (step.text) parts.push(escapeHtml(step.text))
      return `<li>${parts.join(' ')}</li>`
    })
    content.push(section('Install', `<ol data-field="install">${steps.join('')}</ol>`))
  }
  if (skill.requirements) content.push(section('Requirements', para('requirements', skill.requirements)))
  content.push(section('SKILL.md', pre('text', skill.body)))
  if (skill.caveats.length) {
    content.push(
      section(
        'Caveats',
        `<ul data-field="caveats">${skill.caveats.map((c) => `<li>${escapeHtml(c)}</li>`).join('')}</ul>`,
      ),
    )
  }
  return itemPage(baseUrl, {
    kind: 'skill',
    id: skill.id,
    path: skillPath(skill),
    title: `${skill.name} (agent skill)`,
    heading: skill.name,
    description: skill.whatItDoes,
    by: byLines(skill),
    image: coverOf(skill.images),
    content,
  })
}

/**
 * Adds the app to the page: its stylesheet and scripts, read from /index.html at view time. Nothing else of index.html is
 * taken (the page keeps its own title and tags). If it can't be had, the page stays as it is, readable.
 * Kept free of `<` and quotes-in-HTML trouble: it sits in a <script> as it is.
 */
export const APP_LOADER = `(function(){var d=document;fetch('/index.html',{cache:'no-cache',credentials:'same-origin'}).then(function(r){if(!r.ok)throw new Error(r.status);return r.text()}).then(function(h){var s=new DOMParser().parseFromString(h,'text/html');s.querySelectorAll('meta[http-equiv="Content-Security-Policy"],link[rel="modulepreload"],link[rel="preload"],link[rel="stylesheet"],script[type="module"][src]').forEach(function(e){var n;if(e.tagName==='SCRIPT'){n=d.createElement('script');n.type='module';if(e.hasAttribute('crossorigin'))n.crossOrigin=e.getAttribute('crossorigin')||'anonymous';n.src=e.getAttribute('src')}else{n=d.importNode(e,true)}d.head.appendChild(n)})}).catch(function(){})})();`

/** Plain looks for the text until the app's own take over (same colours as the theme). */
const PAGE_STYLE =
  'html{background:#120c08;color-scheme:dark}#prerender{max-width:760px;margin:0 auto;padding:24px;color:#dccfc0;font:16px/1.6 ui-sans-serif,system-ui,sans-serif}#prerender a{color:#f6f1ea}#prerender h1{font:600 32px/1.2 ui-serif,Georgia,serif;color:#f6f1ea}#prerender pre{white-space:pre-wrap;word-break:break-word;background:#1c140e;padding:16px;border-radius:8px}#prerender img{max-width:100%;height:auto}'

function itemPage(
  baseUrl: string,
  item: {
    kind: 'prompt' | 'skill'
    id: string
    path: string
    title: string
    heading: string
    description: string
    by: string[]
    image?: PreviewImage
    content: string[]
  },
): string {
  const base = baseUrl.replace(/\/+$/, '')
  const url = escapeHtml(`${base}${item.path}`)
  const title = escapeHtml(item.title)
  const description = escapeHtml(summary(item.description))
  const image = item.image ?? DEFAULT_IMAGE
  const imageUrl = escapeHtml(`${base}${image.url}`)
  const imageAlt = escapeHtml(image.alt || item.title)
  const cover = item.image
    ? `<img data-field="image" src="${escapeHtml(item.image.url)}" width="${item.image.width}" height="${item.image.height}" alt="${imageAlt}">`
    : ''
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">',
    '<meta name="theme-color" content="#120c08">',
    '<meta name="color-scheme" content="dark">',
    `<title>${title} · ${SITE_NAME}</title>`,
    `<meta name="description" content="${description}">`,
    `<link rel="canonical" href="${url}">`,
    '<link rel="icon" href="/favicon.ico" sizes="32x32">',
    '<link rel="icon" type="image/svg+xml" href="/favicon.svg">',
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
    '<link rel="manifest" href="/site.webmanifest">',
    '<meta property="og:type" content="article">',
    `<meta property="og:site_name" content="${SITE_NAME}">`,
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
    `<meta property="og:url" content="${url}">`,
    `<meta property="og:image" content="${imageUrl}">`,
    `<meta property="og:image:width" content="${image.width}">`,
    `<meta property="og:image:height" content="${image.height}">`,
    `<meta property="og:image:alt" content="${imageAlt}">`,
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:title" content="${title}">`,
    `<meta name="twitter:description" content="${description}">`,
    `<meta name="twitter:image" content="${imageUrl}">`,
    `<style>${PAGE_STYLE}</style>`,
    '</head>',
    '<body>',
    '<div id="root">',
    `<main id="prerender" data-kind="${item.kind}" data-id="${escapeHtml(item.id)}">`,
    `<nav><a href="/">${SITE_NAME}</a></nav>`,
    '<article>',
    `<h1>${escapeHtml(item.heading)}</h1>`,
    para('what-it-does', item.description),
    ...item.by.map((line) => para('by', line)),
    cover,
    ...item.content,
    '</article>',
    '</main>',
    '</div>',
    `<script>${APP_LOADER}</script>`,
    '</body>',
    '</html>',
    '',
  ]
    .filter((line) => line !== '')
    .concat('')
    .join('\n')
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
