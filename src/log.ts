/** One JSON object per line, which CloudWatch Logs indexes automatically. */
type Level = 'debug' | 'info' | 'warn' | 'error'
const ORDER: Record<Level | 'silent', number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 }

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
  child(fields: Record<string, unknown>): Logger
}

function serializeError(value: unknown): unknown {
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack }
  return value
}

/**
 * JSON lines by default (what CloudWatch wants). `pretty` prints "12:01:02 INFO message key=value" for a
 * terminal.
 */
export function createLogger(
  level: Level | 'silent' = 'info',
  base: Record<string, unknown> = {},
  options: { pretty?: boolean } = {},
): Logger {
  const write = (lvl: Level, message: string, fields?: Record<string, unknown>) => {
    if (ORDER[lvl] < ORDER[level]) return
    const extra: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(fields ?? {})) extra[key] = serializeError(value)
    let line: string
    if (options.pretty) {
      const time = new Date().toISOString().slice(11, 19)
      const pairs = Object.entries(extra).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      line = [time, lvl.toUpperCase().padEnd(5), message, ...pairs].join(' ')
    } else {
      line = JSON.stringify({ level: lvl, time: new Date().toISOString(), message, ...base, ...extra })
    }
    if (lvl === 'error' || lvl === 'warn') console.error(line)
    else console.log(line)
  }
  return {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
    child: (fields) => createLogger(level, { ...base, ...fields }, options),
  }
}

export const silentLogger = createLogger('silent')
