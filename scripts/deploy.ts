/**
 * Deploys to AWS (us-east-1). Needs the AWS CLI, signed in. Run from this folder.
 *
 * It only ever uses the AWS CLI profile "underrated" (never your default login) and only the account you confirm:
 *   npm run deploy -- --check                              read-only: account, limits, what exists
 *   npm run deploy -- confirm-account <12-digit id>        locks the project to that account
 *   npm run deploy -- --google-client-id <id> --alert-email you@example.com [--auth-prefix <prefix>]
 *                     [--domain www.example.com --domain-aliases example.com --certificate-arn <arn>]
 *                     [--waf] [--stage prod] [--yes]
 *   npm run deploy -- frontend [--frontend ../frontend]      builds the frontend for AWS and uploads it
 *   npm run deploy -- admin --email you@gmail.com            sets the admin list (who may review); the next
 *                                                            backend deploy applies it
 *   npm run deploy -- cost-tag                               lets the budget see this project's costs (once,
 *                                                            a day after the first deploy)
 *
 * The backend deploy: read-only checks → your "yes" → two random app secrets (created once) → CDK bootstrap if
 * needed → Lambda bundles → network and database stack → database logins (first time) and migrations → the app
 * stack. `--waf` turns the firewall on; leave it off until launch (docs/RUNBOOK.md).
 *
 * A domain's three flags belong to every backend deploy from then on, like the Google client ID. One without them
 * would take the domain off the site, so it is refused (`--no-domain` does that on purpose).
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { certificateProblem, type Domain, deployedDomain, parseDomain } from '../infra/domain'
import { PROJECT_TAG, parameterNames } from '../infra/settings'
import { parseAdminEmails } from '../src/core/admins'
import {
  aws,
  awsJson,
  confirmAccount,
  invokeLambda,
  profile,
  region,
  run,
  stackNames,
  stackOutputs,
  verifyAccount,
} from './aws-cli'

const args = process.argv.slice(2)
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const has = (name: string) => args.includes(`--${name}`)
const stage = flag('stage') ?? 'prod'
const { data: dataStack, app: appStack } = stackNames(stage)

async function confirm(question: string): Promise<boolean> {
  if (has('yes')) return true
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(`${question} Type "yes" to continue: `)
  rl.close()
  return answer.trim().toLowerCase() === 'yes'
}

/* ---------------------------------------------------------------- frontend */

async function deployFrontend() {
  verifyAccount()
  const frontend = resolve(flag('frontend') ?? '../frontend')
  if (!existsSync(join(frontend, 'package.json'))) throw new Error(`No frontend project at ${frontend}`)
  const outputs = stackOutputs(appStack)
  const bucket = outputs.SiteBucketName
  if (!bucket) throw new Error(`Stack ${appStack} not found. Deploy the backend first.`)

  // Build settings for this deployment (kept out of git by the frontend's .gitignore).
  const env = [
    'VITE_API_MODE=live',
    'VITE_AUTH_MODE=cognito',
    `VITE_COGNITO_AUTHORITY=https://cognito-idp.${region}.amazonaws.com/${outputs.UserPoolId}`,
    `VITE_COGNITO_CLIENT_ID=${outputs.UserPoolClientId}`,
    `VITE_COGNITO_DOMAIN=${outputs.AuthDomain}`,
    `VITE_UPLOADS_ORIGIN=https://${outputs.UploadsBucketName}.s3.amazonaws.com https://${outputs.UploadsBucketName}.s3.${region}.amazonaws.com`,
    // Link previews need absolute URLs (og:image, og:url).
    `VITE_SITE_URL=${outputs.SiteUrl}`,
  ]
  writeFileSync(join(frontend, '.env.production.local'), `${env.join('\n')}\n`)
  console.log('Building the frontend for AWS...')
  run('npm', ['run', 'build'], { cwd: frontend })

  const dist = join(frontend, 'dist')
  if (!(await confirm(`Upload the build to s3://${bucket} and refresh the CDN?`))) return
  // Hashed assets: cached for a year. Only this folder is synced with --delete: data/, img/ and og/ belong
  // to the publisher and must never be touched here.
  run('aws', [
    's3',
    'sync',
    join(dist, 'assets'),
    `s3://${bucket}/assets`,
    '--delete',
    '--cache-control',
    'public, max-age=31536000, immutable',
    '--region',
    region,
  ])
  const files: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) {
        if (relative(dist, full) !== 'assets') walk(full)
      } else files.push(relative(dist, full).split(sep).join('/'))
    }
  }
  walk(dist)
  for (const file of files) {
    const cache = file === 'index.html' || file === 'robots.txt' ? 'no-cache' : 'public, max-age=3600'
    const type = file === 'robots.txt' ? ['--content-type', 'text/plain; charset=utf-8'] : []
    run('aws', [
      's3',
      'cp',
      join(dist, file),
      `s3://${bucket}/${file}`,
      '--cache-control',
      cache,
      ...type,
      '--region',
      region,
    ])
  }
  // The CDN keeps files other than index.html and robots.txt for up to an hour: refresh the ones at the root
  // (icons, the link-preview image, robots.txt) so a new look shows at once. About ten paths; the first 1,000
  // a month are free.
  const rootFiles = files.filter((file) => !file.includes('/')).map((file) => `/${file}`)
  aws(['cloudfront', 'create-invalidation', '--distribution-id', outputs.DistributionId!, '--paths', '/', ...rootFiles])
  console.log(`\nFrontend live at ${outputs.SiteUrl}`)
}

