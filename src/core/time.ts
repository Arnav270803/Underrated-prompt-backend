/** All dates are UTC. */

export const SECOND = 1000
export const MINUTE = 60 * SECOND
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

/** "2026-11-14" */
export const utcDay = (date: Date) => date.toISOString().slice(0, 10)
/** "2026-11-14T13" */
export const utcHour = (date: Date) => date.toISOString().slice(0, 13)
/** "2026-11-14T13:05" */
export const utcMinute = (date: Date) => date.toISOString().slice(0, 16)

export const addMs = (date: Date, ms: number) => new Date(date.getTime() + ms)

export function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
}

export function endOfUtcDay(date: Date): Date {
  return addMs(startOfUtcDay(date), DAY)
}

export function hoursBetween(from: Date, to: Date): number {
  return Math.max(0, (to.getTime() - from.getTime()) / HOUR)
}

export function toIso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString()
}
