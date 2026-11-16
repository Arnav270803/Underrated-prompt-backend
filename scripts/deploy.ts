/**
 * Deploys the backend to AWS. Needs the AWS CLI (signed in) and is run by you, not by CI.
 *
 *   npm run deploy -- --check                          read-only checks only (account, limits, what exists)
 *   npm run deploy -- --google-client-id <id> --alert-email you@example.com [--domain example.com
 *                     --certificate-arn <arn>] [--stage prod] [--yes]
 *   npm run deploy -- frontend --dist ../frontend/dist  uploads a frontend build to the site bucket
 *
 * Steps (docs/RUNBOOK.md explains each): read-only checks → your "yes" → secrets for IP hashing and the origin
 * header (created once) → CDK bootstrap if needed → Lambda bundles → network and database stack → migrations
 * (stops with instructions if the one-time role setup hasn't been done) → app stack → next steps.
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parameterNames } from '../infra/settings'

const args = process.argv.slice(2)
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const has = (name: string) => args.includes(`--${name}`)
const stage = flag('stage') ?? 'prod'
const region = 'us-east-1'
const dataStack = `Underrated-${stage}-data`
const appStack = `Underrated-${stage}-app`
const windows = process.platform === 'win32'

function run(command: string, commandArgs: string[], options: { quiet?: boolean; allowFail?: boolean } = {}) {
  const result = spawnSync(command, commandArgs, {
    encoding: 'utf8',
    shell: windows,
    stdio: options.quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: { ...process.env, AWS_REGION: region, AWS_DEFAULT_REGION: region },
  })
  if (result.status !== 0 && !options.allowFail) {
    throw new Error(`${command} ${commandArgs.join(' ')} failed:\n${result.stderr ?? ''}`)
  }
  return { ok: result.status === 0, out: (result.stdout ?? '').trim(), err: (result.stderr ?? '').trim() }
}

const aws = (commandArgs: string[], allowFail = false) =>
  run('aws', [...commandArgs, '--region', region, '--output', 'json'], { quiet: true, allowFail })

// biome-ignore lint/suspicious/noExplicitAny: AWS CLI JSON output
const awsJson = (commandArgs: string[]): any => JSON.parse(aws(commandArgs).out || '{}')

function stackOutputs(name: string): Record<string, string> {
  const result = aws(['cloudformation', 'describe-stacks', '--stack-name', name], true)
  if (!result.ok) return {}
  const outputs = JSON.parse(result.out).Stacks?.[0]?.Outputs ?? []
  return Object.fromEntries(
    outputs.map((o: { OutputKey: string; OutputValue: string }) => [o.OutputKey, o.OutputValue]),
  )
}

async function confirm(question: string): Promise<boolean> {
  if (has('yes')) return true
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(`${question} Type "yes" to continue: `)
  rl.close()
  return answer.trim().toLowerCase() === 'yes'
}

/* ---------------------------------------------------------------- frontend upload */

async function deployFrontend() {
  const dist = flag('dist') ?? '../frontend/dist'
  if (!existsSync(join(dist, 'index.html')))
    throw new Error(`No build at ${dist} (run "npm run build" in the frontend)`)
  const outputs = stackOutputs(appStack)
  const bucket = outputs.SiteBucketName
  if (!bucket) throw new Error(`Stack ${appStack} not found. Deploy the backend first.`)
  if (!(await confirm(`Upload ${dist} to s3://${bucket} and refresh the CDN?`))) return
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
    const cache = file === 'index.html' ? 'no-cache' : 'public, max-age=3600'
    run('aws', ['s3', 'cp', join(dist, file), `s3://${bucket}/${file}`, '--cache-control', cache, '--region', region])
  }
  aws([
    'cloudfront',
    'create-invalidation',
    '--distribution-id',
    outputs.DistributionId!,
    '--paths',
    '/index.html',
    '/',
  ])
  console.log(`\nFrontend live at ${outputs.SiteUrl}`)
}

/* ---------------------------------------------------------------- backend */

