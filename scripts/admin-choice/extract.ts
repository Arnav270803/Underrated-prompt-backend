/**
 * Takes the exact text out of a source file: a row of a CSV file, a string or a fenced block in a notebook, a fenced block
 * in a Markdown file, a file without its YAML header. Nothing here writes, rewrites or tidies a text; a text that isn't
 * where it should be is an error. No I/O.
 */

/** The file as text. Bytes that aren't UTF-8 are an error: a text with replaced characters isn't the author's. */
export function decodeText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n/g, '\n')
}

/** Without the empty lines around it, and the spaces at its end. The indent of its first line stays. */
export function withoutBlankEdges(text: string): string {
  return text.replace(/^(?:[ \t]*\n)+/, '').trimEnd()
}

/* ---------------------------------------------------------------- CSV */

/**
 * The record that starts on line `line` of a CSV file (RFC 4180; quoted fields may have line breaks), as an object by the
 * header's names. Lines are counted as GitHub's `#L<n>` does.
 */
export function csvRecordAt(text: string, line: number): Record<string, string> {
  let header: string[] | null = null
  let record: string[] = []
  let field = ''
  let quoted = false
  let current = 1
  let start = 1
  /** Returns the record if it's the wanted one. */
  const finish = (): Record<string, string> | null => {
    record.push(field)
    field = ''
    const done = record
    record = []
    if (!header) {
      header = done
      return null
    }
    if (start !== line) return null
    if (done.length !== header.length) throw new Error(`Line ${line} has ${done.length} fields, not ${header.length}`)
    return Object.fromEntries(header.map((name, i) => [name, done[i]!]))
  }
  for (let i = 0; i < text.length && start <= line; i++) {
    const char = text[i]!
    if (quoted) {
      if (char !== '"') {
        if (char === '\n') current++
        field += char
      } else if (text[i + 1] === '"') {
        field += '"'
        i++
      } else quoted = false
    } else if (char === '"') quoted = true
    else if (char === ',') {
      record.push(field)
      field = ''
    } else if (char === '\n') {
      const found = finish()
      if (found) return found
      current++
      start = current
    } else field += char
  }
  if (record.length || field) {
    const found = finish()
    if (found) return found
  }
  throw new Error(`No record starts on line ${line}`)
}

/* ---------------------------------------------------------------- notebooks */

interface NotebookCell {
  cell_type: string
  id?: string
  metadata?: { id?: string }
  source: string | string[]
}

/** A cell's source, by its ID or (where cells have none) its position, counted from 0. */
export function notebookCell(notebook: string, cell: string | number): string {
  const { cells } = JSON.parse(notebook) as { cells: NotebookCell[] }
  const found = typeof cell === 'number' ? cells[cell] : cells.find((c) => (c.id ?? c.metadata?.id) === cell)
  if (!found) throw new Error(`The notebook has no cell ${cell}`)
  return Array.isArray(found.source) ? found.source.join('') : found.source
}

/** The notebook's own copyright line ("Copyright 2026 Google LLC"), in one of its first cells. */
export function notebookCopyright(notebook: string): string | null {
  const { cells } = JSON.parse(notebook) as { cells: NotebookCell[] }
  for (const cell of cells.slice(0, 2)) {
    const source = Array.isArray(cell.source) ? cell.source.join('') : cell.source
    const line = /^[#\s]*(Copyright (?:\(c\) )?\d{4}[^\n]*?)\.?\s*$/im.exec(source)
    if (line) return line[1]!
  }
  return null
}

/* ---------------------------------------------------------------- Python strings */

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', '\n': '' }

/**
 * What a Python string is, by the name it is given (`prompt = """…"""`, or `system_instruction="""…"""` in a call).
 * An f-string's slots must all be in `slots`, as they are written ("{short_copy}"), each with what stands for it here; its
 * doubled braces are single ones, as Python reads them. A plain string's braces are just braces.
 */
export function pythonString(source: string, name: string, slots: Record<string, string> = {}): string {
  const at = new RegExp(String.raw`(?:^|[\s(,])${name}\s*=\s*([fF]?)("""|'''|"|')`).exec(source)
  if (!at) throw new Error(`The cell has no string called ${name}`)
  const isTemplate = at[1] !== ''
  const quote = at[2]!
  let i = at.index + at[0].length
  let text = ''
  const unused = new Set(Object.keys(slots))
  while (i < source.length) {
    if (source.startsWith(quote, i)) {
      if (unused.size) throw new Error(`${name} has no ${[...unused].join(', ')}`)
      return text
    }
    const char = source[i]!
    if (char === '\\') {
      const escaped = ESCAPES[source[i + 1] ?? '']
      if (escaped === undefined) throw new Error(`${name} has an escape this can't read: \\${source[i + 1]}`)
      text += escaped
      i += 2
    } else if (isTemplate && (source.startsWith('{{', i) || source.startsWith('}}', i))) {
      text += char
      i += 2
    } else if (isTemplate && char === '{') {
      const slot = Object.keys(slots).find((written) => source.startsWith(written, i))
      if (!slot) throw new Error(`${name} has a slot that isn't listed: ${source.slice(i, i + 40)}`)
      text += slots[slot]
      unused.delete(slot)
      i += slot.length
    } else if (quote.length === 1 && char === '\n') {
      throw new Error(`${name} doesn't end on its line`)
    } else {
      text += char
      i++
    }
  }
  throw new Error(`${name} has no end`)
}

/* ---------------------------------------------------------------- Markdown */

/** What is in the nth fenced block (counted from 1). */
export function fencedBlock(markdown: string, nth: number): string {
  const lines = markdown.split('\n')
  let seen = 0
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(`{3,}|~{3,})[^`]*$/.exec(lines[i]!)
    if (!open) continue
    const fence = open[1]!
    const close = lines.findIndex((line, j) => j > i && line.trim().startsWith(fence) && /^[`~]+$/.test(line.trim()))
    if (close < 0) throw new Error(`Block ${seen + 1} has no end`)
    if (++seen === nth) return lines.slice(i + 1, close).join('\n')
    i = close
  }
  throw new Error(`There is no block ${nth}`)
}

/** A file's YAML header and the rest. */
export function splitFrontMatter(text: string): { header: string | null; body: string } {
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text)
  return match ? { header: match[1]!, body: text.slice(match[0].length) } : { header: null, body: text }
}

/** A field of a YAML header that is written on one line, or null. */
export function headerField(header: string | null, name: string): string | null {
  const match = new RegExp(String.raw`^${name}:[ \t]*(.+?)[ \t]*$`, 'm').exec(header ?? '')
  if (!match || /^[>|]/.test(match[1]!)) return null
  const value = match[1]!
  if (value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1).replace(/\\"/g, '"')
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'")
  return value
}
