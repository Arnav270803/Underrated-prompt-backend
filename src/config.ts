import { z } from 'zod'
import { invalidAdminEmails, parseAdminEmails } from './core/admins'

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1')
  .optional()

const schema = z.object({
  STAGE: z.string().default('dev'),

  /** pglite: PostgreSQL inside Node (local dev and tests). postgres: a real server (Docker or RDS). */
  DB_MODE: z.enum(['pglite', 'postgres']).default('pglite'),
  /** Folder for PGlite data. Empty means in-memory. */
  PGLITE_DIR: z.string().optional(),
  /** Full connection string for a local PostgreSQL. */
  DATABASE_URL: z.string().optional(),
  /** RDS: host, database and user; the password is a short-lived IAM token. */
  DB_HOST: z.string().optional(),
  DB_PORT: z.coerce.number().int().default(5432),
  DB_NAME: z.string().default('underrated'),
  DB_USER: z.string().default('app'),
  DB_IAM_AUTH: bool,
  DB_POOL_MAX: z.coerce.number().int().min(1).default(1),
  /** Overrides the role's 5-second statement limit (the publisher's bigger queries). */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  AWS_REGION: z.string().default('us-east-1'),
  MIGRATIONS_DIR: z.string().optional(),

  /** local: files under LOCAL_DATA_DIR, served by the dev server. s3: the real buckets. */
  STORAGE_MODE: z.enum(['local', 's3']).default('local'),
  LOCAL_DATA_DIR: z.string().default('.data/storage'),
  PUBLIC_BUCKET: z.string().optional(),
  PRIVATE_BUCKET: z.string().optional(),
  /** The site's address, for absolute links in link previews and the sitemap. */
  PUBLIC_BASE_URL: z.string().default('http://localhost:5173'),

  /** apigw: trust the identity API Gateway verified. dev: accept tokens signed with DEV_AUTH_SECRET. */
  AUTH_MODE: z.enum(['apigw', 'dev']).default('dev'),
  DEV_AUTH_SECRET: z.string().default('dev-only-secret-not-for-production'),
  /**
   * Who may use the admin routes: comma-separated emails, compared case-insensitively (src/http/auth.ts).
   * Always set in AWS (from SSM, by the deploy). Empty in AWS: nobody. Empty locally: the dev sign-in's
   * "admin" box (the ADMIN_GROUP in the dev token) decides.
   */
  ADMIN_EMAILS: z
    .string()
    .default('')
    .refine((value) => invalidAdminEmails(value).length === 0, 'must be a comma-separated list of email addresses')
    .transform(parseAdminEmails),
  ADMIN_GROUP: z.string().default('admin'),

  /** CloudFront sends this header; requests without it are refused (so the firewall can't be skipped). */
  ORIGIN_VERIFY_SECRET: z.string().optional(),
  /** Scrambles IP addresses for rate limits. */
  IP_HASH_SECRET: z.string().default('dev-only-ip-secret'),
  /** How many proxies in front of the API add themselves to X-Forwarded-For. */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).default(0),

  /** For the ops Lambda. */
  PUBLISHER_FUNCTION: z.string().optional(),
  ALERT_TOPIC_ARN: z.string().optional(),
  API_ID: z.string().optional(),
  API_STAGE: z.string().default('$default'),
  DISTRIBUTION_ID: z.string().optional(),
  /** The API's normal throttles, which the kill switch sets to 0 and `restore` puts back (JSON). */
  API_THROTTLES: z.string().optional(),

  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
})

export type Config = z.infer<typeof schema>

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env)
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    throw new Error(`Invalid configuration: ${problems}`)
  }
  const config = parsed.data
  if (env.AWS_LAMBDA_FUNCTION_NAME) assertSafeForAws(config)
  return config
}

/** In AWS, refuse to start with development settings. */
function assertSafeForAws(config: Config) {
  const problems: string[] = []
  if (config.AUTH_MODE !== 'apigw') problems.push('AUTH_MODE must be apigw')
  if (config.STORAGE_MODE !== 's3') problems.push('STORAGE_MODE must be s3')
  if (config.DB_MODE !== 'postgres') problems.push('DB_MODE must be postgres')
  if (config.IP_HASH_SECRET.startsWith('dev-only')) problems.push('IP_HASH_SECRET is the development default')
  if (problems.length) throw new Error(`Unsafe configuration for AWS: ${problems.join('; ')}`)
}
