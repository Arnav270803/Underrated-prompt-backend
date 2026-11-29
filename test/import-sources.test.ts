/**
 * What the import reads and refuses: the licence gate, the exact texts, and what is put together from them. No network:
 * GitHub is a few made-up files here.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  type Built,
  build,
  type Catalogs,
  creditAuthors,
  type PromptEntry,
  type SkillEntry,
  takeTurns,
} from '../scripts/admin-choice/build'
import {
  csvRecordAt,
  decodeText,
  fencedBlock,
  headerField,
  notebookCell,
  notebookCopyright,
  pythonString,
  splitFrontMatter,
  withoutBlankEdges,
} from '../scripts/admin-choice/extract'
import { ALWAYS_SKIP, judge, licenseNotice, refusedByCatalog } from '../scripts/admin-choice/gate'
import { blobUrl, type GitHubFile, githubReader, parseBlobUrl, rawUrl } from '../scripts/admin-choice/github'
import { toManifest, toMarkdown } from '../scripts/admin-choice/manifest'
import { PROMPT_SOURCES, SKILL_SOURCES } from '../scripts/admin-choice/sources'
import { CONTENT_LIMITS } from '../src/contract/limits'
import { TAG_PATTERN } from '../src/contract/text'
import { copyrightLines, detectLicense, mayRedistribute, REDISTRIBUTABLE } from '../src/core/licences'
import { importItemSchema } from '../src/services/imports'

const MIT = `MIT License

Copyright (c) 2026 Somebody

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.
`
const APACHE = `                                 Apache License
                           Version 2.0, January 2004

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
`
const CC_BY = `Attribution 4.0 International

Creative Commons Corporation ("Creative Commons") is not a law firm.`
const POLYFORM = '# PolyForm Noncommercial License 1.0.0\n\n<https://polyformproject.org/licenses/noncommercial/1.0.0>'

/* ---------------------------------------------------------------- the licence gate */

describe('what a licence file says', () => {
  it('names the licences that let anyone redistribute', () => {
    expect(detectLicense(MIT)).toBe('MIT')
    // Indented, as some repositories have it.
    expect(detectLicense(MIT.replace(/^/gm, '    '))).toBe('MIT')
    expect(detectLicense(APACHE)).toBe('Apache-2.0')
    const bsd = 'Redistribution and use in source and binary forms, with or without\nmodification, are permitted'
    expect(detectLicense(bsd)).toBe('BSD-2-Clause')
    expect(detectLicense(`${bsd}. Neither the name of the copyright holder`)).toBe('BSD-3-Clause')
    expect(detectLicense('Creative Commons Legal Code\n\nCC0 1.0 Universal')).toBe('CC0-1.0')
    expect(detectLicense(CC_BY)).toBe('CC-BY-4.0')
    expect(detectLicense('Creative Commons Attribution 4.0 International (CC BY 4.0)')).toBe('CC-BY-4.0')
    expect(detectLicense('Creative Commons Attribution-ShareAlike 4.0 International')).toBe('CC-BY-SA-4.0')
    expect(detectLicense('This is free and unencumbered software released into the public domain.')).toBe('Unlicense')
    for (const license of ['MIT', 'Apache-2.0', 'BSD-3-Clause', 'CC0-1.0', 'CC-BY-4.0', 'CC-BY-SA-4.0', 'Unlicense']) {
      expect(mayRedistribute(license), license).toBe(true)
    }
  })

  it('refuses everything else, and anything that takes back what it grants', () => {
    const refused = [
      POLYFORM,
      'Creative Commons Attribution-NonCommercial 4.0 International',
      'Creative Commons Attribution-NoDerivatives 4.0 International',
      'CC BY-NC-SA 4.0, Creative Commons',
      `${MIT}\n"Commons Clause" License Condition v1.0`,
      'Business Source License 1.1',
      'GNU General Public License, version 3',
      'Server Side Public License',
      'All rights reserved.',
      '',
    ]
    for (const text of refused) {
      const license = detectLicense(text)
      expect(license === null || !mayRedistribute(license), text.slice(0, 40)).toBe(true)
    }
    // Nothing non-commercial, no-derivatives or copyleft-software is on the list at all.
    expect([...REDISTRIBUTABLE].filter((license) => /NC|ND|GPL|PolyForm|BUSL/.test(license))).toEqual([])
  })

  it('finds its copyright lines, not the template’s', () => {
    expect(copyrightLines(MIT)).toEqual(['Copyright (c) 2026 Somebody'])
    expect(copyrightLines('    Copyright (c) Microsoft Corporation.\n')).toEqual([
      'Copyright (c) Microsoft Corporation.',
    ])
    expect(copyrightLines('Copyright GitHub, Inc.')).toEqual(['Copyright GitHub, Inc.'])
    expect(copyrightLines(APACHE)).toEqual([])
  })
})

