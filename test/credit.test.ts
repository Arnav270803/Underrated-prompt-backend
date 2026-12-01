/** Credits: how they are put into words, what may be typed into one, and what they do to a creator's pass. */
import { describe, expect, it } from 'vitest'
import { type CreatorItem, summarizeCreator } from '../src/contract/creator'
import {
  authorLabel,
  authorList,
  authorsShort,
  creditByline,
  creditSentence,
  creditSource,
  licenseLabel,
  licenseShort,
} from '../src/contract/credit'
import { creditRequest, curationRequest } from '../src/contract/schemas'

const COMMIT = '77d64dee59be16f71da5dd66e0dd80ac1ebe4d01'
const daniel = { name: 'danielmiessler', url: 'https://github.com/danielmiessler' }
const ben = { name: 'Ben Camp' }

describe('credits in words', () => {
  it('an author is @handle where the link is that account, else their name as it is', () => {
    expect(authorLabel(daniel)).toBe('@danielmiessler')
    expect(authorLabel({ name: 'DanielMiessler', url: 'https://www.github.com/danielmiessler/' })).toBe(
      '@DanielMiessler',
    )
    expect(authorLabel({ name: 'thanos0000', url: 'https://prompts.chat/@thanos0000' })).toBe('@thanos0000')
    // A profile under another name, a page deeper in a site, a bare site, no link, a link that is no web address.
    expect(authorLabel({ name: 'Ann Lee', url: 'https://github.com/annlee' })).toBe('Ann Lee')
    expect(authorLabel({ name: 'fabric', url: 'https://github.com/danielmiessler/fabric' })).toBe('fabric')
    expect(authorLabel({ name: 'ann', url: 'https://ann.example' })).toBe('ann')
    expect(authorLabel({ name: 'ann', url: 'mailto:ann' })).toBe('ann')
    expect(authorLabel(ben)).toBe('Ben Camp')
  })

  it('several authors are listed, or counted where there is no room', () => {
    const ann = { name: 'Ann' }
    expect(authorList([daniel])).toBe('@danielmiessler')
    expect(authorList([daniel, ben])).toBe('@danielmiessler and Ben Camp')
    expect(authorList([daniel, ben, ann])).toBe('@danielmiessler, Ben Camp and Ann')
    expect(authorsShort([daniel])).toBe('@danielmiessler')
    expect(authorsShort([daniel, ben, ann])).toBe('@danielmiessler +2')
    expect([authorList([]), authorsShort([])]).toEqual(['', ''])
  })

  it('licences have a full name and a short one, and an unknown one stays as it is', () => {
    expect(['MIT', 'Apache-2.0', 'CC0-1.0', 'CC-BY-4.0', 'CC-BY-SA-4.0', 'Zlib'].map(licenseLabel)).toEqual([
      'MIT licence',
      'Apache 2.0 licence',
      'CC0 1.0 (public domain)',
      'CC BY 4.0 licence',
      'CC BY-SA 4.0 licence',
      'Zlib',
    ])
    expect(['MIT', 'Apache-2.0', 'CC0-1.0', 'CC-BY-4.0', 'CC-BY-SA-4.0', 'Zlib'].map(licenseShort)).toEqual([
      'MIT',
      'Apache 2.0',
      'CC0',
      'CC BY 4.0',
      'CC BY-SA 4.0',
      'Zlib',
    ])
  })

  it('a source says its site, and on GitHub its repository, file and commit', () => {
    expect(creditSource(`https://github.com/danielmiessler/Fabric/blob/${COMMIT}/data/a%20b/system.md`)).toEqual({
      site: 'GitHub',
      repo: 'danielmiessler/Fabric',
      path: 'data/a b/system.md',
      ref: '77d64de',
    })
    expect(creditSource('https://github.com/a/b/tree/main')).toEqual({ site: 'GitHub', repo: 'a/b', ref: 'main' })
    expect(creditSource('https://github.com/a/b/issues/3')).toEqual({ site: 'GitHub', repo: 'a/b' })
    expect(creditSource('https://github.com/a')).toEqual({ site: 'GitHub' })
    expect(creditSource('https://www.example.org/x?y#z')).toEqual({ site: 'example.org' })
    // A path that isn't valid URL encoding is shown as it is, not a crash.
    expect(creditSource('https://github.com/a/b/blob/main/100%.md')?.path).toBe('100%.md')
    expect([creditSource(undefined), creditSource(''), creditSource('javascript:alert(1)')]).toEqual([null, null, null])
  })

  it('the whole credit reads as one sentence, whatever is known', () => {
    const sourceUrl = `https://github.com/danielmiessler/Fabric/blob/${COMMIT}/x.md`
    expect(creditSentence({ authors: [daniel], sourceUrl, license: 'MIT' })).toBe(
      'Originally by @danielmiessler in danielmiessler/Fabric on GitHub, MIT licence',
    )
    expect(creditSentence({ authors: [ben], sourceUrl: 'https://example.org/x' })).toBe(
      'Originally by Ben Camp on example.org',
    )
    expect(creditSentence({ authors: [daniel, ben], license: 'CC0-1.0' })).toBe(
      'Originally by @danielmiessler and Ben Camp, CC0 1.0 (public domain)',
    )
    expect(creditSentence({ authors: [ben] })).toBe('Originally by Ben Camp')
  })

  it('and as the byline of its page and its link preview: the same, in parts', () => {
    const sourceUrl = `https://github.com/danielmiessler/Fabric/blob/${COMMIT}/x.md`
    expect(creditByline({ authors: [daniel], sourceUrl, license: 'MIT' })).toBe(
      'Originally by @danielmiessler · danielmiessler/Fabric on GitHub · MIT licence',
    )
    expect(creditByline({ authors: [ben], sourceUrl: 'https://www.example.org/x' })).toBe(
      'Originally by Ben Camp · example.org',
    )
    expect(creditByline({ authors: [daniel, ben], license: 'CC0-1.0' })).toBe(
      'Originally by @danielmiessler and Ben Camp · CC0 1.0 (public domain)',
    )
    expect(creditByline({ authors: [ben], sourceUrl: 'not an address' })).toBe('Originally by Ben Camp')
  })
})

