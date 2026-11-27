/**
 * Deploy settings, from CDK context (`cdk.json`, or `-c key=value` on the command line).
 * Everything has a safe default except the Google client ID, which you create in Google Cloud Console.
 */
import type { App } from 'aws-cdk-lib'
import { parseAdminEmails } from '../src/core/admins'

export interface Settings {
  stage: string
  /** The site's own domain, e.g. "underratedprompts.com". Without one, the site uses the CloudFront address. */
  domain?: string
  /** An ACM certificate in us-east-1 for `domain`. */
  certificateArn?: string
  /** Where alarms, budget alerts and the daily "prompts waiting" note go. */
  alertEmail?: string
  /** Google sign-in client. Without it the stack deploys, but nobody can sign in yet. */
  googleClientId?: string
  /** Secrets Manager secret holding the Google client secret (a plain string). */
  googleSecretName: string
  /** The Cognito sign-in address: https://<prefix>.auth.us-east-1.amazoncognito.com (must be unique). */
  authDomainPrefix: string
  /**
   * The firewall on CloudFront (per-IP rate limit + AWS IP reputation list). Off by default while testing
   * before launch (it costs about $7/month on pay-as-you-go); turned on at launch together with CloudFront's
   * free flat-rate plan, which includes it. Once on that plan, it must stay on.
   */
  waf: boolean
  /** Reserved concurrency per Lambda pool. Turn off while the account's Lambda limit is still the new-account 10. */
  lambdaCaps: boolean
  /**
   * The AWS account is on the Free plan (new accounts since July 2025; the deploy script checks). RDS refuses
   * more than 1 day of automated backups there, and storage stays a fixed 20 GB. The Paid plan, needed for
   * launch anyway, brings back 7 days of backups and storage that grows by itself, on the next deploy.
   */
  freePlan: boolean
  /** Monthly budget for this project's costs (PROJECT_TAG): an email at this amount... */
  budgetUsd: number
  /** ...and the kill switch (API throttled to 0) at this one. */
  killSwitchUsd: number
  /** Extra sign-in return addresses, e.g. "http://localhost:5173" to try real sign-in from a local frontend. */
  extraOrigins: string[]
  /**
   * Who may use the admin routes (lowercased emails). The deploy script reads the list from SSM
   * (parameterNames().adminEmails, set by `npm run deploy -- admin --email`). Empty: nobody.
   */
  adminEmails: string[]
}

export function readSettings(app: App): Settings {
  const get = (key: string): string | undefined => {
    const value = app.node.tryGetContext(key)
    return value === undefined || value === null || value === '' ? undefined : String(value)
  }
  const stage = get('stage') ?? 'prod'
  if (!/^[a-z][a-z0-9-]{1,15}$/.test(stage)) throw new Error(`Invalid stage "${stage}"`)
  return {
    stage,
    domain: get('domain'),
    certificateArn: get('certificateArn'),
    alertEmail: get('alertEmail'),
    googleClientId: get('googleClientId'),
    googleSecretName: get('googleSecretName') ?? `underrated/${stage}/google-client-secret`,
    authDomainPrefix: get('authDomainPrefix') ?? `underrated-prompts-${stage}`,
    waf: get('waf') === 'true',
    lambdaCaps: get('lambdaCaps') !== 'false',
    freePlan: get('freePlan') === 'true',
    budgetUsd: Number(get('budgetUsd') ?? 20),
    killSwitchUsd: Number(get('killSwitchUsd') ?? 30),
    extraOrigins: (get('extraOrigins') ?? '').split(',').filter(Boolean),
    adminEmails: parseAdminEmails(get('adminEmails')),
  }
}

/**
 * Every resource carries this tag. The budget counts only costs with it, since the AWS account may hold other
 * projects too. AWS Billing uses a tag once it is activated as a cost allocation tag (the deploy script does).
 */
export const PROJECT_TAG = { key: 'project', value: 'underrated-prompts' } as const

/**
 * SSM parameters (free "standard" ones). The two secrets: created once by the deploy script with random values.
 * The admin list: written by `npm run deploy -- admin --email`, read by each backend deploy.
 */
export function parameterNames(stage: string) {
  return {
    ipHashSecret: `/underrated/${stage}/ip-hash-secret`,
    originSecret: `/underrated/${stage}/origin-verify-secret`,
    adminEmails: `/underrated/${stage}/admin-emails`,
  }
}

/** The API's normal throttles (requests a second, burst). The kill switch sets them to 0. */
export const THROTTLES = {
  default: { rate: 100, burst: 200 },
  routes: { 'ANY /api/{proxy+}': { rate: 20, burst: 40 } },
} as const

/** Reserved concurrency per pool: together under 20 database connections. */
export const CAPS = { engage: 10, api: 5, publisher: 1, migrate: 1 } as const
