import type { Context } from 'hono'
import type { z } from 'zod'
import { promptIdSchema } from '../contract/schemas'
import { fail } from '../core/errors'

/** Validates `value`, or throws a validation error with the first problem per form field. */
export function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const fields: Record<string, string> = {}
  for (const issue of result.error.issues) {
    const key = issue.path.length ? String(issue.path[0]) : 'form'
    fields[key] ??= issue.message
  }
  throw fail.validation(fields)
}

/** Reads a JSON body (an empty body counts as `{}`) and validates it. */
export async function readJson<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const text = await c.req.text()
  let value: unknown = {}
  if (text.trim()) {
    // The type itself, not a mention of it: "text/plain; x=application/json" needs no CORS preflight.
    const type = (c.req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
    if (type !== 'application/json') throw fail.badRequest('Send JSON with Content-Type: application/json.')
    try {
      value = JSON.parse(text)
    } catch {
      throw fail.badRequest('The request body is not valid JSON.')
    }
  }
  return parse(schema, value)
}

export function promptIdParam(c: Context): string {
  const parsed = promptIdSchema.safeParse(c.req.param('id'))
  if (!parsed.success) throw fail.notFound('That prompt was not found.')
  return parsed.data
}

export function skillIdParam(c: Context): string {
  const parsed = promptIdSchema.safeParse(c.req.param('id'))
  if (!parsed.success) throw fail.notFound('That skill was not found.')
  return parsed.data
}

export function reportIdParam(c: Context): string {
  const id = c.req.param('id') ?? ''
  if (!/^\d{1,18}$/.test(id)) throw fail.notFound('That report was not found.')
  return id
}