describe('what may be typed into a credit', () => {
  it('needs an author, and trims what it keeps', () => {
    expect(creditRequest.parse({ authors: [{ name: ' Ann ' }] })).toEqual({
      authors: [{ name: 'Ann', url: '' }],
      sourceUrl: '',
      license: '',
      licenseUrl: '',
      changes: '',
      notice: '',
    })
    expect(creditRequest.safeParse({ authors: [] }).success).toBe(false)
    expect(creditRequest.safeParse({ authors: [{ name: '' }] }).success).toBe(false)
  })

  it('takes web addresses only, so no link on the site can run a script', () => {
    const with_ = (extra: object) => creditRequest.safeParse({ authors: [{ name: 'Ann' }], ...extra }).success
    expect(with_({ sourceUrl: 'https://github.com/a/b' })).toBe(true)
    for (const url of ['javascript:alert(1)', 'data:text/html,x', 'github.com/a', 'ftp://a.b/c', '//a.b/c']) {
      expect(with_({ sourceUrl: url }), url).toBe(false)
      expect(with_({ licenseUrl: url }), url).toBe(false)
      expect(creditRequest.safeParse({ authors: [{ name: 'Ann', url }] }).success, url).toBe(false)
    }
  })

  it('a change of the flag or the credit must change something', () => {
    expect(curationRequest.safeParse({}).success).toBe(false)
    expect(curationRequest.parse({ adminChoice: false })).toEqual({ adminChoice: false })
    expect(curationRequest.parse({ credit: null })).toEqual({ credit: null })
  })
})

describe('a creator’s pass', () => {
  const item = (extra: Partial<CreatorItem> = {}): CreatorItem => ({
    type: 'writing',
    variables: ['a'],
    showsResult: true,
    stats: { likes: 2, copies: 3, impressions: 100, used: 40 },
    ...extra,
  })

  it('counts everything they posted, but what they make and their badges are their own work only', () => {
    const own = [item(), item({ type: 'image' })]
    const posted = Array.from({ length: 8 }, () => item({ type: 'coding', credited: true }))
    const pass = summarizeCreator([...own, ...posted])
    expect(pass.totals).toEqual({ prompts: 10, likes: 20, copies: 30, impressions: 1000, used: 400 })
    expect(pass.makes).toEqual([
      { type: 'image', percent: 50 },
      { type: 'writing', percent: 50 },
    ])
    expect(pass.badges).toEqual(summarizeCreator(own).badges)
  })

  it('an account that only posts others’ work makes nothing and has no badges', () => {
    const pass = summarizeCreator(Array.from({ length: 9 }, () => item({ credited: true })))
    expect([pass.totals.prompts, pass.makes, pass.badges]).toEqual([9, [], []])
  })
})