/* ---------------------------------------------------------------- admin */

const ADMIN_GROUP = 'admin'

/** The admin list saved in SSM (empty if it was never set). */
function readAdminEmails(): string[] {
  const result = aws(['ssm', 'get-parameter', '--name', parameterNames(stage).adminEmails], true)
  return result.ok ? parseAdminEmails(JSON.parse(result.out).Parameter?.Value) : []
}

/**
 * Sets the admin list: the only accounts the admin routes accept (verified email, any letter case). It works
 * before the person has ever signed in. The Cognito `admin` group is kept in step with the list, for the AWS
 * console; it grants nothing by itself. The API picks the list up on the next backend deploy.
 */
async function makeAdmin() {
  verifyAccount()
  const raw = flag('email')
  if (!raw) throw new Error('Usage: npm run deploy -- admin --email you@gmail.com   (several: a@x.com,b@y.com)')
  const emails = parseAdminEmails(raw)
  const name = parameterNames(stage).adminEmails
  aws(['ssm', 'put-parameter', '--name', name, '--type', 'String', '--overwrite', '--value', emails.join(',')])
  console.log(`Admin list saved in SSM (${name}): ${emails.join(', ')}`)

  const poolId = stackOutputs(appStack).UserPoolId
  if (poolId) {
    const emailOf = (user: { Attributes?: Array<{ Name: string; Value: string }> }) =>
      (user.Attributes?.find((a) => a.Name === 'email')?.Value ?? '').toLowerCase()
    const group = ['--user-pool-id', poolId, '--group-name', ADMIN_GROUP]
    for (const member of awsJson(['cognito-idp', 'list-users-in-group', ...group]).Users ?? []) {
      if (emails.includes(emailOf(member))) continue
      aws(['cognito-idp', 'admin-remove-user-from-group', ...group, '--username', member.Username])
      console.log(`  ${emailOf(member) || member.Username}: not on the list, taken out of the admin group`)
    }
    for (const email of emails) {
      const user = awsJson(['cognito-idp', 'list-users', '--user-pool-id', poolId, '--filter', `email = "${email}"`])
        .Users?.[0]
      if (!user) {
        console.log(`  ${email}: hasn't signed in yet. Nothing to do: the admin pages appear on their first sign-in.`)
        continue
      }
      aws(['cognito-idp', 'admin-add-user-to-group', ...group, '--username', user.Username])
      console.log(`  ${email}: signed in before, added to the admin group too`)
    }
  }
  console.log(
    '\nThe API applies the list on the next backend deploy (your usual `npm run deploy -- ...` command).\n' +
      'Admins see the "Admin" link once it is live (sign out and in again if a tab was already open).',
  )
}

