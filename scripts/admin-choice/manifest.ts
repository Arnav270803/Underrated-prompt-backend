/** What was imported and what wasn't, and why: as JSON, and as a short table to read. */
import type { Built, ManifestEntry } from './build'

export type Mode = 'dry-run' | 'local' | 'aws'

export interface Manifest {
  /** When this run was (UTC). */
  generatedAt: string
  mode: Mode
  /** Who posts it. */
  account: string
  counts: Record<'prompts' | 'skills', { imported: number; skipped: number; outcomes: Record<string, number> }>
  entries: ManifestEntry[]
}

function count(entries: ManifestEntry[]) {
  const outcomes: Record<string, number> = {}
  for (const { result } of entries) if (result) outcomes[result.outcome] = (outcomes[result.outcome] ?? 0) + 1
  return {
    imported: entries.filter((entry) => entry.decision === 'import').length,
    skipped: entries.filter((entry) => entry.decision === 'skip').length,
    outcomes,
  }
}

export function toManifest(built: readonly Built[], run: { now: Date; mode: Mode; account: string }): Manifest {
  const entries = built.map(({ entry }) => entry)
  return {
    generatedAt: run.now.toISOString(),
    mode: run.mode,
    account: run.account,
    counts: {
      prompts: count(entries.filter((entry) => entry.kind === 'prompt')),
      skills: count(entries.filter((entry) => entry.kind === 'skill')),
    },
    entries,
  }
}

const MODES: Record<Mode, string> = {
  'dry-run': 'a dry run: everything was read and checked, nothing was written',
  local: 'an import into a local database (the IDs are that database’s own)',
  aws: 'an import into the production database',
}

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ')
const row = (...cells: string[]) => `| ${cells.map(cell).join(' | ')} |`

function table(entries: ManifestEntry[]): string[] {
  return [
    row('Category', 'Title', 'By', 'Licence', 'Text', 'Result'),
    row('---', '---', '---', '---', '---', '---'),
    ...entries.map((entry) =>
      row(
        entry.category,
        `[${entry.title}](${entry.source ?? ''})`,
        entry.authors.join(', '),
        entry.license.found ?? entry.license.catalog,
        entry.text ? `${entry.text.characters.toLocaleString('en-US')} characters. ${entry.text.changes}` : '',
        entry.result
          ? `${entry.result.outcome}${entry.result.id ? ` (${entry.result.id})` : ''}${entry.result.problem ? `: ${entry.result.problem}` : ''}`
          : 'import',
      ),
    ),
  ]
}

const summary = (name: string, { imported, skipped, outcomes }: Manifest['counts']['prompts']) => {
  const details = Object.entries(outcomes).map(([outcome, n]) => `${n} ${outcome}`)
  return `- **${name}:** ${imported} to import${details.length ? ` (${details.join(', ')})` : ''}, ${skipped} skipped`
}

export function toMarkdown(manifest: Manifest): string {
  const { entries, counts } = manifest
  const skipped = entries.filter((entry) => entry.decision === 'skip')
  const imported = (kind: ManifestEntry['kind']) =>
    entries.filter((entry) => entry.kind === kind && entry.decision === 'import')
  const notes = entries.filter((entry) => entry.license.note)
  return [
    '# Admin choice import: manifest',
    '',
    `Written by \`npm run import:admin-choice\` on ${manifest.generatedAt.slice(0, 16).replace('T', ' ')} UTC: ${MODES[manifest.mode]}.`,
    `Posted as @${manifest.account}. The JSON file beside this one has every address, key and hash.`,
    '',
    summary('Prompts', counts.prompts),
    summary('Skills', counts.skills),
    '',
    '## Skipped',
    '',
    row('Kind', 'Category', 'Title', 'By', 'Licence (catalog)', 'Why'),
    row('---', '---', '---', '---', '---', '---'),
    ...skipped.map((entry) =>
      row(entry.kind, entry.category, entry.title, entry.authors.join(', '), entry.license.catalog, entry.reason ?? ''),
    ),
    '',
    ...(notes.length
      ? [
          '## Licences that read differently from the catalog',
          '',
          ...notes.map((e) => `- ${e.title}: ${e.license.note}`),
          '',
        ]
      : []),
    '## Prompts',
    '',
    ...table(imported('prompt')),
    '',
    '## Skills',
    '',
    ...table(imported('skill')),
    '',
  ].join('\n')
}
