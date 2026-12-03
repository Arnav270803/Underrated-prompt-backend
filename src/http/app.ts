/**
 * The HTTP API (Hono). One factory, three surfaces:
 *   engage  anonymous actions: heartbeat, like, copy, report              (Lambda: engage)
 *   api     signed-in actions: profile, uploads, prompts, skills, admin   (Lambda: api, behind the JWT authorizer)
 *   all     both, for the local dev server and tests
 */
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { setCookie } from 'hono/cookie'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { Config } from '../config'
import { ERROR_CODES } from '../contract/errors'
import {
  avatarRequest,
  banRequest,
  curationRequest,
  handleSchema,
  heartbeatRequest,
  itemImagesRequest,
  moderationRequest,
  profileRequest,
  promptRequest,
  rejectRequest,
  reportRequest,
  resolveReportRequest,
  skillRequest,
  uploadRequest,
  visitorIdSchema,
} from '../contract/schemas'
import { VISITOR_COOKIE } from '../contract/visitor'
import { AppError, fail } from '../core/errors'
import { safeEqual } from '../core/hash'
import { newRequestId } from '../core/ids'
import { clientIp } from '../core/ip'
import { RATE_LIMITS } from '../core/limits'
import type { Logger } from '../log'
import type { Services } from '../services'
import type { Identity, Visitor } from '../services/types'
import type { Authenticate } from './auth'
import { parse, promptIdParam, readJson, reportIdParam, skillIdParam } from './validate'

export type Surface = 'engage' | 'api' | 'all'

export type AppEnv = { Variables: { requestId: string; visitor: Visitor; identity: Identity } }

export interface AppOptions {
  surface: Surface
  services: Services
  config: Config
  log: Logger
  /** The connection's IP: the socket locally, API Gateway's sourceIp in Lambda. */
  socketIp: (c: Context) => string | undefined
  /** The signed-in user, or null without a valid token. */
  authenticate: Authenticate
  clock?: () => Date
}

export function errorBody(code: string, message: string, fields?: Record<string, string>) {
  return { error: fields ? { code, message, fields } : { code, message } }
}

