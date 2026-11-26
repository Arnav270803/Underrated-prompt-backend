/**
 * Pause the AWS deployment while you aren't testing, to save money (the database is the only thing that costs
 * money just by existing, about $0.47 a day while it runs).
 *
 *   npm run aws:status   is the database running, is the publisher on
 *   npm run aws:pause    stops the database and the publisher and silences the alarms that would complain.
 *                        The site's pages stay up; likes, sign-in actions and sharing fail until you resume.
 *   npm run aws:resume   starts them again (the database takes 5–10 minutes)
 *
 * AWS starts a stopped database again by itself after 7 days (to apply maintenance). Run pause again then;
 * `aws:status` tells you.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { aws, awsJson, stackNames, stackOutputs, verifyAccount } from './aws-cli'

const command = process.argv[2]
const stageIndex = process.argv.indexOf('--stage')
const stage = stageIndex >= 0 ? process.argv[stageIndex + 1]! : 'prod'
const names = stackNames(stage)
verifyAccount()
const data = stackOutputs(names.data)
const app = stackOutputs(names.app)
const dbId = data.DatabaseInstanceId
const scheduleName = app.ScheduleName
const alarms = (app.AlarmNames ?? '').split(',').filter(Boolean)
if (!dbId || !scheduleName) {
  console.log(`Couldn't find the deployment (${names.data}, ${names.app}). Deploy it first.`)
  process.exit(1)
}

function databaseState(): string {
  return awsJson(['rds', 'describe-db-instances', '--db-instance-identifier', dbId!]).DBInstances?.[0]?.DBInstanceStatus
}

function scheduleState(): string {
  return awsJson(['scheduler', 'get-schedule', '--name', scheduleName!]).State
}

/** EventBridge Scheduler only updates a schedule as a whole, so this re-sends it with the new state. */
function setSchedule(state: 'ENABLED' | 'DISABLED') {
  const current = awsJson(['scheduler', 'get-schedule', '--name', scheduleName!])
  const keep = [
    'Name',
    'GroupName',
    'ScheduleExpression',
    'ScheduleExpressionTimezone',
    'StartDate',
    'EndDate',
    'Description',
    'KmsKeyArn',
    'Target',
    'FlexibleTimeWindow',
    'ActionAfterCompletion',
  ]
  const input = Object.fromEntries(keep.filter((k) => current[k] !== undefined).map((k) => [k, current[k]]))
  mkdirSync('.deploy', { recursive: true })
  const file = join('.deploy', 'schedule.json')
  writeFileSync(file, JSON.stringify({ ...input, State: state }))
  try {
    aws(['scheduler', 'update-schedule', '--cli-input-json', `file://${file}`])
  } finally {
    rmSync(file, { force: true })
  }
}

function setAlarms(enabled: boolean) {
  if (alarms.length)
    aws(['cloudwatch', enabled ? 'enable-alarm-actions' : 'disable-alarm-actions', '--alarm-names', ...alarms])
}

if (command === 'status') {
  console.log(`Database:  ${databaseState()}`)
  console.log(`Publisher: ${scheduleState() === 'ENABLED' ? 'running every minute' : 'paused'}`)
} else if (command === 'pause') {
  setAlarms(false)
  setSchedule('DISABLED')
  const state = databaseState()
  if (state === 'available') aws(['rds', 'stop-db-instance', '--db-instance-identifier', dbId])
  console.log(
    `Paused. Database: ${state === 'available' ? 'stopping' : state}. The publisher is off and its alarms are silenced.`,
  )
  console.log('AWS restarts a stopped database by itself after 7 days: check with npm run aws:status.')
} else if (command === 'resume') {
  const state = databaseState()
  if (state === 'stopped') aws(['rds', 'start-db-instance', '--db-instance-identifier', dbId])
  console.log('Waiting for the database to start (5–10 minutes)...')
  aws(['rds', 'wait', 'db-instance-available', '--db-instance-identifier', dbId])
  setSchedule('ENABLED')
  setAlarms(true)
  console.log('Resumed: the database is running, the publisher is on, alarms are back on.')
} else {
  console.log('Usage: npm run aws:status | aws:pause | aws:resume')
  process.exit(1)
}
