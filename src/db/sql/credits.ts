/** The credit columns prompts and skills both have (migration 0007), and the credit they make. */
import type { CreditAuthor, CreditDetail } from '../../contract/credit'
import type { CreditInput } from '../../contract/schemas'

export interface CreditColumns {
  credit_authors: CreditAuthor[] | null
  credit_source_url: string | null
  credit_license: string | null
  credit_license_url: string | null
  credit_changes: string | null
  credit_notice: string | null
}

const NAMES = [
  'credit_authors',
  'credit_source_url',
  'credit_license',
  'credit_license_url',
  'credit_changes',
  'credit_notice',
] as const satisfies ReadonlyArray<keyof CreditColumns>

/** "p.credit_authors, p.credit_source_url, …" */
export const creditColumns = (alias?: string) => NAMES.map((name) => (alias ? `${alias}.${name}` : name)).join(', ')

/** "$5::jsonb, $6, …": placeholders for `creditValues`, the first one numbered `from`. */
export const creditPlaceholders = (from: number) =>
  NAMES.map((name, i) => `$${from + i}${name === 'credit_authors' ? '::jsonb' : ''}`).join(', ')

/** "credit_authors = $5::jsonb, …" */
export const creditAssignments = (from: number) =>
  NAMES.map((name, i) => `${name} = $${from + i}${name === 'credit_authors' ? '::jsonb' : ''}`).join(', ')

/** A credit's values, in the order of the columns. Null: no credit. */
export function creditValues(credit: CreditInput | null): Array<string | null> {
  if (!credit) return NAMES.map(() => null)
  const authors = credit.authors.map(({ name, url }) => (url ? { name, url } : { name }))
  return [
    JSON.stringify(authors),
    credit.sourceUrl || null,
    credit.license || null,
    credit.licenseUrl || null,
    credit.changes || null,
    credit.notice || null,
  ]
}

/** What a page shows; undefined when there is no credit. Only what is named here ever goes public. */
export function creditDetailOf(row: CreditColumns): CreditDetail | undefined {
  if (!row.credit_authors?.length) return undefined
  return {
    authors: row.credit_authors.map(({ name, url }) => ({ name, url: url || undefined })),
    sourceUrl: row.credit_source_url ?? undefined,
    license: row.credit_license ?? undefined,
    licenseUrl: row.credit_license_url ?? undefined,
    changes: row.credit_changes ?? undefined,
    notice: row.credit_notice ?? undefined,
  }
}
