/**
 * `npm run publish:once`: one publisher run against the configured database and storage, then exit.
 * `-- --full` rebuilds every file (all batches). Stop `npm run dev` first when using the local PGlite
 * database: only one process can open it. (While the dev server runs, use POST /dev/publish instead.)
 */
import { loadConfig } from '../config'
import { createDb } from '../db'
import { createLogger } from '../log'
import { type PublisherTask, runPublisher } from '../publisher/run'
import { createStorage } from '../storage'

const config = loadConfig({ PGLITE_DIR: '.data/pglite', ...process.env })
const log = createLogger(config.LOG_LEVEL, {}, { pretty: true })
const db = await createDb(config, log)
const storage = await createStorage(config)
const deps = { db, storage, config, clock: () => new Date(), log }
const full = process.argv.includes('--full')

try {
  let force: PublisherTask[] = full ? ['rebuild', 'ranking', 'hourly'] : []
  for (let round = 1; round <= 1000; round++) {
    const result = await runPublisher(deps, { force })
    log.info(`Run ${round}`, {
      ms: result.ms,
      events: result.events,
      ...result.files,
      tasks: result.tasks.join(','),
    })
    if (!full || !result.rebuilding) break
    force = []
  }
} finally {
  await db.close()
}