describe('the licence gate', () => {
  const mit = { name: 'LICENSE', text: MIT }

  it('never imports lieflat-charts and geo-sleuth, even under an MIT licence', () => {
    for (const name of ['lieflat-charts', 'geo-sleuth', 'Geo-Sleuth']) {
      expect(judge({ name, license: 'MIT' }, mit)).toMatchObject({ ok: false, reason: expect.stringMatching(/Never/) })
    }
  })

  it('never imports what has no licence: Mr. Ranedeer and excuse-agent', () => {
    for (const name of ['Mr. Ranedeer AI Tutor', 'excuse-agent']) {
      expect(judge({ name, license: 'MIT' }, mit)).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/no licence/),
      })
    }
    expect(Object.keys(ALWAYS_SKIP)).toHaveLength(4)
  })

  it('refuses what the catalog calls unlicensed, unclear or non-commercial, or says to skip', () => {
    for (const license of ['none detected', '', 'unknown', 'unclear']) {
      expect(refusedByCatalog({ name: 'x', license }), license).toMatch(/No licence/)
    }
    for (const license of ['PolyForm Noncommercial 1.0.0', 'CC-BY-NC-4.0', 'CC BY-ND 4.0', 'Proprietary']) {
      expect(refusedByCatalog({ name: 'x', license }), license).toMatch(/redistribution/)
    }
    expect(refusedByCatalog({ name: 'x', license: 'MIT', skipReason: 'Because.' })).toBe('Because.')
    expect(refusedByCatalog({ name: 'x', license: 'MIT' })).toBeNull()
  })

  it('lets the licence file at the pinned commit decide', () => {
    expect(judge({ name: 'x', license: 'MIT' }, mit)).toEqual({
      ok: true,
      license: 'MIT',
      copyright: ['Copyright (c) 2026 Somebody'],
    })
    // The catalog says MIT, the file doesn't: refused.
    expect(judge({ name: 'x', license: 'MIT' }, { name: 'LICENSE', text: POLYFORM })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/LICENSE says PolyForm/),
    })
    expect(judge({ name: 'x', license: 'MIT' }, null)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/no licence file/),
    })
    expect(judge({ name: 'x', license: 'MIT' }, { name: 'LICENSE', text: 'Ask me first.' })).toMatchObject({
      ok: false,
    })
    // Another one that is as free: the file's counts, and the difference is noted.
    expect(judge({ name: 'x', license: 'MIT' }, { name: 'LICENSE', text: APACHE })).toMatchObject({
      ok: true,
      license: 'Apache-2.0',
      note: expect.stringMatching(/catalog says MIT/),
    })
    expect(
      judge({ name: 'x', license: 'MIT (code), CC-BY-4.0 (text)' }, { name: 'L', text: CC_BY }),
    ).not.toHaveProperty('note')
  })

  it('keeps what each licence asks to keep', () => {
    const notice = (license: string, text: string, more = {}) =>
      licenseNotice({ license, text, authors: ['ann', 'ben'], sourceUrl: 'https://github.com/a/b', ...more })
    expect(notice('MIT', MIT)).toBe(MIT.trim())
    const apache = notice('Apache-2.0', APACHE, { copyright: 'Copyright 2026 Google LLC', noticeFile: 'My NOTICE\n' })
    expect(apache).toMatch(/^Copyright 2026 Google LLC\n\nLicensed under the Apache License, Version 2\.0/)
    expect(apache).toMatch(/NOTICE file of the repository:\n\nMy NOTICE$/)
    expect(notice('CC-BY-4.0', CC_BY)).toBe(
      'By ann, ben.\n\nSource: https://github.com/a/b\n\nLicence: CC-BY-4.0 (https://creativecommons.org/licenses/by/4.0/)',
    )
    expect(notice('CC-BY-4.0', CC_BY, { asked: 'Based on X.' })).toMatch(/^Based on X\.\n\nSource/)
    expect(notice('CC0-1.0', '')).toMatch(/public domain/)
  })
})