/* ---------------------------------------------------------------- cost tag */

/**
 * The budget and its kill switch count only costs tagged with PROJECT_TAG, and AWS Billing uses a tag only once
 * it is activated. It can be activated only after AWS has seen it on billed resources, up to a day after the
 * first deploy. (Each Cost Explorer call costs $0.01.)
 */
function costTag(activate: boolean): string {
  const listed = aws(['ce', 'list-cost-allocation-tags', '--tag-keys', PROJECT_TAG.key, '--type', 'UserDefined'], true)
  if (!listed.ok) return `could not check (${listed.err.split('\n')[0]})`
  const status: string | undefined = JSON.parse(listed.out).CostAllocationTags?.[0]?.Status
  if (status === 'Active') return 'active (the budget counts this project only)'
  if (!status) {
    return (
      'not seen by AWS Billing yet (up to a day after the first deploy). Until it is active the budget counts ' +
      'nothing; then run:  npm run deploy -- cost-tag'
    )
  }
  if (!activate) return 'seen by AWS Billing, not active yet (the next deploy or "npm run deploy -- cost-tag" does it)'
  const result = aws(
    [
      'ce',
      'update-cost-allocation-tags-status',
      '--cost-allocation-tags-status',
      `TagKey=${PROJECT_TAG.key},Status=Active`,
    ],
    true,
  )
  const errors: Array<{ Code?: string; Message?: string }> = result.ok
    ? (JSON.parse(result.out || '{}').Errors ?? [])
    : [{ Message: result.err.split('\n')[0] }]
  return errors.length
    ? `could not activate (${errors[0]!.Message ?? errors[0]!.Code})`
    : 'activated (the budget counts this project from now on)'
}

/* ---------------------------------------------------------------- domain */

/** Shows the domain. Stops a deploy that CloudFront would refuse, or that would take the live site's domain away. */
function checkDomain(site: Domain, live: string | undefined) {
  if (site.domain) {
    const names = [site.domain, ...site.domainAliases]
    const found = aws(['acm', 'describe-certificate', '--certificate-arn', site.certificateArn!], true)
    const problem = found.ok ? certificateProblem(JSON.parse(found.out).Certificate, names) : 'not found'
    console.log(`  Domain        ${names.join(', ')}: certificate ${problem ?? 'issued'}`)
    if (!problem) return
    console.log('\nCloudFront needs an issued certificate for all of them (docs/RUNBOOK.md, "A domain of your own").')
    process.exit(1)
  }
  console.log(`  Domain        ${live ? `${live} is on the site, no --domain given` : 'none: the CloudFront address'}`)
  if (!live || has('check') || has('no-domain')) return
  console.log(
    `\nThis deploy would take ${live} off the site. Repeat --domain, --domain-aliases and --certificate-arn ` +
      '(docs/RUNBOOK.md, "A domain of your own"), or add --no-domain if that is what you want.',
  )
  process.exit(1)
}

/* ---------------------------------------------------------------- backend */

