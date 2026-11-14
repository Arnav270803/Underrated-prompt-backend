import { describe, expect, it } from 'vitest'
import {
  extractVariables,
  normalizeTag,
  profileRequest,
  promptRequest,
  reportRequest,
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