/* ---------------------------------------------------------------- exact texts */

describe('taking a text out of a file', () => {
  const CSV = 'act,prompt,contributor\n"One","First\nline, ""quoted""\n",ann\nTwo,Plain,ben\n"Three","  kept  ",cy'

  it('reads the row of a CSV file that starts on a line', () => {
    expect(csvRecordAt(CSV, 2)).toEqual({ act: 'One', prompt: 'First\nline, "quoted"\n', contributor: 'ann' })
    expect(csvRecordAt(CSV, 5)).toEqual({ act: 'Two', prompt: 'Plain', contributor: 'ben' })
    expect(csvRecordAt(CSV, 6)).toEqual({ act: 'Three', prompt: '  kept  ', contributor: 'cy' })
    // In the middle of a row, the header, past the end: not a row.
    for (const line of [1, 3, 4, 7]) expect(() => csvRecordAt(CSV, line), String(line)).toThrow(/No record/)
    expect(() => csvRecordAt('a,b\n1', 2)).toThrow(/1 fields, not 2/)
  })

  it('reads Python strings as Python does', () => {
    expect(pythonString('prompt = """\nA "quoted" line.\n"""\n', 'prompt')).toBe('\nA "quoted" line.\n')
    expect(pythonString("x(system='One\\nTwo', prompt='no')", 'system')).toBe('One\nTwo')
    expect(pythonString('  prompt = "one line"  # @param', 'prompt')).toBe('one line')
    expect(pythonString('a = 1\nstyle_prompt = """x"""\nprompt = """y"""', 'prompt')).toBe('y')
    // Braces are just braces, unless it's an f-string.
    expect(pythonString('prompt = "a {b} {{c}}"', 'prompt')).toBe('a {b} {{c}}')
    expect(pythonString('prompt = f"a {b} {{c}}"', 'prompt', { '{b}': '{{b}}' })).toBe('a {{b}} {c}')
    expect(pythonString('p = f"""k: {",".join(keys)}"""', 'p', { '{",".join(keys)}': '{{keys}}' })).toBe('k: {{keys}}')
    for (const [source, problem] of [
      ['other = "x"', /no string called/],
      ['prompt = f"a {b}"', /slot that isn't listed/],
      ['prompt = """never ends', /no end/],
      ['prompt = "never\nends"', /doesn't end on its line/],
      ['prompt = "\\x41"', /escape/],
    ] as const) {
      expect(() => pythonString(source, 'prompt'), source).toThrow(problem)
    }
    expect(() => pythonString('prompt = f"a"', 'prompt', { '{b}': '{{b}}' })).toThrow(/has no \{b\}/)
  })

  it('reads a notebook’s cells by ID or position, and its copyright line', () => {
    const notebook = JSON.stringify({
      cells: [
        { cell_type: 'markdown', id: 'a', source: ['### Copyright 2026 ', 'Google LLC.\n'] },
        { cell_type: 'code', metadata: { id: 'b' }, source: 'prompt = "x"' },
      ],
    })
    expect(notebookCell(notebook, 'a')).toBe('### Copyright 2026 Google LLC.\n')
    expect(notebookCell(notebook, 'b')).toBe('prompt = "x"')
    expect(notebookCell(notebook, 1)).toBe('prompt = "x"')
    expect(() => notebookCell(notebook, 'c')).toThrow(/no cell c/)
    expect(notebookCopyright(notebook)).toBe('Copyright 2026 Google LLC')
    expect(notebookCopyright(JSON.stringify({ cells: [{ cell_type: 'code', source: 'x' }] }))).toBeNull()
  })

  it('reads fenced blocks and YAML headers', () => {
    const markdown = 'Text\n```text\none\n\n  two\n```\nMore\n~~~\nthree\n~~~\n'
    expect(fencedBlock(markdown, 1)).toBe('one\n\n  two')
    expect(fencedBlock(markdown, 2)).toBe('three')
    expect(() => fencedBlock(markdown, 3)).toThrow(/no block 3/)
    expect(() => fencedBlock('```\nopen', 1)).toThrow(/no end/)

    const skill = '---\nname: one\ndescription: >\n  Folded\ncompatibility: "Needs \\"x\\""\n---\n\n# Body\n---\nrest\n'
    const { header, body } = splitFrontMatter(skill)
    expect(body).toBe('\n# Body\n---\nrest\n')
    expect(headerField(header, 'name')).toBe('one')
    expect(headerField(header, 'compatibility')).toBe('Needs "x"')
    expect(headerField(header, 'description')).toBeNull() // (not on one line)
    expect(headerField(header, 'missing')).toBeNull()
    expect(splitFrontMatter('# No header\n---\n')).toEqual({ header: null, body: '# No header\n---\n' })
  })

  it('leaves everything inside a text as it is', () => {
    expect(withoutBlankEdges('\n  \n  [0:00] Intro\n\n  next  \n\n')).toBe('  [0:00] Intro\n\n  next')
    expect(() => decodeText(new Uint8Array([0xff, 0xfe, 0x41]))).toThrow()
  })
})

describe('addresses on GitHub', () => {
  const url =
    'https://github.com/microsoft/prompts-for-edu/blob/508567d4008b17dc1df98cbb89f88708c250f666/Students/Prompts/Quiz%20Me.md'

  it('become the raw file at the same commit', () => {
    const file = parseBlobUrl(url)!
    expect(file).toMatchObject({ owner: 'microsoft', repo: 'prompts-for-edu', path: 'Students/Prompts/Quiz Me.md' })
    expect(rawUrl(file)).toBe(
      'https://raw.githubusercontent.com/microsoft/prompts-for-edu/508567d4008b17dc1df98cbb89f88708c250f666/Students/Prompts/Quiz%20Me.md',
    )
    expect(blobUrl(file)).toBe(url)
    const line = 'https://github.com/f/prompts.chat/blob/2d0597b2fecdeb0a967c13e26b810fcdd986ba69/prompts.csv#L417'
    expect(parseBlobUrl(line)).toMatchObject({ path: 'prompts.csv', line: 417 })
    expect(blobUrl(parseBlobUrl(line)!)).toBe(line)
    for (const other of ['https://example.com/a/b/blob/x/y', 'https://github.com/a/b', 'not a link']) {
      expect(parseBlobUrl(other), other).toBeNull()
    }
  })

  it('are read once each, without saying who asks; a missing file is null, a failure an error', async () => {
    const asked: Array<[string, RequestInit['headers']]> = []
    const read = githubReader((async (address: string, init?: RequestInit) => {
      asked.push([address, init?.headers])
      return address.includes('missing') ? new Response('', { status: 404 }) : new Response('text')
    }) as typeof fetch)
    const file = { owner: 'a', repo: 'b', ref: 'c'.repeat(40), path: 'x.md' }
    const [one, two] = await Promise.all([read(file), read({ ...file, line: 3 })])
    expect(new TextDecoder().decode(one!)).toBe('text')
    expect(two).toBe(one)
    expect(await read({ ...file, path: 'missing' })).toBeNull()
    expect(asked).toHaveLength(2)
    expect(JSON.stringify(asked)).not.toMatch(/underrated|@/i)
  })
})

/* ---------------------------------------------------------------- what is put together */

/** A placeholder as prompts.chat writes them. */
const OWN = '$'.concat('{name:value}')
const COMMIT = 'a'.repeat(40)
const NOW = new Date('2026-11-29T12:00:00.000Z')

/** GitHub, as far as these tests are concerned: "owner/repo/path" → text. */
function fakeGitHub(files: Record<string, string>) {
  const asked: string[] = []
  const read = async ({ owner, repo, path }: GitHubFile) => {
    asked.push(`${owner}/${repo}/${path}`)
    const text = files[`${owner}/${repo}/${path}`]
    return text === undefined ? null : new TextEncoder().encode(text)
  }
  return { read, asked }
}

const fabric = (title: string, over: Partial<PromptEntry> = {}): PromptEntry => ({
  list: 'primary',
  category: 'writing',
  title,
  tool: 'Any chatbot',
  author: 'danielmiessler',
  file: `https://github.com/danielmiessler/Fabric/blob/${COMMIT}/data/patterns/improve_writing/system.md`,
  license: 'MIT',
  ...over,
})
const IMPROVE = 'Improve writing: clarity, grammar and style'
const FABRIC_FILES = {
  'danielmiessler/Fabric/LICENSE': MIT,
  'danielmiessler/Fabric/data/patterns/improve_writing/system.md':
    '# IDENTITY and PURPOSE\n\nYou are a writing expert.\n\n\n',
}
const anatomy: SkillEntry = {
  name: 'anatomy',
  category: 'image',
  does: 'Interactive isometric SVG figures that explain a technical idea',
  author: 'wheresryan22',
  repo: 'https://github.com/wheresryan22/anatomy',
  license: 'MIT',
}
const ANATOMY_FILES = {
  'wheresryan22/anatomy/LICENSE': MIT,
  'wheresryan22/anatomy/SKILL.md': '---\nname: anatomy\ncompatibility: Needs Node.js 20.10+.\n---\n\n# Anatomy\n',
  'wheresryan22/anatomy/README.md':
    'npx skills add wheresryan22/anatomy -g\ngit clone https://github.com/wheresryan22/anatomy.git ~/.claude/skills/anatomy',
}

async function buildOne(entry: PromptEntry | SkillEntry, files: Record<string, string>): Promise<Built> {
  const catalogs: Catalogs =
    'title' in entry ? { prompts: [entry], skills: [] } : { prompts: [], skills: [entry as SkillEntry] }
  return (await build(catalogs, fakeGitHub(files).read, NOW))[0]!
}
const reasonOf = async (...args: Parameters<typeof buildOne>) => {
  const { item, entry } = await buildOne(...args)
  expect(item).toBeUndefined()
  expect(entry.decision).toBe('skip')
  return entry.reason
}

describe('putting an item together', () => {
  it('posts a file’s exact text, credited', async () => {
    const { item, entry } = await buildOne(fabric(IMPROVE), FABRIC_FILES)
    expect(item).toMatchObject({
      kind: 'prompt',
      title: IMPROVE,
      type: 'writing',
      tools: ['Any chatbot'],
      body: '# IDENTITY and PURPOSE\n\nYou are a writing expert.',
      key: 'github:danielmiessler/Fabric:data/patterns/improve_writing/system.md',
      credit: {
        authors: [{ name: 'danielmiessler', url: 'https://github.com/danielmiessler' }],
        sourceUrl: fabric(IMPROVE).file,
        license: 'MIT',
        licenseUrl: `https://github.com/danielmiessler/Fabric/blob/${COMMIT}/LICENSE`,
        changes: 'Word for word.',
        notice: MIT.trim(),
      },
    })
    expect(entry).toMatchObject({
      decision: 'import',
      license: { catalog: 'MIT', found: 'MIT', file: 'LICENSE' },
      text: { characters: 49, changes: 'Word for word.' },
    })
    expect(importItemSchema.safeParse(item).success).toBe(true)
  })

  it('leaves out a YAML header and says so', async () => {
    const entry = fabric('Grilling', {
      category: 'productivity',
      tool: 'Claude',
      author: 'mattpocock',
      file: `https://github.com/mattpocock/skills/blob/${COMMIT}/skills/productivity/grilling/SKILL.md`,
    })
    const { item } = await buildOne(entry, {
      'mattpocock/skills/LICENSE': MIT,
      'mattpocock/skills/skills/productivity/grilling/SKILL.md':
        '---\nname: grilling\n---\n\nInterview the user relentlessly until done.\n',
    })
    expect(item).toMatchObject({
      body: 'Interview the user relentlessly until done.',
      credit: { changes: 'The file’s YAML header is left out; otherwise word for word.' },
    })
  })

  it('takes one prompt out of a notebook, and writes an f-string’s slots as blanks (only those)', async () => {
    const entry = fabric('Holiday card from your own scene', {
      category: 'image',
      tool: 'GPT Image',
      author: 'msingh-openai, emreokcular',
      file: `https://github.com/openai/openai-cookbook/blob/${COMMIT}/guide.ipynb`,
    })
    const notebook = JSON.stringify({
      cells: [
        { cell_type: 'code', id: 'other', source: 'prompt = "Another prompt"' },
        {
          cell_type: 'code',
          id: '7d7b15ab',
          source:
            'short_copy = "Hi"\nprompt = f"""\nCreate a Christmas holiday card illustration.\n\nScene:\n{scene_description}\n\n"{short_copy}"\n"""\n',
        },
      ],
    })
    const { item } = await buildOne(entry, {
      'openai/openai-cookbook/LICENSE': MIT,
      'openai/openai-cookbook/guide.ipynb': notebook,
    })
    expect(item).toMatchObject({
      body: 'Create a Christmas holiday card illustration.\n\nScene:\n{{scene_description}}\n\n"{{short_copy}}"',
      key: 'github:openai/openai-cookbook:guide.ipynb#cell=7d7b15ab:prompt',
      credit: {
        authors: [{ name: 'msingh-openai' }, { name: 'emreokcular' }],
        changes: expect.stringMatching(/\{scene_description\}, \{short_copy\}/),
      },
    })
  })

  it('takes the row of prompts.chat’s CSV file that the address names, under CC0', async () => {
    const entry = fabric('Analogy Generator', {
      category: 'learning',
      author: 'thanos0000',
      license: 'CC0-1.0',
      file: `https://github.com/f/prompts.chat/blob/${COMMIT}/prompts.csv#L2`,
    })
    const files = {
      'f/prompts.chat/LICENSE':
        '- **Prompt content and data** (prompts.csv, PROMPTS.md, and all user-submitted\n  prompt text) is CC0',
      'f/prompts.chat/LICENSE-CC0': 'Creative Commons Legal Code\n\nCC0 1.0 Universal',
      'f/prompts.chat/LICENSE-MIT': MIT,
      'f/prompts.chat/prompts.csv': `act,prompt,for_devs,type,contributor\nAnalogy Generator,"Use ${OWN} here.",FALSE,TEXT,thanos0000\n`,
    }
    const { item } = await buildOne(entry, files)
    // Its own placeholders stay as they are.
    expect(item).toMatchObject({
      body: `Use ${OWN} here.`,
      credit: {
        license: 'CC0-1.0',
        licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
        // Not the GitHub account of that name: there is none.
        authors: [{ name: 'thanos0000', url: 'https://prompts.chat/@thanos0000' }],
      },
    })
    // Somebody else's row, another title, or CC0 no longer covering that file: not this one.
    const csv = files['f/prompts.chat/prompts.csv']
    const other = (from: string, to: string) =>
      reasonOf(entry, { ...files, 'f/prompts.chat/prompts.csv': csv.replace(from, to) })
    expect(await other(',thanos0000', ',someone')).toMatch(/by someone, not thanos0000/)
    expect(await other('Analogy Generator,', 'Other,')).toMatch(/is “Other”, not this prompt/)
    expect(await reasonOf(entry, { ...files, 'f/prompts.chat/LICENSE': 'MIT for everything' })).toMatch(
      /no longer says/,
    )
  })

  it('posts a skill’s whole file, with install steps its README has', async () => {
    const { item, entry } = await buildOne(anatomy, ANATOMY_FILES)
    expect(item).toMatchObject({
      kind: 'skill',
      name: 'anatomy',
      type: 'image',
      body: ANATOMY_FILES['wheresryan22/anatomy/SKILL.md'],
      requirements: 'Needs Node.js 20.10+.',
      caveats: ['The output is interactive HTML and SVG, not a raster image.'],
      install: [
        { command: 'npx skills add wheresryan22/anatomy -g' },
        { command: expect.stringMatching(/^git clone/) },
      ],
      credit: {
        sourceUrl: `https://github.com/wheresryan22/anatomy/blob/${SKILL_SOURCES.anatomy!.commit}/SKILL.md`,
        changes: 'The whole file, word for word.',
      },
    })
    expect(entry.source).toBe((item as { credit: { sourceUrl: string } }).credit.sourceUrl)
    expect(importItemSchema.safeParse(item).success).toBe(true)
  })

  it('skips what isn’t as it should be, with the reason', async () => {
    const improve = 'danielmiessler/Fabric/data/patterns/improve_writing/system.md'
    const files = FABRIC_FILES
    expect(await reasonOf(fabric(IMPROVE), { ...files, [improve]: 'Something else entirely.' })).toMatch(
      /doesn’t begin with “# IDENTITY”/,
    )
    expect(await reasonOf(fabric(IMPROVE), { 'danielmiessler/Fabric/LICENSE': MIT })).toMatch(/isn’t there/)
    expect(await reasonOf(fabric(IMPROVE), { [improve]: files[improve] })).toMatch(/no licence file/)
    expect(await reasonOf(fabric(IMPROVE), { ...files, 'danielmiessler/Fabric/LICENSE': POLYFORM })).toMatch(/PolyForm/)
    expect(await reasonOf(fabric('A title nobody knows'), files)).toMatch(/sources\.ts/)
    const branch = fabric(IMPROVE).file.replace(COMMIT, 'main')
    expect(await reasonOf(fabric(IMPROVE, { file: branch }), files)).toMatch(/pinned/)
    expect(await reasonOf(fabric(IMPROVE, { tool: 'A new tool' }), files)).toMatch(/no tool called A new tool/)

    const skill = (over: Record<string, string>) => reasonOf(anatomy, { ...ANATOMY_FILES, ...over })
    expect(await skill({ 'wheresryan22/anatomy/README.md': 'Nothing here' })).toMatch(/README doesn’t have/)
    expect(await skill({ 'wheresryan22/anatomy/SKILL.md': '# No header' })).toMatch(/no YAML header/)
    expect(await skill({ 'wheresryan22/anatomy/SKILL.md': '---\nname: other\n---\n' })).toMatch(/is of “other”/)
  })

  it('one that can’t be read is skipped, and the others aren’t', async () => {
    const { read } = fakeGitHub(FABRIC_FILES)
    const built = await build(
      { prompts: [fabric(IMPROVE)], skills: [anatomy] },
      async (file) => {
        if (file.owner === 'wheresryan22') throw new Error('Could not read it: HTTP 500')
        return read(file)
      },
      NOW,
    )
    expect(built.map(({ entry }) => entry.decision)).toEqual(['import', 'skip'])
    expect(built[1]!.entry.reason).toMatch(/HTTP 500/)
  })
})

/* ---------------------------------------------------------------- the real catalogs */

const catalog = (name: string) =>
  JSON.parse(readFileSync(new URL(`../scripts/admin-choice/catalogs/${name}.json`, import.meta.url), 'utf8')).items
const catalogs: Catalogs = { prompts: catalog('prompts'), skills: catalog('skills') }

describe('the catalogs', () => {
  const eligiblePrompts = catalogs.prompts.filter(({ title }) => !(title in ALWAYS_SKIP))
  const eligibleSkills = catalogs.skills.filter(({ name }) => !(name in ALWAYS_SKIP))

  it('have 76 prompts and 27 skills to import, and four that never are', () => {
    expect([eligiblePrompts.length, eligibleSkills.length]).toEqual([76, 27])
    expect(catalogs.prompts.length + catalogs.skills.length).toBe(76 + 27 + Object.keys(ALWAYS_SKIP).length)
  })

  it('nothing is even read for the four, whatever the repositories say', async () => {
    const never = {
      prompts: catalogs.prompts.filter(({ title }) => title in ALWAYS_SKIP),
      skills: catalogs.skills.filter(({ name }) => name in ALWAYS_SKIP),
    }
    const github = fakeGitHub({})
    const built = await build(never, github.read, NOW)
    expect(built.map(({ entry }) => entry.title).sort()).toEqual(Object.keys(ALWAYS_SKIP).sort())
    expect(built.every(({ item, entry }) => !item && entry.reason?.startsWith('Never imported'))).toBe(true)
    expect(github.asked).toEqual([])
    // Not even if a later catalog called them MIT.
    const asMit = await build(
      { prompts: [], skills: never.skills.map((s) => ({ ...s, license: 'MIT' })) },
      github.read,
      NOW,
    )
    expect(asMit.every(({ item }) => !item)).toBe(true)
  })

  it('every one to import has its place in its file, and words of the site’s own that fit', () => {
    for (const { title } of eligiblePrompts) {
      const source = PROMPT_SOURCES[title]
      expect(source, title).toBeDefined()
      const { min, max } = CONTENT_LIMITS.whatItDoes
      expect(source!.what.length >= min && source!.what.length <= max, title).toBe(true)
      expect(source!.tags.length, title).toBeLessThanOrEqual(CONTENT_LIMITS.tags)
      for (const tag of source!.tags) expect(tag, title).toMatch(TAG_PATTERN)
      // A CSV row is checked by its title and author, anything else by how it begins.
      expect(Boolean(source!.starts) !== (source!.recipe.from === 'csv'), title).toBe(true)
    }
    expect(Object.keys(PROMPT_SOURCES).sort()).toEqual(eligiblePrompts.map(({ title }) => title).sort())
    for (const { name } of eligibleSkills) {
      const source = SKILL_SOURCES[name]
      expect(source?.commit, name).toMatch(/^[0-9a-f]{40}$/)
      expect(source!.path, name).toMatch(/(^|\/)SKILL\.md$/)
      expect(source!.install.length, name).toBeGreaterThan(0)
    }
    expect(Object.keys(SKILL_SOURCES).sort()).toEqual(eligibleSkills.map(({ name }) => name).sort())
    // Never anything that is never imported.
    for (const name of Object.keys(ALWAYS_SKIP)) {
      expect(name in PROMPT_SOURCES || name in SKILL_SOURCES, name).toBe(false)
    }
  })

  it('every author is credited: with a link where there is one to the right person', () => {
    for (const { author } of [...catalogs.prompts, ...catalogs.skills]) {
      const authors = creditAuthors(author)
      expect(authors.length, author).toBeGreaterThan(0)
      for (const { name, url } of authors) {
        if (/\s/.test(name)) expect(url, name).toBeUndefined()
        else expect(url, name).toMatch(/^https:\/\/(github\.com\/|prompts\.chat\/@)/)
      }
    }
    expect(creditAuthors('Debashis')).toEqual([{ name: 'Debashis', url: 'https://prompts.chat/@Debashis' }])
    expect(creditAuthors('Ben Camp')).toEqual([{ name: 'Ben Camp' }])
  })
})

describe('the order and the manifest', () => {
  it('takes turns between categories, the first being the newest', async () => {
    expect(takeTurns(['a1', 'a2', 'a3', 'b1', 'c1', 'c2'], (item) => item[0]!)).toEqual([
      'a1',
      'b1',
      'c1',
      'a2',
      'c2',
      'a3',
    ])
    const [prompt, skill] = await build(
      { prompts: [fabric(IMPROVE)], skills: [anatomy] },
      fakeGitHub({ ...FABRIC_FILES, ...ANATOMY_FILES }).read,
      NOW,
    )
    expect([prompt!.item!.publishedAt, skill!.item!.publishedAt]).toEqual([NOW.toISOString(), NOW.toISOString()])
  })

  it('lists what is imported and what is skipped, and why', async () => {
    const built = await build(
      { prompts: [fabric(IMPROVE), fabric('Mr. Ranedeer AI Tutor')], skills: [anatomy] },
      fakeGitHub({ ...FABRIC_FILES, ...ANATOMY_FILES }).read,
      NOW,
    )
    built[0]!.entry.result = { outcome: 'created', id: 'k7Qp2xRm4T' }
    const manifest = toManifest(built, { now: NOW, mode: 'local', account: 'underrated' })
    expect(manifest.counts).toEqual({
      prompts: { imported: 1, skipped: 1, outcomes: { created: 1 } },
      skills: { imported: 1, skipped: 0, outcomes: {} },
    })
    const markdown = toMarkdown(manifest)
    expect(markdown).toMatch(/Posted as @underrated/)
    expect(markdown).toMatch(
      /\| prompt \| writing \| Mr\. Ranedeer AI Tutor \| danielmiessler \| MIT \| Never imported/,
    )
    expect(markdown).toMatch(/\[Improve writing: clarity, grammar and style\]\(https:\/\/github\.com\/danielmiessler/)
    expect(markdown).toMatch(/created \(k7Qp2xRm4T\)/)
    // The texts themselves aren't in it, only what identifies them.
    expect(JSON.stringify(manifest)).not.toContain('You are a writing expert')
    expect(manifest.entries[0]!.text!.sha256).toMatch(/^[0-9a-f]{64}$/)
  })
})