async function deployBackend() {
  console.log('Read-only checks\n')
  const identity = awsJson(['sts', 'get-caller-identity'])
  console.log(`  AWS account   ${identity.Account} (${identity.Arn})`)
  console.log(`  Region        ${region}`)
  const limit = awsJson(['lambda', 'get-account-settings']).AccountLimit?.ConcurrentExecutions ?? 0
  const lambdaCaps = limit >= 100
  console.log(
    `  Lambda limit  ${limit}${lambdaCaps ? '' : ' (below 100: per-pool caps are skipped until AWS raises it)'}`,
  )
  const existing = [dataStack, appStack].filter(
    (s) => aws(['cloudformation', 'describe-stacks', '--stack-name', s], true).ok,
  )
  console.log(
    `  Stacks        ${existing.length ? `already there: ${existing.join(', ')}` : 'none yet (first deploy)'}`,
  )
  const toolkit = aws(['cloudformation', 'describe-stacks', '--stack-name', 'CDKToolkit'], true).ok
  console.log(`  CDK bootstrap ${toolkit ? 'done' : 'not yet (will run)'}`)

  const googleClientId = flag('google-client-id')
  const googleSecret = `underrated/${stage}/google-client-secret`
  if (googleClientId) {
    const secret = aws(['secretsmanager', 'describe-secret', '--secret-id', googleSecret], true)
    console.log(`  Google secret ${secret.ok ? 'found' : 'MISSING'} (${googleSecret})`)
    if (!secret.ok) {
      console.log(
        `\nCreate it first (the client secret from Google Cloud Console):\n  aws secretsmanager create-secret --region ${region} --name ${googleSecret} --secret-string "<client secret>"`,
      )
      process.exit(1)
    }
  } else {
    console.log('  Google        no --google-client-id: the site deploys, but sign-in stays off until you add it')
  }
  if (has('check')) return

  console.log(
    `\nThis creates or updates billable resources. The database costs about $0.48 a day from the moment it exists.`,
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

  if (!toolkit) run('npx', ['cdk', 'bootstrap', `aws://${identity.Account}/${region}`])
  run('node', ['scripts/build-lambdas.mjs'])

  const context = [
    ['stage', stage],
    ['googleClientId', googleClientId],
    ['alertEmail', flag('alert-email')],
    ['domain', flag('domain')],
    ['certificateArn', flag('certificate-arn')],
    ['authDomainPrefix', flag('auth-prefix')],
    ['lambdaCaps', String(lambdaCaps)],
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
      ...context,
    ])

  console.log(`\n1/3 Network and database (${dataStack}). The first time takes about 15 minutes.`)
  cdk(dataStack)

  console.log('\n2/3 Database migrations')
  const migrateFn = stackOutputs(dataStack).MigrateFunctionName!
  const invoke = (payload: object) => {
    const out = join('.deploy', 'migrate-result.json')
    const result = aws(
      [
        'lambda',
        'invoke',
        '--function-name',
        migrateFn,
        '--cli-binary-format',
        'raw-in-base64-out',
        '--payload',
        JSON.stringify(payload),
        out,
      ],
      true,
    )
    const body = existsSync(out) ? readFileSync(out, 'utf8') : ''
    return { ok: result.ok && !body.includes('errorMessage'), body }
  }
  const status = invoke({ action: 'status' })
  if (!status.ok && /migrator|password authentication|does not exist|PAM authentication/i.test(status.body)) {
    const outputs = stackOutputs(dataStack)
    console.log(`\nThe one-time database role setup hasn't been done yet. In AWS CloudShell (VPC mode, subnet one of
${outputs.PrivateSubnetIds}, security group ${outputs.ShellSecurityGroupId}):

  1. Get the master password:  aws secretsmanager get-secret-value --secret-id ${outputs.DatabaseSecretArn} --query SecretString
  2. psql "host=${outputs.DatabaseEndpoint} dbname=underrated user=postgres sslmode=require" -f bootstrap.sql
     (bootstrap.sql is migrations/bootstrap.sql from this repo)

Then run this deploy again. See docs/RUNBOOK.md, "First deploy".`)
    process.exit(1)
  }
  const migrated = invoke({ action: 'migrate' })
  if (!migrated.ok) throw new Error(`Migrations failed: ${migrated.body}`)
  console.log(`  ${migrated.body}`)

  console.log(`\n3/3 Storage, sign-in, API, CDN, publisher, alarms (${appStack})`)
  cdk(appStack)

  const outputs = stackOutputs(appStack)
  console.log(`
Deployed. ${outputs.SiteUrl}

Still to do by hand (docs/RUNBOOK.md):
  - Google Cloud Console: add ${outputs.GoogleRedirectUri} as an authorized redirect URI.
  - CloudFront console: switch distribution ${outputs.DistributionId} to the Free flat-rate plan.
  - Confirm the alarm subscription email AWS just sent.
  - Frontend: put these in the frontend's .env.production.local, run "npm run build" there, then here:
    npm run deploy -- frontend --dist ../frontend/dist
      VITE_API_MODE=live
      VITE_AUTH_MODE=cognito
      VITE_COGNITO_AUTHORITY=https://cognito-idp.${region}.amazonaws.com/${outputs.UserPoolId}
      VITE_COGNITO_CLIENT_ID=${outputs.UserPoolClientId}
      VITE_COGNITO_DOMAIN=${outputs.AuthDomain}
      VITE_UPLOADS_ORIGIN=https://${outputs.UploadsBucketName}.s3.amazonaws.com https://${outputs.UploadsBucketName}.s3.${region}.amazonaws.com
  - Sign in once, then make yourself admin:
      aws cognito-idp admin-add-user-to-group --region ${region} --user-pool-id ${outputs.UserPoolId} --group-name admin --username <your user name>
  - Smoke test: npm run smoke -- --base ${outputs.SiteUrl} --api-url https://${outputs.ApiId}.execute-api.${region}.amazonaws.com`)
}

if (args[0] === 'frontend') await deployFrontend()
else await deployBackend()
