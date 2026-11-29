/**
 * Load test for the anonymous routes. Open loop: requests go out at a fixed rate whether or not earlier ones
 * have finished, like real traffic does.
 *
 *   npm run loadtest -- --base http://localhost:8787 --rate 200 --seconds 30 --visitors 3000
 *
 * Mix: 70% heartbeats (each reporting a screenful of impressions, and every third one a use), 15% likes, 5% unlikes,
 * 10% copies, spread over many browsers. Target from the plan: 95% of requests under 50 ms at 200 requests a second.
 *
 * Its browsers look like anyone's, to take the same path: against a deployed site they count as visitors, at most 60 an
 * hour (the limit on new browsers per address), and their likes and copies count too. Run it before the launch reset.
 */
import { randomUUID } from 'node:crypto'

const args = process.argv.slice(2)
const option = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1]! : fallback
}
const base = option('base', 'http://localhost:8787').replace(/\/+$/, '')
const rate = Number(option('rate', '200'))
const seconds = Number(option('seconds', '30'))
const visitorCount = Number(option('visitors', '3000'))
const UA = 'Mozilla/5.0 (load test) AppleWebKit/537.36 Chrome/142.0 Safari/537.36'

type Kind = 'heartbeat' | 'like' | 'unlike' | 'copy'

/** Cards on one screen. */
const SCREENFUL = 12

async function send(kind: Kind, visitor: string, prompt: string) {
  const headers: Record<string, string> = { 'x-visitor-id': visitor, 'user-agent': UA }
  let method = 'POST'
  let path = '/api/presence'
  let body: string | undefined
  if (kind === 'heartbeat') {
    headers['content-type'] = 'application/json'
    const from = prompts.indexOf(prompt)
    const seen = prompts.slice(from, from + SCREENFUL)
    body = JSON.stringify({ seen, used: Math.random() < 1 / 3 ? [prompt] : [] })
  } else if (kind === 'like' || kind === 'unlike') {
    method = kind === 'like' ? 'PUT' : 'DELETE'
    path = `/api/prompts/${prompt}/like`
  } else {
    path = `/api/prompts/${prompt}/copy`
  }
  const started = performance.now()
  const res = await fetch(`${base}${path}`, { method, headers, body })
  await res.arrayBuffer()
  return { ms: performance.now() - started, status: res.status }
}

function percentile(sorted: number[], p: number) {
  if (!sorted.length) return 0
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!
}

async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<unknown>) {
  let next = 0
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) await fn(items[next++]!)
    }),
  )
}

const index = (await (await fetch(`${base}/data/search/index.json`)).json()) as { items: Array<{ id: string }> }
const prompts = index.items.map((c) => c.id)
if (!prompts.length) throw new Error('No published prompts to test against')

console.log(`Registering ${visitorCount} browsers...`)
const visitors = Array.from({ length: visitorCount }, () => randomUUID())
await pool(visitors, 20, (v) => send('heartbeat', v, prompts[0]!))

console.log(`Sending ${rate} requests/s for ${seconds}s to ${base} (${prompts.length} prompts)\n`)
const results: Array<{ kind: Kind; ms: number; status: number }> = []
const inflight: Promise<void>[] = []
const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)]!
const TICK = 50
const perTick = (rate * TICK) / 1000
let carry = 0
const startedAt = performance.now()

await new Promise<void>((resolve) => {
  const timer = setInterval(() => {
    if (performance.now() - startedAt >= seconds * 1000) {
      clearInterval(timer)
      resolve()
      return
    }
    carry += perTick
    for (; carry >= 1; carry--) {
      const r = Math.random()
      const kind: Kind = r < 0.7 ? 'heartbeat' : r < 0.85 ? 'like' : r < 0.9 ? 'unlike' : 'copy'
      inflight.push(
        send(kind, pick(visitors), pick(prompts)).then(
          (result) => void results.push({ kind, ...result }),
          () => void results.push({ kind, ms: Number.NaN, status: 0 }),
        ),
      )
    }
  }, TICK)
})
await Promise.all(inflight)
const elapsed = (performance.now() - startedAt) / 1000

const rows: Array<Record<string, string | number>> = []
for (const kind of ['heartbeat', 'like', 'unlike', 'copy', 'all'] as const) {
  const set = results.filter((r) => kind === 'all' || r.kind === kind)
  const times = set
    .map((r) => r.ms)
    .filter((ms) => !Number.isNaN(ms))
    .sort((a, b) => a - b)
  const statuses: Record<string, number> = {}
  for (const r of set) statuses[r.status] = (statuses[r.status] ?? 0) + 1
  rows.push({
    route: kind,
    requests: set.length,
    p50: Math.round(percentile(times, 50)),
    p95: Math.round(percentile(times, 95)),
    p99: Math.round(percentile(times, 99)),
    max: Math.round(times.at(-1) ?? 0),
    statuses: Object.entries(statuses)
      .map(([s, n]) => `${s}:${n}`)
      .join(' '),
  })
}
console.table(rows)
const all = rows.at(-1)!
console.log(`\nAchieved ${(results.length / elapsed).toFixed(0)} requests/s. p95 ${all.p95} ms (target: under 50 ms).`)
