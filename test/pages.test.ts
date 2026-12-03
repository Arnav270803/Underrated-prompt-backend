import { describe, expect, it } from 'vitest'
import type { PromptDetail, SkillDetail } from '../src/contract/schemas'
import { APP_LOADER, DESCRIPTION_MAX, ogPage, skillOgPage, summary } from '../src/publisher/pages'

const BASE = 'https://www.uprompt.in/'
const author = { handle: 'lena.makes', displayName: 'Lena <Makes>' }

const prompt = {
  id: 'k7Qp2xRm4T',
  slug: 'cinematic-travel-portrait',
  title: 'Cinematic <travel> "portrait"',
  type: 'image',
  whatItDoes: `Turns a holiday snap into a film still. ${'Golden light, wide lens, shallow focus. '.repeat(8)}`,
  body: 'A photo of {subject} </pre><script>alert(1)</script> & more',
  variables: ['subject'],
  tools: ['Midjourney'],
  tags: [],
  images: [],
  author,
  publishedAt: '2026-12-01T00:00:00.000Z',
} as unknown as PromptDetail

const skill = {
  id: 'Zz00000001',
  slug: 'socratic-tutor',
  name: 'Socratic tutor',
  type: 'learning',
  whatItDoes: 'Teaches by asking questions.',
  images: [
    {
      id: 'Im00000001',
      url: '/img/Zz00000001/Im00000001.webp',
      thumbUrl: '/img/Zz00000001/Im00000001-t.webp',
      width: 1600,
      height: 900,
      role: 'result',
      alt: '',
    },
  ],
  author,
  credit: { authors: [{ name: 'someone' }], license: 'MIT' },
  body: '# Socratic tutor\nAsk, do not tell. <b>never</b>',
  install: [{ label: 'With npx', command: 'npx skills add someone/socratic-tutor' }],
  caveats: ['English only'],
  publishedAt: '2026-12-01T00:00:00.000Z',
} as unknown as SkillDetail

const tag = (html: string, pattern: RegExp) => html.match(pattern)?.[1]

describe('item pages', () => {
  it("has a prompt's own title, description, canonical link and preview tags", () => {
    const html = ogPage(prompt, BASE)
    const url = 'https://www.uprompt.in/p/cinematic-travel-portrait-k7Qp2xRm4T'
    expect(tag(html, /<title>([^<]*)<\/title>/)).toBe(
      'Cinematic &lt;travel&gt; &quot;portrait&quot; · Underrated Prompts',
    )
    const description = tag(html, /<meta name="description" content="([^"]*)">/)!
    expect(description.startsWith('Turns a holiday snap into a film still.')).toBe(true)
    expect(description.endsWith('…')).toBe(true)
    expect(description.length).toBeLessThanOrEqual(DESCRIPTION_MAX)
    expect(html).toContain(`<link rel="canonical" href="${url}">`)
    expect(html).toContain(`<meta property="og:url" content="${url}">`)
    expect(html).toContain('<meta property="og:type" content="article">')
    expect(html).toContain('<meta property="og:title" content="Cinematic &lt;travel&gt; &quot;portrait&quot;">')
    // No image of its own: the site's.
    expect(html).toContain('<meta property="og:image" content="https://www.uprompt.in/og-image.png">')
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">')
    expect(html).not.toContain('http-equiv="refresh"')
  })

  it('has the prompt text in the page, escaped, inside #root, then loads the app', () => {
    const html = ogPage(prompt, BASE)
    expect(html).toContain('<div id="root">\n<main id="prerender" data-kind="prompt" data-id="k7Qp2xRm4T">')
    expect(html).toContain(
      '<pre data-field="text">A photo of {subject} &lt;/pre&gt;&lt;script&gt;alert(1)&lt;/script&gt; &amp; more</pre>',
    )
    expect(html).not.toContain('<script>alert')
    expect(html).toContain('<p data-field="by">By Lena &lt;Makes&gt; @lena.makes</p>')
    expect(html).toContain(`<script>${APP_LOADER}</script>`)
    expect(html.match(/<script>/g)).toHaveLength(1)
  })

  it("has a skill's own tags, image and SKILL.md", () => {
    const html = skillOgPage(skill, BASE)
    expect(tag(html, /<title>([^<]*)<\/title>/)).toBe('Socratic tutor (agent skill) · Underrated Prompts')
    expect(html).toContain('<meta name="description" content="Teaches by asking questions.">')
    expect(html).toContain('<link rel="canonical" href="https://www.uprompt.in/skills/socratic-tutor-Zz00000001">')
    expect(html).toContain('<meta property="og:image" content="https://www.uprompt.in/img/Zz00000001/Im00000001.webp">')
    expect(html).toContain('<meta property="og:image:width" content="1600">')
    expect(html).toContain('data-kind="skill" data-id="Zz00000001"')
    expect(html).toContain('<pre data-field="text"># Socratic tutor\nAsk, do not tell. &lt;b&gt;never&lt;/b&gt;</pre>')
    expect(html).toContain('<code>npx skills add someone/socratic-tutor</code>')
    expect(html).toContain('Posted by Lena &lt;Makes&gt; @lena.makes')
  })

  it('cuts descriptions at a word', () => {
    expect(summary('short  one\n here')).toBe('short one here')
    const long = summary('word '.repeat(100))
    expect(long.length).toBeLessThanOrEqual(DESCRIPTION_MAX)
    expect(long).toMatch(/word…$/)
  })
})
