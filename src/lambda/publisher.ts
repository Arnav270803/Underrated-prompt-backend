/** The publisher, run every minute by EventBridge Scheduler. Can also be invoked with `{ "force": ["rebuild"] }`. */
import { loadConfig } from '../config'
import { createDb } from '../db'
import { createLogger } from '../log'
import { type PublisherTask, runPublisher } from '../publisher/run'
import { createStorage } from '../storage'
import { emitMetrics } from './metrics'

const TASKS: PublisherTask[] = ['ranking', 'hourly', 'daily', 'rebuild']

const config = loadConfig()
const log = createLogger(config.LOG_LEVEL, { fn: 'publisher' })
const db = await createDb(config, log)
const storage = await createStorage(config)

export async function handler(event?: { force?: unknown }) {
  const force = Array.isArray(event?.force) ? TASKS.filter((t) => (event.force as unknown[]).includes(t)) : []
  const result = await runPublisher({ db, storage, config, clock: () => new Date(), log }, { force })
  log.info('Publisher run', { ...result })
  if (result.ran) {
    emitMetrics(
      'UnderratedPrompts',
      { Function: 'publisher' },
      {
        RunMs: [result.ms, 'Milliseconds'],
        FilesWritten: [result.files.written, 'Count'],
        Tallies: [result.tallies, 'Count'],
        Live: [result.live, 'Count'],
      },
    )
  }
  return result
}
