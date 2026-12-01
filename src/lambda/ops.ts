/**
 * The ops Lambda runs outside the VPC, so it can reach AWS APIs the VPC Lambdas can't (there's no NAT).
 * The publisher talks to it by dropping small files in the private bucket under `ops/`:
 *
 *   ops/invalidations/*.json   { paths }        → CloudFront invalidation (removed images and pages)
 *   ops/digest/<day>.json      { day, pending } → the "waiting for review" email
 *
 * It is also the budget kill switch: a budget alert (through SNS) sets the API's throttling to 0, so the
 * site turns read-only but stays up. Invoke it with { "action": "restore" } to undo, or "kill" to trigger.
 */
import { ApiGatewayV2Client, UpdateStageCommand } from '@aws-sdk/client-apigatewayv2'
import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront'
import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns'
import { loadConfig } from '../config'
import { createLogger } from '../log'

const config = loadConfig()
const log = createLogger(config.LOG_LEVEL, { fn: 'ops' })
const s3 = new S3Client({ region: config.AWS_REGION })
const cloudfront = new CloudFrontClient({ region: 'us-east-1' })
const sns = new SNSClient({ region: config.AWS_REGION })
const apigw = new ApiGatewayV2Client({ region: config.AWS_REGION })

interface Throttle {
  rate: number
  burst: number
}
interface Throttles {
  default: Throttle
  routes: Record<string, Throttle>
}

type S3Record = { eventSource: 'aws:s3'; s3: { bucket: { name: string }; object: { key: string } } }
type SnsRecord = { EventSource: 'aws:sns'; Sns: { Subject?: string; Message: string } }
type OpsEvent = { Records: Array<S3Record | SnsRecord> } | { action: 'kill' | 'restore' }

export async function handler(event: OpsEvent) {
  if ('action' in event) return setApiThrottling(event.action === 'kill' ? 'kill' : 'restore')
  for (const record of event.Records) {
    if ('s3' in record) {
      const key = decodeURIComponent(record.s3.object.key.replace(/\+/g, ' '))
      await handleMarker(record.s3.bucket.name, key)
    } else if ('Sns' in record) {
      log.warn('Budget alert received; turning the API off', { subject: record.Sns.Subject })
      await setApiThrottling('kill', record.Sns.Message)
    }
  }
  return { ok: true }
}

async function readJson<T>(bucket: string, key: string): Promise<T | null> {
  try {
    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
    return JSON.parse(await object.Body!.transformToString()) as T
  } catch (error) {
    log.warn('Could not read ops file', { key, error })
    return null
  }
}

async function handleMarker(bucket: string, key: string) {
  if (key.startsWith('ops/invalidations/')) {
    const marker = await readJson<{ paths: string[] }>(bucket, key)
    const paths = [...new Set(marker?.paths ?? [])].filter((p) => p.startsWith('/'))
    if (paths.length && config.DISTRIBUTION_ID) {
      await cloudfront.send(
        new CreateInvalidationCommand({
          DistributionId: config.DISTRIBUTION_ID,
          InvalidationBatch: { CallerReference: key, Paths: { Quantity: paths.length, Items: paths } },
        }),
      )
      log.info('CDN invalidation requested', { paths })
    }
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
    return
  }
  if (key.startsWith('ops/digest/')) {
    const digest = await readJson<{ day: string; pending: number }>(bucket, key)
    if (digest && digest.pending > 0) {
      const site = config.PUBLIC_BASE_URL.replace(/\/+$/, '')
      // (Prompts and skills together.)
      await notify(
        `${digest.pending} submission${digest.pending === 1 ? '' : 's'} waiting for review`,
        `${digest.pending} submission${digest.pending === 1 ? ' is' : 's are'} waiting for review.\n\nOpen ${site}/admin to review.`,
      )
    }
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
  }
}

async function notify(subject: string, message: string) {
  if (!config.ALERT_TOPIC_ARN) return log.warn('No alert topic configured', { subject })
  await sns.send(
    new PublishCommand({
      TopicArn: config.ALERT_TOPIC_ARN,
      Subject: `Underrated Prompts: ${subject}`,
      Message: message,
    }),
  )
}

/** The kill switch: every API route throttled to 0 (callers get 429), or back to the normal limits. */
async function setApiThrottling(mode: 'kill' | 'restore', reason = '') {
  if (!config.API_ID) throw new Error('API_ID is not configured')
  const normal = JSON.parse(config.API_THROTTLES ?? '{"default":{"rate":100,"burst":200},"routes":{}}') as Throttles
  const pick = (t: Throttle) =>
    mode === 'kill'
      ? { ThrottlingRateLimit: 0, ThrottlingBurstLimit: 0 }
      : { ThrottlingRateLimit: t.rate, ThrottlingBurstLimit: t.burst }
  await apigw.send(
    new UpdateStageCommand({
      ApiId: config.API_ID,
      StageName: config.API_STAGE,
      DefaultRouteSettings: pick(normal.default),
      RouteSettings: Object.fromEntries(Object.entries(normal.routes).map(([route, t]) => [route, pick(t)])),
    }),
  )
  const subject = mode === 'kill' ? 'API turned off by the budget kill switch' : 'API turned back on'
  const message =
    mode === 'kill'
      ? `The budget alert fired, so every API route is now throttled to 0. The site stays up and readable; ` +
        `likes, sign-in actions and submissions are paused.\n\nTo turn it back on, invoke the ops Lambda with ` +
        `{"action":"restore"} (docs/RUNBOOK.md, "Kill switch").\n\n${reason}`
      : 'The API throttles are back to their normal limits.'
  log.warn(subject)
  await notify(subject, message)
  return { ok: true, mode }
}
