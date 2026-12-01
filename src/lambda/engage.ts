/** Anonymous actions: heartbeat, like, copy, report. Its own capped pool, so a flood here can't block creators. */
import { createHttpHandler } from './http'

export const handler = (await createHttpHandler('engage')).http