export function createApp(options: AppOptions): Hono<AppEnv> {
  const { surface, services: s, config, log } = options
  const clock = options.clock ?? (() => new Date())
  const app = new Hono<AppEnv>()

  app.onError((error, c) => {
    if (error instanceof AppError) {
      return c.json(errorBody(error.code, error.message, error.fields), error.status as ContentfulStatusCode)
    }
    log.error('Unhandled error', { requestId: c.get('requestId'), method: c.req.method, path: c.req.path, error })
    return c.json(errorBody(ERROR_CODES.internal, 'Something went wrong on our side. Please try again.'), 500)
  })

  app.notFound((c) => c.json(errorBody(ERROR_CODES.notFound, 'Not found.'), 404))

  app.use('*', async (c, next) => {
    const started = performance.now()
    const requestId = newRequestId()
    c.set('requestId', requestId)
    await next()
    c.header('X-Request-Id', requestId)
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    log.info('request', {
      requestId,
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      ms: Math.round(performance.now() - started),
    })
  })

  // Behind CloudFront: refuse requests that didn't come through it (and so skipped the firewall).
  const originSecret = config.ORIGIN_VERIFY_SECRET
  if (originSecret) {
    app.use('/api/*', async (c, next) => {
      if (!safeEqual(c.req.header('x-origin-verify') ?? '', originSecret)) throw fail.forbidden('Use the site address.')
      await next()
    })
  }

  // Other websites can't make a visitor's browser like or report things. (Every write also needs a custom header or
  // a JSON body, which browsers won't send cross-site without a CORS preflight that this API never approves.)
  app.use('/api/*', async (c, next) => {
    if (c.req.header('sec-fetch-site') === 'cross-site') throw fail.forbidden('Requests from other sites are refused.')
    await next()
  })

  app.use(
    '/api/*',
    bodyLimit({
      maxSize: RATE_LIMITS.requestBodyBytes,
      onError: (c) => c.json(errorBody(ERROR_CODES.payloadTooLarge, 'That request is too large.'), 413),
    }),
  )

  /* ---------------------------------------------------------------- who is calling */

  // CloudFront's viewer-address header is only trusted when requests are known to come through CloudFront.
  const trustCdnHeaders = Boolean(originSecret)
  const requestIp = (c: Context) => {
    const header = (name: string) =>
      name === 'cloudfront-viewer-address' && !trustCdnHeaders ? undefined : c.req.header(name)
    return clientIp(header, options.socketIp(c), config.TRUSTED_PROXY_HOPS)
  }
  /** The browser calling, by its X-Visitor-Id header (or, without one, `otherwise`: a beacon's, from its body). */
  const visitorOf = (c: Context, otherwise?: string): Visitor => {
    const id = visitorIdSchema.safeParse(c.req.header('x-visitor-id') ?? otherwise)
    if (!id.success) throw fail.badRequest('Missing or invalid X-Visitor-Id header.')
    return { visitorId: id.data.toLowerCase(), ip: requestIp(c).ip, userAgent: c.req.header('user-agent') }
  }
  const visitor: MiddlewareHandler<AppEnv> = async (c, next) => {
    c.set('visitor', visitorOf(c))
    await next()
  }

  const signedIn: MiddlewareHandler<AppEnv> = async (c, next) => {
    const identity = await options.authenticate(c)
    if (!identity) throw fail.unauthorized()
    c.set('identity', identity)
    await next()
  }

  // Every /api/admin/* route: signed in (401 otherwise), then an admin by the server's own rule (403 otherwise).
  const admin: MiddlewareHandler<AppEnv> = async (c, next) => {
    const identity = c.get('identity')
    if (!identity.isAdmin) {
      log.warn('Admin route refused', { requestId: c.get('requestId'), path: c.req.path, sub: identity.sub })
      throw fail.forbidden('Only admins can do that.')
    }
    await next()
  }

  /* ---------------------------------------------------------------- routes */

  // Says where the visitor's IP came from (not the IP), so the smoke test can confirm per-IP limits see real
  // visitors behind CloudFront rather than CloudFront's own addresses.
  app.get('/api/health', (c) =>
    c.json({ ok: true as const, surface, time: clock().toISOString(), ipSource: requestIp(c).source }),
  )

  if (surface !== 'api') {
    app.post('/api/presence', async (c) => {
      const { seen, used, viewed, visitorId, leaving, temporary, source } = await readJson(c, heartbeatRequest)
      const caller = { ...visitorOf(c, visitorId), temporary, source: leaving ? undefined : source }
      const events = { seen, used: [...used, ...viewed] }
      if (leaving) {
        await s.engagement.leave(caller, events)
        return c.body(null, 204) // nobody reads the reply to a beacon
      }
      const counters = await s.engagement.heartbeat(caller, events)
      if (!temporary) {
        // The app reads it, so it isn't HttpOnly: it is the same ID as in localStorage, and stands for nothing else.
        setCookie(c, VISITOR_COOKIE.name, caller.visitorId, {
          path: '/',
          maxAge: VISITOR_COOKIE.maxAgeSeconds,
          sameSite: 'Lax',
          // (Always, behind CloudFront. Locally the site is on http, where browsers may refuse Secure cookies.)
          secure: new URL(c.req.url).protocol === 'https:',
        })
      }
      return c.json(counters)
    })
    app.put('/api/prompts/:id/like', visitor, async (c) =>
      c.json(await s.engagement.like(c.get('visitor'), promptIdParam(c))),
    )
    app.delete('/api/prompts/:id/like', visitor, async (c) =>
      c.json(await s.engagement.unlike(c.get('visitor'), promptIdParam(c))),
    )
    app.post('/api/prompts/:id/copy', visitor, async (c) =>
      c.json(await s.engagement.copy(c.get('visitor'), promptIdParam(c))),
    )
    app.post('/api/reports', visitor, async (c) =>
      c.json(await s.engagement.report(c.get('visitor'), await readJson(c, reportRequest))),
    )
  }

  if (surface !== 'engage') {
    app.get('/api/me', signedIn, async (c) => c.json(await s.profiles.me(c.get('identity'))))
    app.post('/api/me', signedIn, async (c) =>
      c.json(await s.profiles.create(c.get('identity'), await readJson(c, profileRequest)), 201),
    )
    app.patch('/api/me', signedIn, async (c) =>
      c.json(await s.profiles.update(c.get('identity'), await readJson(c, profileRequest))),
    )
    app.get('/api/me/prompts', signedIn, async (c) => c.json(await s.prompts.listMine(c.get('identity'))))
    app.post('/api/me/avatar', signedIn, async (c) => {
      const { contentType } = await readJson(c, avatarRequest)
      return c.json(await s.avatars.createSlot(c.get('identity'), contentType), 201)
    })
    app.put('/api/me/avatar', signedIn, async (c) => {
      const { contentType } = await readJson(c, avatarRequest)
      return c.json(await s.avatars.set(c.get('identity'), contentType))
    })
    app.delete('/api/me/avatar', signedIn, async (c) => c.json(await s.avatars.remove(c.get('identity'))))
    app.get('/api/handles/:handle', signedIn, async (c) =>
      c.json(await s.profiles.checkHandle(c.get('identity'), c.req.param('handle'))),
    )

    app.post('/api/uploads', signedIn, async (c) => {
      const { contentType } = await readJson(c, uploadRequest)
      return c.json(await s.uploads.createSlot(c.get('identity'), contentType), 201)
    })
    app.post('/api/prompts', signedIn, async (c) =>
      c.json(await s.prompts.submit(c.get('identity'), await readJson(c, promptRequest)), 201),
    )
    app.patch('/api/prompts/:id', signedIn, async (c) => {
      const id = promptIdParam(c)
      return c.json(await s.prompts.update(c.get('identity'), id, await readJson(c, promptRequest)))
    })
    app.delete('/api/prompts/:id', signedIn, async (c) =>
      c.json(await s.deletion.remove(c.get('identity'), 'prompt', promptIdParam(c))),
    )
    app.get('/api/me/skills', signedIn, async (c) => c.json(await s.skills.listMine(c.get('identity'))))
    app.post('/api/skills', signedIn, async (c) =>
      c.json(await s.skills.submit(c.get('identity'), await readJson(c, skillRequest)), 201),
    )
    app.patch('/api/skills/:id', signedIn, async (c) => {
      const id = skillIdParam(c)
      return c.json(await s.skills.update(c.get('identity'), id, await readJson(c, skillRequest)))
    })
    app.delete('/api/skills/:id', signedIn, async (c) =>
      c.json(await s.deletion.remove(c.get('identity'), 'skill', skillIdParam(c))),
    )

    app.get('/api/admin/visitor-sources', signedIn, admin, async (c) =>
      c.json(await s.visitorSources.report(c.get('identity'))),
    )
    app.get('/api/admin/queue', signedIn, admin, async (c) => c.json(await s.moderation.queue(c.get('identity'))))
    app.post('/api/admin/prompts/:id/approve', signedIn, admin, async (c) =>
      c.json(await s.moderation.approve(c.get('identity'), promptIdParam(c))),
    )
    app.post('/api/admin/prompts/:id/reject', signedIn, admin, async (c) => {
      const id = promptIdParam(c)
      const { reason } = await readJson(c, rejectRequest)
      return c.json(await s.moderation.reject(c.get('identity'), id, reason))
    })
    app.post('/api/admin/prompts/:id/remove', signedIn, admin, async (c) => {
      const id = promptIdParam(c)
      const { reason } = await readJson(c, moderationRequest)
      return c.json(await s.moderation.remove(c.get('identity'), id, reason))
    })
    app.post('/api/admin/skills/:id/approve', signedIn, admin, async (c) =>
      c.json(await s.moderation.approveSkill(c.get('identity'), skillIdParam(c))),
    )
    app.post('/api/admin/skills/:id/reject', signedIn, admin, async (c) => {
      const id = skillIdParam(c)
      const { reason } = await readJson(c, rejectRequest)
      return c.json(await s.moderation.rejectSkill(c.get('identity'), id, reason))
    })
    // The images of what is published.
    app.post('/api/admin/uploads', signedIn, admin, async (c) => {
      const { contentType } = await readJson(c, uploadRequest)
      return c.json(await s.uploads.createAdminSlot(c.get('identity'), contentType), 201)
    })
    for (const [kind, idParam] of [
      ['prompt', promptIdParam],
      ['skill', skillIdParam],
    ] as const) {
      app.get(`/api/admin/${kind}s/:id/images`, signedIn, admin, async (c) =>
        c.json(await s.images.list(c.get('identity'), kind, idParam(c))),
      )
      app.put(`/api/admin/${kind}s/:id/images`, signedIn, admin, async (c) => {
        const id = idParam(c)
        return c.json(await s.images.set(c.get('identity'), kind, id, await readJson(c, itemImagesRequest)))
      })
    }
    // The Admin choice flag and credits, on prompts and skills; and taking a skill down.
    app.get('/api/admin/choice', signedIn, admin, async (c) =>
      c.json(await s.curation.list(c.get('identity'), (c.req.query('q') ?? '').trim().slice(0, 100))),
    )
    app.patch('/api/admin/prompts/:id', signedIn, admin, async (c) => {
      const id = promptIdParam(c)
      return c.json(await s.curation.update(c.get('identity'), 'prompt', id, await readJson(c, curationRequest)))
    })
    app.patch('/api/admin/skills/:id', signedIn, admin, async (c) => {
      const id = skillIdParam(c)
      return c.json(await s.curation.update(c.get('identity'), 'skill', id, await readJson(c, curationRequest)))
    })
    app.post('/api/admin/skills/:id/remove', signedIn, admin, async (c) => {
      const id = skillIdParam(c)
      const { reason } = await readJson(c, moderationRequest)
      return c.json(await s.curation.removeSkill(c.get('identity'), id, reason))
    })
    app.get('/api/admin/reports', signedIn, admin, async (c) => c.json(await s.moderation.reports(c.get('identity'))))
    app.post('/api/admin/reports/:id/resolve', signedIn, admin, async (c) => {
      const id = reportIdParam(c)
      const { action } = await readJson(c, resolveReportRequest)
      return c.json(await s.moderation.resolveReport(c.get('identity'), id, action))
    })
    app.get('/api/admin/avatars', signedIn, admin, async (c) => c.json(await s.moderation.avatars(c.get('identity'))))
    app.post('/api/admin/users/:handle/remove-avatar', signedIn, admin, async (c) =>
      c.json(await s.moderation.removeAvatar(c.get('identity'), parse(handleSchema, c.req.param('handle')))),
    )
    app.post('/api/admin/users/:handle/ban', signedIn, admin, async (c) => {
      const handle = parse(handleSchema, c.req.param('handle'))
      const { reason } = await readJson(c, banRequest)
      return c.json(await s.moderation.setBan(c.get('identity'), handle, true, reason))
    })
    app.post('/api/admin/users/:handle/unban', signedIn, admin, async (c) =>
      c.json(await s.moderation.setBan(c.get('identity'), parse(handleSchema, c.req.param('handle')), false)),
    )
  }

  return app
}
