import type { Config } from '../config'
import type { Db } from '../db/types'
import type { Logger } from '../log'
import type { Storage } from '../storage/types'

/** Everything the services need, passed in so tests can swap any of it (a fake clock, a temp folder). */
export interface Deps {
  db: Db
  storage: Storage
  config: Config
  clock: () => Date
  log: Logger
}

/** Who is signed in, as verified by API Gateway (production) or the dev sign-in (local). */
export interface Identity {
  sub: string
  email: string
  name: string
  isAdmin: boolean
}

/** An anonymous browser: the random ID it keeps, plus the request's IP and user agent. */
export interface Visitor {
  visitorId: string
  ip: string
  userAgent?: string
  /** It can't keep an ID (localStorage and cookies are both blocked): this one ends with the page. */
  temporary?: boolean
  /** The first-touch source it reports with its first heartbeat of an IST day (not yet cleaned). */
  source?: string
}
