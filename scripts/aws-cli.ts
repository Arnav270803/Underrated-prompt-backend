/**
 * Small helpers for the scripts that drive the AWS CLI (deploy, pause/resume). Everything runs in us-east-1.
 *
 * Safety: these scripts never use your default AWS login. They use one named profile (`underrated`, or the
 * UNDERRATED_AWS_PROFILE environment variable), strip any AWS keys set in the environment, and refuse to act
 * on an account you haven't confirmed (`npm run deploy -- confirm-account <id>`, saved in .deploy/aws-account).
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const region = 'us-east-1'
export const profile = process.env.UNDERRATED_AWS_PROFILE || 'underrated'
const ACCOUNT_FILE = '.deploy/aws-account'
const windows = process.platform === 'win32'

/** The environment for child processes: this project's profile only, never keys from the environment. */
function awsEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AWS_REGION: region,
    AWS_DEFAULT_REGION: region,
    AWS_PROFILE: profile,
  }
  for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_DEFAULT_PROFILE']) {
    delete env[key]
  }
  return env
}

export function run(
  command: string,
  commandArgs: string[],
  options: { quiet?: boolean; allowFail?: boolean; cwd?: string } = {},
) {
  const result = spawnSync(command, commandArgs, {
    encoding: 'utf8',
    cwd: options.cwd,
    // npm/npx are .cmd files on Windows and need the shell; aws.exe and node don't (and quoting is safer without).
    shell: windows && (command === 'npx' || command === 'npm'),
    stdio: options.quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: awsEnv(),
  })
  if (result.error) throw result.error
  if (result.status !== 0 && !options.allowFail) {
    throw new Error(`${command} ${commandArgs[0] ?? ''} ${commandArgs[1] ?? ''} failed:\n${result.stderr ?? ''}`)
  }
  return { ok: result.status === 0, out: (result.stdout ?? '').trim(), err: (result.stderr ?? '').trim() }
}

export const aws = (commandArgs: string[], allowFail = false) =>
  run('aws', [...commandArgs, '--profile', profile, '--region', region, '--output', 'json'], {
    quiet: true,
    allowFail,
  })

// biome-ignore lint/suspicious/noExplicitAny: AWS CLI JSON output
export const awsJson = (commandArgs: string[]): any => JSON.parse(aws(commandArgs).out || '{}')

export function confirmedAccount(): string | null {
  return existsSync(ACCOUNT_FILE) ? readFileSync(ACCOUNT_FILE, 'utf8').trim() : null
}

/**
 * Who the `underrated` profile signs in as. Stops unless it's the confirmed account (or, for read-only checks,
 * no account has been confirmed yet).
 */
export function verifyAccount(options: { readOnly?: boolean } = {}): { Account: string; Arn: string } {
  const result = aws(['sts', 'get-caller-identity'], true)
  if (!result.ok) {
    console.log(
      `\nThe AWS CLI profile "${profile}" isn't set up yet (or its keys don't work).\n` +
        `Create it for your personal account with:  aws configure --profile ${profile}\n` +
        '(This project never uses your default AWS login.)',
    )
    process.exit(1)
  }
  const identity = JSON.parse(result.out) as { Account: string; Arn: string }
  const confirmed = confirmedAccount()
  if (confirmed && confirmed !== identity.Account) {
    console.log(
      `\nStopping: profile "${profile}" signs in to account ${identity.Account}, but this project is confirmed for ${confirmed}.`,
    )
    process.exit(1)
  }
  if (!confirmed && !options.readOnly) {
    console.log(
      `\nStopping: no AWS account is confirmed for this project yet. Profile "${profile}" signs in to ${identity.Account}.\n` +
        `If that is your personal account (not your office one), run:  npm run deploy -- confirm-account ${identity.Account}`,
    )
    process.exit(1)
  }
  return identity
}

export function confirmAccount(accountId: string) {
  const identity = verifyAccount({ readOnly: true })
  if (identity.Account !== accountId) {
    console.log(`\nStopping: profile "${profile}" signs in to ${identity.Account}, not ${accountId}.`)
    process.exit(1)
  }
  mkdirSync('.deploy', { recursive: true })
  writeFileSync(ACCOUNT_FILE, `${accountId}\n`)
  console.log(`Confirmed: this project deploys only to AWS account ${accountId} (profile "${profile}").`)
}

export function stackOutputs(name: string): Record<string, string> {
  const result = aws(['cloudformation', 'describe-stacks', '--stack-name', name], true)
  if (!result.ok) return {}
  const outputs = JSON.parse(result.out).Stacks?.[0]?.Outputs ?? []
  return Object.fromEntries(
    outputs.map((o: { OutputKey: string; OutputValue: string }) => [o.OutputKey, o.OutputValue]),
  )
}

/** The api Lambda, among what the app stack made. */
export function apiFunctionOf(stack: string): string | undefined {
  const resources: Array<{ LogicalResourceId: string; PhysicalResourceId: string; ResourceType: string }> =
    awsJson(['cloudformation', 'list-stack-resources', '--stack-name', stack]).StackResourceSummaries ?? []
  return resources.find(
    ({ ResourceType, LogicalResourceId }) =>
      ResourceType === 'AWS::Lambda::Function' && /^ApiFunction[0-9A-F]{8}$/.test(LogicalResourceId),
  )?.PhysicalResourceId
}

/** Invokes a Lambda with a payload passed through a file (nothing on the command line), returns its reply. */
export function invokeLambda(functionName: string, payload: object): { ok: boolean; body: string } {
  mkdirSync('.deploy', { recursive: true })
  const input = join('.deploy', `payload-${randomBytes(4).toString('hex')}.json`)
  const output = join('.deploy', 'invoke-result.json')
  writeFileSync(input, JSON.stringify(payload))
  try {
    rmSync(output, { force: true })
    const result = aws(
      ['lambda', 'invoke', '--function-name', functionName, '--payload', `fileb://${input}`, output],
      true,
    )
    const body = existsSync(output) ? readFileSync(output, 'utf8') : result.err
    // A Lambda error still returns HTTP 200; the reply then carries errorMessage.
    return { ok: result.ok && !body.includes('"errorMessage"'), body }
  } finally {
    rmSync(input, { force: true })
  }
}

export const stackNames = (stage: string) => ({ data: `Underrated-${stage}-data`, app: `Underrated-${stage}-app` })
