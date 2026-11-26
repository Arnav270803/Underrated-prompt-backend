/**
 * The CDK app: two stacks per stage.
 *   Underrated-<stage>-data  network, database, migrate Lambda (termination-protected)
 *   Underrated-<stage>-app   everything else
 * Deploy with `npm run deploy` (scripts/deploy.ts), which runs the checks and steps in docs/RUNBOOK.md.
 */
import { App, Tags } from 'aws-cdk-lib'
import { AppStack } from './app-stack'
import { DataStack } from './data-stack'
import { bundledCode } from './lambda'
import { PROJECT_TAG, readSettings } from './settings'

const app = new App()
const settings = readSettings(app)
// us-east-1: CloudFront's certificates and firewall must live there, so everything does.
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-east-1' }

const data = new DataStack(app, `Underrated-${settings.stage}-data`, {
  env,
  settings,
  code: bundledCode,
  terminationProtection: true,
  description: 'Underrated Prompts: network and database',
})
new AppStack(app, `Underrated-${settings.stage}-app`, {
  env,
  settings,
  data,
  code: bundledCode,
  description: 'Underrated Prompts: storage, sign-in, API, CDN, publisher, alarms',
})

Tags.of(app).add(PROJECT_TAG.key, PROJECT_TAG.value)
Tags.of(app).add('stage', settings.stage)
