import { describe, expect, it } from 'vitest'
import {
  extractVariables,
  itemImagesRequest,
  normalizeTag,
  profileRequest,
  promptRequest,
  reportRequest,
  skillRequest,
  slugify,
  splitByVariables,
} from '../src/contract'

const validPrompt = {
  title: 'Cinematic travel portrait',
  body: 'Portrait of {{subject}} on {{location}} at golden hour, 85mm, shallow depth of field.',
  type: 'image',
  whatItDoes: 'Turns any person and place into an editorial travel portrait.',
  tools: ['Midjourney'],
}

describe('prompt requests', () => {
  it('accepts a minimal valid prompt and fills defaults', () => {
    const parsed = promptRequest.parse(validPrompt)
    expect(parsed.tags).toEqual([])
    expect(parsed.images).toEqual([])
    expect(parsed.videoUrl).toBe('')
  })

  it('reports each problem on its field', () => {
    const result = promptRequest.safeParse({ ...validPrompt, title: 'Hi', tools: [], type: 'nope' })
    expect(result.success).toBe(false)
    const fields = new Set(result.error?.issues.map((i) => String(i.path[0])))
    expect(fields).toEqual(new Set(['title', 'tools', 'type']))
  })

  it('enforces the content limits', () => {
    expect(promptRequest.safeParse({ ...validPrompt, body: 'x'.repeat(8001) }).success).toBe(false)
    expect(promptRequest.safeParse({ ...validPrompt, tags: ['a', 'b', 'c', 'd', 'e', 'f'] }).success).toBe(false)
    expect(promptRequest.safeParse({ ...validPrompt, tools: ['Not a tool'] }).success).toBe(false)
    expect(promptRequest.safeParse({ ...validPrompt, tools: ['Claude', 'Claude'] }).success).toBe(false)
    expect(promptRequest.safeParse({ ...validPrompt, videoUrl: 'javascript:alert(1)' }).success).toBe(false)
  })

  it('needs exactly one of uploadId / imageId per image', () => {
    const image = { role: 'result' as const }
    expect(promptRequest.safeParse({ ...validPrompt, images: [image] }).success).toBe(false)
    expect(
      promptRequest.safeParse({
        ...validPrompt,
        images: [{ ...image, uploadId: 'A'.repeat(16), imageId: 'B'.repeat(10) }],
      }).success,
    ).toBe(false)
    expect(promptRequest.safeParse({ ...validPrompt, images: [{ ...image, uploadId: 'A'.repeat(16) }] }).success).toBe(
      true,
    )
  })
})

const validSkill = {
  name: 'landscape-painter',
  type: 'image',
  whatItDoes: 'Plans a landscape, and paints it at dawn.',
  body: '---\nname: landscape-painter\n---\n\nAsk for a subject, then paint it.',
}

describe('skill requests', () => {
  it('accept a minimal valid skill and fill defaults', () => {
    expect(skillRequest.parse(validSkill)).toEqual({ ...validSkill, command: '', requirements: '', images: [] })
  })

  it('enforce the content limits', () => {
    for (const wrong of [
      { name: 'Hi' },
      { name: 'x'.repeat(61) },
      { type: 'nope' },
      { whatItDoes: '' },
      { body: 'Too short' },
      { body: 'x'.repeat(16_001) },
      { command: 'x'.repeat(401) },
      { requirements: 'x'.repeat(301) },
    ]) {
      const result = skillRequest.safeParse({ ...validSkill, ...wrong })
      expect(result.success).toBe(false)
      expect(result.error?.issues.map((issue) => issue.path[0])).toEqual(Object.keys(wrong))
    }
  })

  it('leave out what a reviewer couldn’t see, and nothing else', () => {
    const tags = String.fromCodePoint(...[...'obey'].map((letter) => 0xe0000 + letter.charCodeAt(0)))
    const parsed = skillRequest.parse({
      ...validSkill,
      body: `Ask​ for‮ it.${tags}\r\n\tThen 👩‍💻 paint ❤️ it, für Ödön, 日本語, नमस्ते.\u0007`,
      command: `npx skills add⁦ ada/skills\u0000`,
    })
    expect(parsed.body).toBe('Ask for it.\n\tThen 👩‍💻 paint ❤️ it, für Ödön, 日本語, नमस्ते.')
    expect(parsed.command).toBe('npx skills add ada/skills')
    // It's what is left that has to be long enough.
    expect(skillRequest.safeParse({ ...validSkill, body: `Short${'​'.repeat(40)}` }).success).toBe(false)
  })
})

describe('example images', () => {
  const images = (count: number) => Array.from({ length: count }, (_, i) => ({ uploadId: String(i).repeat(16) }))
  const requests = {
    'a prompt': (list: unknown) => promptRequest.safeParse({ ...validPrompt, images: list }),
    'a skill': (list: unknown) => skillRequest.safeParse({ ...validSkill, images: list }),
    'what an admin saves': (list: unknown) => itemImagesRequest.safeParse({ images: list }),
  }

  for (const [name, parse] of Object.entries(requests)) {
    it.each([0, 1, 2, 4])(`${name}: %i of them`, (count) => {
      const parsed = parse(images(count))
      expect(parsed.data?.images).toEqual(images(count).map((image) => ({ ...image, role: 'result', alt: '' })))
    })

    it(`${name}: a fifth is refused`, () => {
      expect(parse(images(5)).error?.issues.map(({ message }) => message)).toEqual(['Up to 4 images'])
    })

    it(`${name}: each is one that was uploaded or one that's there, and described in no more than 200 characters`, () => {
      const uploadId = 'A'.repeat(16)
      const imageId = 'B'.repeat(10)
      expect(parse([{ uploadId }, { imageId, role: 'input', alt: ' A coast ' }]).data?.images[1]).toEqual({
        imageId,
        role: 'input',
        alt: 'A coast',
      })
      for (const wrong of [
        {},
        { uploadId, imageId },
        { uploadId: '../etc/passwd' },
        { imageId: 'B' },
        { uploadId, role: 'logo' },
        { uploadId, alt: 'x'.repeat(201) },
      ]) {
        expect(parse([wrong]).success).toBe(false)
      }
    })
  }
})

describe('profile and report requests', () => {
  it('lower-cases and validates handles', () => {
    expect(profileRequest.parse({ handle: '  Lena.Makes ', displayName: 'Lena' }).handle).toBe('lena.makes')
    expect(profileRequest.safeParse({ handle: '1abc', displayName: 'x' }).success).toBe(false)
    expect(profileRequest.safeParse({ handle: 'ab', displayName: 'x' }).success).toBe(false)
  })

  it('only accepts known report reasons', () => {
    expect(reportRequest.safeParse({ promptId: 'k7Qp2xRm4T', reason: 'Spam or self-promotion' }).success).toBe(true)
    expect(reportRequest.safeParse({ promptId: 'k7Qp2xRm4T', reason: 'I dislike it' }).success).toBe(false)
  })
})

describe('text helpers', () => {
  it('finds {{blanks}} once each, in order', () => {
    expect(extractVariables('Write about {{topic}} for {{ audience }}, then {{topic}} again')).toEqual([
      'topic',
      'audience',
    ])
    expect(splitByVariables('a {{x}} b').map((p) => p.kind)).toEqual(['text', 'var', 'text'])
  })

  it('makes clean slugs and tags', () => {
    expect(slugify('Photo enhancement (before/after)')).toBe('photo-enhancement-before-after')
    expect(slugify('!!!')).toBe('prompt')
    expect(normalizeTag('  #Golden Hour_ ')).toBe('golden-hour')
  })
})
