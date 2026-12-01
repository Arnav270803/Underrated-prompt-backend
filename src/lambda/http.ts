/** Shared setup for the two HTTP Lambdas (engage and api). Runs once per Lambda copy, at cold start. */
import { handle } from '@hono/aws-lambda'
import { loadConfig } from '../config'
import { createDb } from '../db'
import { createApp } from '../http/app'
import { adminRule, apiGatewayAuth } from '../http/auth'
import { createLogger } from '../log'
import { createServices, type Deps } from '../services'
import { createStorage } from '../storage'

export async function createHttpHandler(surface: 'engage' | 'api') {
  const config = loadConfig()
  const log = createLogger(config.LOG_LEVEL, { fn: surface })
  if (surface === 'api' && config.ADMIN_EMAILS.length === 0) {
    log.warn('No admin list (ADMIN_EMAILS): every admin route refuses everyone. See "Making someone an admin".')
  }
  // Connects lazily: the first query opens the one connection this copy keeps.
  const db = await createDb(config, log)
  const storage = await createStorage(config)
  const deps: Deps = { db, storage, config, clock: () => new Date(), log }
  const app = createApp({
    surface,
    services: createServices(deps),
    config,
    log,
    socketIp: (c) => (c.env as { requestContext?: { http?: { sourceIp?: string } } })?.requestContext?.http?.sourceIp,
    authenticate: apiGatewayAuth(adminRule(config)),
  })
  return { http: handle(app), deps }
}
