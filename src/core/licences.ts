/**
 * Which licences let the site post somebody else's text in full, and what a licence file says. No I/O.
 *
 * Only licences that clearly allow anyone to redistribute, commercially too. Whatever isn't on the list is refused:
 * non-commercial and no-derivatives ones, no licence at all, and anything that can't be made out.
 */
export const REDISTRIBUTABLE: ReadonlySet<string> = new Set([
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC0-1.0',
  'CC-BY-3.0',
  'CC-BY-4.0',
  'CC-BY-SA-3.0',
  'CC-BY-SA-4.0',
  'Unlicense',
])

export const mayRedistribute = (license: string): boolean => REDISTRIBUTABLE.has(license)

/** Runs of white space as one space, so line breaks and indents don't matter. */
const flat = (text: string) => text.replace(/\s+/g, ' ').trim()

/** Terms that take back what the rest of a licence grants, wherever they stand in it. */
const RESTRICTIONS: ReadonlyArray<[pattern: RegExp, license: string]> = [
  [/PolyForm (\w+) License (\d\.\d\.\d)/i, 'PolyForm'],
  [/Commons Clause/i, 'Commons-Clause'],
  [/Business Source License/i, 'BUSL'],
  [/Server Side Public License/i, 'SSPL'],
  [/Elastic License/i, 'Elastic'],
  [/Attribution-NonCommercial|CC[ -]BY-NC/i, 'CC-BY-NC'],
  [/Attribution-NoDerivat|CC[ -]BY-ND/i, 'CC-BY-ND'],
  [/GNU (Affero |Lesser )?General Public License/i, 'GPL'],
]

/**
 * The licence a licence file grants, by its SPDX name: from its wording, not from what somebody calls it. Null: can't be
 * made out. A restricted one is named too ("PolyForm", "CC-BY-NC"), so a refusal can say why.
 */
export function detectLicense(file: string): string | null {
  const text = flat(file)
  // (MIT and Apache texts don't name any of these. A dual licence that does is refused: its scope is unclear.)
  for (const [pattern, license] of RESTRICTIONS) if (pattern.test(text)) return license
  if (/Permission is hereby granted, free of charge, to any person obtaining a copy/i.test(text)) return 'MIT'
  if (/Apache License,? Version 2\.0/i.test(text)) return 'Apache-2.0'
  if (/Redistribution and use in source and binary forms/i.test(text)) {
    return /Neither the name/i.test(text) ? 'BSD-3-Clause' : 'BSD-2-Clause'
  }
  if (/This is free and unencumbered software released into the public domain/i.test(text)) return 'Unlicense'
  if (/CC0 1\.0 Universal/i.test(text)) return 'CC0-1.0'
  const version = /(?:Attribution|CC BY)(-ShareAlike|-SA)? (3\.0|4\.0)/i.exec(text)
  if (version && /Creative Commons/i.test(text)) return `CC-BY${version[1] ? '-SA' : ''}-${version[2]}`
  return null
}

/** The copyright lines of a licence file ("Copyright (c) 2026 Matt Pocock"), without the template's blanks. */
export function copyrightLines(file: string): string[] {
  return file
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^Copyright\b/i.test(line) && /\d{4}|\p{Lu}/u.test(line.replace(/^Copyright/i, '')))
    .filter((line) => !/\[yyyy\]|\{yyyy\}|<year>|copyright (notice|owner|holder|license|statement)/i.test(line))
}