async function deployBackend() {
  const site = parseDomain(flag('domain'), flag('domain-aliases'), flag('certificate-arn'))
  console.log(`Read-only checks (AWS CLI profile "${profile}")\n`)
  // The read-only check may run before the account is confirmed; anything that changes AWS may not.
  const identity = verifyAccount({ readOnly: has('check') })
  console.log(`  AWS account   ${identity.Account} (${identity.Arn})`)
  if (String(identity.Arn).endsWith(':root')) {
    console.log('\n  These are root user keys. Create an IAM user for this instead (docs/RUNBOOK.md).')
    process.exit(1)
  }
  console.log(`  Region        ${region} (US East, N. Virginia)`)
  const limit = awsJson(['lambda', 'get-account-settings']).AccountLimit?.ConcurrentExecutions ?? 0
  const lambdaCaps = limit >= 100
  console.log(
    `  Lambda limit  ${limit}${lambdaCaps ? '' : ' (below 100: per-pool caps are skipped until AWS raises it)'}`,
  )
  // New accounts (since July 2025) start on the Free plan, where RDS allows only 1 day of backups.
  const plan = aws(['freetier', 'get-account-plan-state'], true)
  const planState = plan.ok ? JSON.parse(plan.out) : {}
  const freePlan = planState.accountPlanType === 'FREE'
  const credits = Number(planState.accountPlanRemainingCredits?.amount ?? 0).toFixed(2)
  const planEnds = String(planState.accountPlanExpirationDate ?? '').slice(0, 10)
  console.log(
    `  Account plan  ${freePlan ? `Free ($${credits} of credits left, until ${planEnds}): 1 day of database backups; upgrade before launch` : (planState.accountPlanType ?? 'Paid')}`,
  )
  const stackStatus = (name: string): string | null => {
    const result = aws(
      ['cloudformation', 'describe-stacks', '--stack-name', name, '--query', 'Stacks[0].StackStatus'],
      true,
    )
    return result.ok ? JSON.parse(result.out) : null
  }
  const existing = [dataStack, appStack].flatMap((name) => {
    const status = stackStatus(name)
    return status ? [{ name, status }] : []
  })
  console.log(
    `  Stacks        ${existing.length ? `already there: ${existing.map((s) => `${s.name} (${s.status})`).join(', ')}` : 'none yet (first deploy)'}`,
  )
  const failed = existing.find((s) => s.status === 'ROLLBACK_COMPLETE')
  if (failed) {
    console.log(
      `\n${failed.name} is what's left of a first deploy that failed, and must be deleted before deploying again ` +
        '(docs/RUNBOOK.md, "A first deploy that failed").',
    )
    process.exit(1)
  }
  const toolkit = aws(['cloudformation', 'describe-stacks', '--stack-name', 'CDKToolkit'], true).ok
  console.log(`  CDK bootstrap ${toolkit ? 'done' : 'not yet (will run)'}`)

  const googleClientId = flag('google-client-id')
  const googleSecret = `underrated/${stage}/google-client-secret`
  if (googleClientId) {
    const secret = aws(['secretsmanager', 'describe-secret', '--secret-id', googleSecret], true)
    console.log(`  Google secret ${secret.ok ? 'found' : 'MISSING'} (${googleSecret})`)
    if (!secret.ok) {
      console.log(
        `\nStore it first (the client secret from Google Cloud Console):\n  aws secretsmanager create-secret --profile ${profile} --region ${region} --name ${googleSecret} --secret-string "<client secret>"`,
      )
      process.exit(1)
    }
  } else {
    console.log('  Google        no --google-client-id: the site deploys, but sign-in stays off until you add it')
  }
  const before = stackOutputs(appStack)
  checkDomain(site, deployedDomain(before))
  console.log(`  Firewall      ${has('waf') ? 'on' : 'off (until launch)'}`)
  const adminEmails = readAdminEmails()
  console.log(
    `  Admins        ${adminEmails.length ? adminEmails.join(', ') : 'none yet: npm run deploy -- admin --email <your gmail>'}`,
  )
  if (has('check')) {
    console.log(`  Cost tag      ${costTag(false)}`)
    return
  }

  console.log(
    '\nThis creates or updates billable resources. The database costs about $0.47 a day while it runs (pause it with npm run aws:pause).',
  )
  if (!(await confirm('Deploy?'))) return

  // Random secrets, created once and kept in SSM Parameter Store (free).
  const params = parameterNames(stage)
  for (const name of [params.ipHashSecret, params.originSecret]) {
    if (!aws(['ssm', 'get-parameter', '--name', name], true).ok) {
      aws([
        'ssm',
        'put-parameter',
        '--name',
        name,
        '--type',
        'String',
        '--value',
        randomBytes(32).toString('base64url'),
      ])
      console.log(`  created ${name}`)
    }
  }

  if (!toolkit) run('npx', ['cdk', 'bootstrap', `aws://${identity.Account}/${region}`, '--profile', profile])
  run('node', ['scripts/build-lambdas.mjs'])

  const context = [
    ['stage', stage],
    ['googleClientId', googleClientId],
    ['alertEmail', flag('alert-email')],
    ['domain', site.domain],
    ['domainAliases', site.domainAliases.join(',')],
    ['certificateArn', site.certificateArn],
    ['authDomainPrefix', flag('auth-prefix')],
    ['lambdaCaps', String(lambdaCaps)],
    ['freePlan', String(freePlan)],
    ['waf', has('waf') ? 'true' : 'false'],
    ['adminEmails', adminEmails.join(',')],
  ].flatMap(([key, value]) => (value ? ['-c', `${key}=${value}`] : []))
  mkdirSync('.deploy', { recursive: true })
  const cdk = (stackName: string) =>
    run('npx', [
      'cdk',
      'deploy',
      stackName,
      '--require-approval',
      'never',
      '--outputs-file',
      `.deploy/${stackName}.json`,
      '--profile',
      profile,
      ...context,
    ])

  console.log(`\n1/3 Network and database (${dataStack}). The first time takes about 15 minutes.`)
  cdk(dataStack)

  console.log('\n2/3 Database logins and tables')
  const data = stackOutputs(dataStack)
  const migrateFn = data.MigrateFunctionName!
  if (!invokeLambda(migrateFn, { action: 'status' }).ok) {
    // First deploy: the migrator can't sign in yet. Set up the logins as the master user, whose password
    // CDK generated into Secrets Manager. It is read with your AWS login and handed to the Lambda once.
    console.log('  Setting up the database logins (first deploy)...')
    const secret = JSON.parse(
      aws(['secretsmanager', 'get-secret-value', '--secret-id', data.DatabaseSecretArn!, '--query', 'SecretString'])
        .out,
    )
    const { username, password } = JSON.parse(secret) as { username: string; password: string }
    const setup = invokeLambda(migrateFn, { action: 'bootstrap', masterUser: username, masterPassword: password })
    if (!setup.ok) throw new Error(`Database setup failed: ${setup.body}`)
  }
  const migrated = invokeLambda(migrateFn, { action: 'migrate' })
  if (!migrated.ok) throw new Error(`Migrations failed: ${migrated.body}`)
  console.log(`  ${migrated.body}`)

  console.log(`\n3/3 Storage, sign-in, API, CDN, publisher, alarms (${appStack}). About 10–15 minutes.`)
  cdk(appStack)

  const outputs = stackOutputs(appStack)
  console.log(`\nBudget cost tag: ${costTag(true)}`)
  if (before.SiteUrl && before.SiteUrl !== outputs.SiteUrl) {
    console.log(
      `\nThe address was ${before.SiteUrl}. Link previews and the sitemap still say so: docs/RUNBOOK.md, "A domain of your own".`,
    )
  }
  console.log(`
Deployed: ${outputs.SiteUrl}

Next:
  - Confirm the subscription email AWS just sent (alarms and budget alerts).
  - Upload the site:          npm run deploy -- frontend
  - Admin list:               ${adminEmails.length ? adminEmails.join(', ') : 'none yet: npm run deploy -- admin --email <your gmail>, then deploy again'}
  - Smoke test:               npm run smoke -- --base ${outputs.SiteUrl} --api-url https://${outputs.ApiId}.execute-api.${region}.amazonaws.com
  - Google sign-in goes back to: ${outputs.GoogleRedirectUri} (must be in the Google client's redirect URIs)`)
}

const command = args[0]
if (command === 'confirm-account') confirmAccount(args[1] ?? '')
else if (command === 'frontend') await deployFrontend()
else if (command === 'admin') await makeAdmin()
else if (command === 'cost-tag') {
  verifyAccount()
  console.log(`Budget cost tag: ${costTag(true)}`)
} else await deployBackend()
