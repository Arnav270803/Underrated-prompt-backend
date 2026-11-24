/** Small helpers for the scripts that drive the AWS CLI (deploy, pause/resume). Everything runs in us-east-1. */
import { spawnSync } from 'node:child_process'

export const region = 'us-east-1'
const windows = process.platform === 'win32'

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
    env: { ...process.env, AWS_REGION: region, AWS_DEFAULT_REGION: region },
  })
  if (result.error) throw result.error
  if (result.status !== 0 && !options.allowFail) {
    throw new Error(`${command} ${commandArgs[0] ?? ''} ${commandArgs[1] ?? ''} failed:\n${result.stderr ?? ''}`)
  }
  return { ok: result.status === 0, out: (result.stdout ?? '').trim(), err: (result.stderr ?? '').trim() }
}

export const aws = (commandArgs: string[], allowFail = false) =>
  run('aws', [...commandArgs, '--region', region, '--output', 'json'], { quiet: true, allowFail })

// biome-ignore lint/suspicious/noExplicitAny: AWS CLI JSON output
export const awsJson = (commandArgs: string[]): any => JSON.parse(aws(commandArgs).out || '{}')

export function stackOutputs(name: string): Record<string, string> {
  const result = aws(['cloudformation', 'describe-stacks', '--stack-name', name], true)
  if (!result.ok) return {}
  const outputs = JSON.parse(result.out).Stacks?.[0]?.Outputs ?? []
  return Object.fromEntries(
    outputs.map((o: { OutputKey: string; OutputValue: string }) => [o.OutputKey, o.OutputValue]),
  )
}

export const stackNames = (stage: string) => ({ data: `Underrated-${stage}-data`, app: `Underrated-${stage}-app` })
