/**
 * Checks on the AWS templates, without deploying anything: no NAT gateway, a private and protected
 * database, private buckets, least-privilege Lambdas, the API's auth and throttles, the CDN routing.
 */
import { App } from 'aws-cdk-lib'
import { Match, Template } from 'aws-cdk-lib/assertions'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import { beforeAll, describe, expect, it } from 'vitest'
import { AppStack } from '../app-stack'
import { DataStack } from '../data-stack'
import { ROUTER_RESPONSE_SOURCE, ROUTER_SOURCE } from '../router'
import { readSettings } from '../settings'

const code = () => lambda.Code.fromInline('export const handler = async () => ({})')

function synth(context: Record<string, string> = {}) {
  const app = new App({
    context: {
      stage: 'test',
      googleClientId: 'google-client-id',
      alertEmail: 'alerts@example.com',
      waf: 'true',
      ...context,
    },
  })
  const settings = readSettings(app)
  const env = { account: '123456789012', region: 'us-east-1' }
  const data = new DataStack(app, 'Data', { env, settings, code })
  const site = new AppStack(app, 'App', { env, settings, data, code })
  // Template.fromStack also fails on circular dependencies, which CloudFormation would only report mid-deploy.
  return { data: Template.fromStack(data), app: Template.fromStack(site) }
}

type Resources = Record<string, { Type: string; Properties?: Record<string, unknown>; DependsOn?: string[] }>

/** Every IAM action granted (inline policies) to the role of the function whose logical ID starts with `prefix`. */
function actionsOf(template: Template, prefix: string): string[] {
  const resources = template.toJSON().Resources as Resources
  const fnId = Object.keys(resources).find(
    (id) => id.startsWith(prefix) && resources[id]!.Type === 'AWS::Lambda::Function',
  )
  expect(fnId, `function ${prefix}`).toBeDefined()
  const roleRef = (resources[fnId!]!.Properties!.Role as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'][0]
  const actions: string[] = []
  for (const resource of Object.values(resources)) {
    if (resource.Type !== 'AWS::IAM::Policy') continue
    const roles = (resource.Properties!.Roles as Array<{ Ref: string }>).map((r) => r.Ref)
    if (!roles.includes(roleRef)) continue
    const statements = (resource.Properties!.PolicyDocument as { Statement: Array<{ Action: string | string[] }> })
      .Statement
    for (const s of statements) actions.push(...(Array.isArray(s.Action) ? s.Action : [s.Action]))
  }
  return [...new Set(actions)].sort()
}

describe('AWS setup', () => {
  let t: ReturnType<typeof synth>
  beforeAll(() => {
    t = synth()
  }, 60_000)

  it('has no NAT gateway and no internet gateway; S3 is reached through a free gateway endpoint', () => {
    t.data.resourceCountIs('AWS::EC2::NatGateway', 0)
    t.data.resourceCountIs('AWS::EC2::InternetGateway', 0)
    t.data.hasResourceProperties('AWS::EC2::VPCEndpoint', { VpcEndpointType: 'Gateway' })
  })

  it('keeps the database private, encrypted, backed up and protected from deletion', () => {
    t.data.hasResource('AWS::RDS::DBInstance', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({
        Engine: 'postgres',
        DBInstanceClass: 'db.t4g.micro',
        PubliclyAccessible: false,
        StorageEncrypted: true,
        DeletionProtection: true,
        EnableIAMDatabaseAuthentication: true,
        BackupRetentionPeriod: 7,
        MaxAllocatedStorage: 50,
        MultiAZ: false,
      }),
    })
    t.data.hasResourceProperties('AWS::RDS::DBParameterGroup', {
      Parameters: Match.objectLike({ 'rds.force_ssl': '1' }),
    })
  })

  it('stays within the AWS Free plan when the account is on it', () => {
    const free = synth({ freePlan: 'true' })
    free.data.hasResourceProperties('AWS::RDS::DBInstance', {
      BackupRetentionPeriod: 1,
      AllocatedStorage: '20',
      MaxAllocatedStorage: Match.absent(),
      DBInstanceClass: 'db.t4g.micro',
      MultiAZ: false,
    })
  })

  it('lets only the Lambdas and CloudShell reach the database', () => {
    const resources = t.data.toJSON().Resources as Resources
    const dbGroup = Object.entries(resources).find(
      ([, r]) =>
        r.Type === 'AWS::EC2::SecurityGroup' && String(r.Properties?.GroupDescription).startsWith('PostgreSQL'),
    )!
    const ingress = Object.values(resources).filter(
      (r) => r.Type === 'AWS::EC2::SecurityGroupIngress' && JSON.stringify(r.Properties?.GroupId).includes(dbGroup[0]),
    )
    expect(ingress).toHaveLength(2)
    for (const rule of ingress) {
      expect(rule.Properties).toMatchObject({ FromPort: 5432, ToPort: 5432, IpProtocol: 'tcp' })
      expect(rule.Properties?.SourceSecurityGroupId).toBeDefined()
      expect(rule.Properties?.CidrIp).toBeUndefined()
    }
  })

  it('keeps both buckets private', () => {
    t.app.resourceCountIs('AWS::S3::Bucket', 2)
    t.app.allResourcesProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    })
  })

  it('gives each Lambda only the permissions it uses', () => {
    const engage = actionsOf(t.app, 'Engage')
    expect(engage).toEqual(['rds-db:connect'])

    const api = actionsOf(t.app, 'ApiFunction')
    expect(api).toContain('rds-db:connect')
    expect(api.filter((a) => !a.startsWith('s3:') && a !== 'rds-db:connect')).toEqual([])

    const publisher = actionsOf(t.app, 'Publisher')
    expect(publisher).toContain('rds-db:connect')
    expect(publisher.filter((a) => !a.startsWith('s3:') && a !== 'rds-db:connect')).toEqual([])

    const ops = actionsOf(t.app, 'Ops')
    expect(ops).not.toContain('rds-db:connect')
    expect(ops).toEqual(expect.arrayContaining(['cloudfront:CreateInvalidation', 'apigateway:PATCH', 'sns:Publish']))

    expect(actionsOf(t.data, 'Migrate')).toEqual(['rds-db:connect'])
  })

  it('scopes S3 access by folder: the API never touches the site bucket', () => {
    const resources = t.app.toJSON().Resources as Resources
    const apiFn = Object.entries(resources).find(
      ([id, r]) => id.startsWith('ApiFunction') && r.Type === 'AWS::Lambda::Function',
    )!
    const role = (apiFn[1].Properties!.Role as { 'Fn::GetAtt': [string] })['Fn::GetAtt'][0]
    const policies = Object.values(resources).filter(
      (r) => r.Type === 'AWS::IAM::Policy' && JSON.stringify(r.Properties?.Roles).includes(role),
    )
    const text = JSON.stringify(policies)
    expect(text).toContain('/uploads/*')
    expect(text).not.toContain('SiteBucket')
  })

  it('caps database connections with reserved concurrency (under 20 in total)', () => {
    const resources = { ...(t.data.toJSON().Resources as Resources), ...(t.app.toJSON().Resources as Resources) }
    const reserved = Object.values(resources)
      .filter((r) => r.Type === 'AWS::Lambda::Function' && r.Properties?.VpcConfig)
      .map((r) => Number(r.Properties?.ReservedConcurrentExecutions ?? Number.NaN))
    expect(reserved.every((n) => n > 0)).toBe(true)
    expect(reserved.reduce((a, b) => a + b, 0)).toBeLessThan(20)
  })

  it('needs a Cognito token for everything except the anonymous routes', () => {
    t.app.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'ANY /api/{proxy+}',
      AuthorizationType: 'JWT',
    })
    const routes = Object.values(t.app.toJSON().Resources as Resources).filter(
      (r) => r.Type === 'AWS::ApiGatewayV2::Route',
    )
    const anonymous = ['POST /api/presence', 'PUT /api/prompts/{id}/like', 'POST /api/reports', 'GET /api/health']
    for (const key of anonymous) {
      const route = routes.find((r) => r.Properties?.RouteKey === key)
      expect(route, key).toBeDefined()
      expect(route!.Properties?.AuthorizationType ?? 'NONE', key).toBe('NONE')
    }
    t.app.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      DefaultRouteSettings: { ThrottlingRateLimit: 100, ThrottlingBurstLimit: 200 },
      RouteSettings: { 'ANY /api/{proxy+}': { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 } },
    })
    // The stage names that route in RouteSettings, so CloudFormation must create the route first.
    const resources = t.app.toJSON().Resources as Resources
    const routeId = Object.entries(resources).find(
      ([, r]) => r.Type === 'AWS::ApiGatewayV2::Route' && r.Properties?.RouteKey === 'ANY /api/{proxy+}',
    )![0]
    const stage = Object.values(resources).find((r) => r.Type === 'AWS::ApiGatewayV2::Stage')!
    expect(stage.DependsOn).toContain(routeId)
  })

  it('sends /api/* through CloudFront uncached, with the secret origin header, behind the firewall', () => {
    t.app.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        WebACLId: Match.anyValue(),
        CacheBehaviors: [
          Match.objectLike({
            PathPattern: '/api/*',
            CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad', // CachingDisabled
            OriginRequestPolicyId: 'b689b0a8-53d0-40ab-baf2-68738e2966ac', // AllViewerExceptHostHeader
          }),
        ],
        Origins: Match.arrayWith([
          Match.objectLike({
            OriginCustomHeaders: [Match.objectLike({ HeaderName: 'X-Origin-Verify' })],
          }),
        ]),
        // Custom error responses would turn a missing robots.txt (or any S3 404) into index.html.
        CustomErrorResponses: Match.absent(),
      }),
    })
    t.app.hasResourceProperties('AWS::WAFv2::WebACL', {
      Scope: 'CLOUDFRONT',
      Rules: Match.arrayWith([
        Match.objectLike({
          Statement: { RateBasedStatement: Match.objectLike({ Limit: 2000, AggregateKeyType: 'IP' }) },
        }),
      ]),
    })
  })

  describe('the addresses of the site', () => {
    const certificateArn = 'arn:aws:acm:us-east-1:123456789012:certificate/0a1b2c3d-4e5f-6789-abcd-ef0123456789'
    /** `https://<the CloudFront address><path>`, as the template spells it. */
    const cdn = (template: Template, path = '') => {
      const [id] = Object.keys(template.findResources('AWS::CloudFront::Distribution'))
      return { 'Fn::Join': ['', ['https://', { 'Fn::GetAtt': [id, 'DomainName'] }, ...(path ? [path] : [])]] }
    }
    /** Signing in, signing out and sending pictures work at these addresses, and only there. */
    const worksAt = (template: Template, origin: (path: string) => unknown[]) => {
      template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        CallbackURLs: origin('/auth/callback'),
        LogoutURLs: origin('/'),
      })
      const cors = { CorsRules: [Match.objectLike({ AllowedMethods: ['POST'], AllowedOrigins: origin('') })] }
      template.hasResourceProperties('AWS::S3::Bucket', { CorsConfiguration: cors })
    }
    /** The address in links: link previews, the sitemap, the review email. */
    const linksTo = (template: Template, siteUrl: unknown) => {
      const bases = Object.values(template.toJSON().Resources as Resources).flatMap((r) => {
        const variables = (r.Properties?.Environment as { Variables?: Record<string, unknown> } | undefined)?.Variables
        return variables && 'PUBLIC_BASE_URL' in variables ? [variables.PUBLIC_BASE_URL] : []
      })
      expect(bases).toEqual([siteUrl, siteUrl, siteUrl, siteUrl])
      template.hasOutput('SiteUrl', { Value: siteUrl })
    }

    it('are the CloudFront one alone without a domain', () => {
      t.app.hasResourceProperties('AWS::CloudFront::Distribution', {
        DistributionConfig: Match.objectLike({ Aliases: Match.absent(), ViewerCertificate: Match.absent() }),
      })
      worksAt(t.app, (path) => [cdn(t.app, path)])
      linksTo(t.app, cdn(t.app))
    })

    it('are the domain, its other names, and still the CloudFront one', () => {
      const { app } = synth({ domain: 'www.example.com', domainAliases: 'example.com,example.org', certificateArn })
      app.hasResourceProperties('AWS::CloudFront::Distribution', {
        DistributionConfig: Match.objectLike({
          Aliases: ['www.example.com', 'example.com', 'example.org'],
          ViewerCertificate: {
            AcmCertificateArn: certificateArn,
            MinimumProtocolVersion: 'TLSv1.2_2021',
            SslSupportMethod: 'sni-only', // free; the other way ("vip") is $600 a month
          },
        }),
      })
      const own = ['https://www.example.com', 'https://example.com', 'https://example.org']
      worksAt(app, (path) => [...own.map((origin) => origin + path), cdn(app, path)])
      linksTo(app, 'https://www.example.com')
    }, 60_000)

    it('change nothing about signing in with Google: it goes back to the same Cognito address', () => {
      const settings = { authDomainPrefix: 'underrated-test' }
      const before = synth(settings).app
      const after = synth({ ...settings, domain: 'www.example.com', domainAliases: 'example.com', certificateArn }).app
      for (const type of ['AWS::Cognito::UserPoolDomain', 'AWS::Cognito::UserPoolIdentityProvider']) {
        expect(Object.keys(before.findResources(type)), type).toHaveLength(1)
        expect(after.findResources(type), type).toEqual(before.findResources(type))
      }
      expect(after.findOutputs('GoogleRedirectUri')).toEqual(before.findOutputs('GoogleRedirectUri'))
      expect(after.findOutputs('AuthDomain')).toEqual(before.findOutputs('AuthDomain'))
    }, 60_000)

    it('need a certificate', () => {
      expect(() => synth({ domain: 'www.example.com' })).toThrow(/--certificate-arn/)
      expect(() => synth({ certificateArn })).toThrow(/--domain/)
      expect(() => synth({ domain: 'https://www.example.com', certificateArn })).toThrow(/Not a domain name/)
    })
  })

  it('runs the publisher every minute and wires the kill switch to the budget', () => {
    t.app.hasResourceProperties('AWS::Scheduler::Schedule', { ScheduleExpression: 'rate(1 minute)' })
    // A failed run isn't retried by Lambda, so the failure alarm counts real runs.
    t.app.hasResourceProperties('AWS::Lambda::EventInvokeConfig', { MaximumRetryAttempts: 0 })
    t.app.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({
        CostTypes: { IncludeCredit: false, IncludeRefund: false },
        // Only this project's costs count, whatever else runs in the account.
        CostFilters: { TagKeyValue: ['user:project$underrated-prompts'] },
      }),
    })
    t.app.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'lambda' })
    // Budgets refuses a topic it may not publish to, so the budget waits for the topic's policy.
    const resources = t.app.toJSON().Resources as Resources
    const policyId = Object.keys(resources).find(
      (id) => resources[id]!.Type === 'AWS::SNS::TopicPolicy' && id.startsWith('BudgetKillSwitch'),
    )!
    const budget = Object.values(resources).find((r) => r.Type === 'AWS::Budgets::Budget')!
    expect(budget.DependsOn).toContain(policyId)
  })

  it('gives the admin list to the signed-in API only, and refuses a list that is not email addresses', () => {
    const listed = synth({ adminEmails: 'Owner@Gmail.com' })
    listed.app.hasResourceProperties('AWS::Lambda::Function', {
      Description: 'Signed-in actions: profile, uploads, prompts, admin',
      Environment: { Variables: Match.objectLike({ ADMIN_EMAILS: 'owner@gmail.com' }) },
    })
    const resources = listed.app.toJSON().Resources as Resources
    const withList = Object.keys(resources).filter(
      (id) =>
        resources[id]!.Type === 'AWS::Lambda::Function' &&
        JSON.stringify(resources[id]!.Properties?.Environment ?? {}).includes('ADMIN_EMAILS'),
    )
    expect(withList).toHaveLength(1)
    expect(withList[0]).toMatch(/^ApiFunction/)
    expect(() => synth({ adminEmails: 'owner@gmail.com,not-an-email' })).toThrow(/not-an-email/)
  }, 60_000)

  it('leaves the firewall off unless asked (testing before launch)', () => {
    const app = new App({ context: { stage: 'test' } })
    expect(readSettings(app).waf).toBe(false)
  })

  it('names the schedule and alarms, so pausing can find them', () => {
    t.app.hasResourceProperties('AWS::Scheduler::Schedule', { Name: 'underrated-test-publish' })
    t.app.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'underrated-test-publisher-stopped' })
    t.app.hasOutput('AlarmNames', { Value: Match.stringLikeRegexp('underrated-test-api-errors') })
  })

  it('builds without Google sign-in configured yet, and without per-pool caps on a new account', () => {
    const bare = synth({ googleClientId: '', lambdaCaps: 'false', waf: 'false' })
    bare.app.resourceCountIs('AWS::Cognito::UserPoolIdentityProvider', 0)
    bare.app.resourceCountIs('AWS::WAFv2::WebACL', 0)
    const fns = Object.values(bare.app.toJSON().Resources as Resources).filter(
      (r) => r.Type === 'AWS::Lambda::Function' && r.Properties?.VpcConfig,
    )
    expect(fns.every((r) => r.Properties?.ReservedConcurrentExecutions === undefined)).toBe(true)
  }, 60_000)
})

describe('CloudFront routing function', () => {
  type Req = { uri: string; querystring: Record<string, { value: string }>; headers: Record<string, { value: string }> }
  const handler = new Function(`${ROUTER_SOURCE}; return handler`)() as (event: unknown) => Req
  const route = (uri: string, agent = 'Mozilla/5.0 Chrome/142', querystring: Record<string, { value: string }> = {}) =>
    handler({ request: { uri, querystring, headers: { 'user-agent': { value: agent } } } })

  it('serves files as they are', () => {
    for (const uri of [
      '/data/feed/trending/all/1.json',
      '/img/AbCdEfGh12/XyZ0123456.webp',
      '/assets/index-3f9a.js',
      '/og/k7Qp2xRm4T.html',
      '/page/k7Qp2xRm4T.html',
      '/sitemap.xml',
      '/robots.txt',
      // HTML / XML verification files dropped into public/ must not become index.html.
      '/google1234567890abcdefghijkl.html',
      '/BingSiteAuth.xml',
    ]) {
      expect(route(uri).uri, uri).toBe(uri)
    }
  })

  it('sends app pages to index.html', () => {
    for (const uri of [
      '/',
      '/trending',
      '/u/lena.makes',
      '/u/ana.draws.json',
      '/share',
      '/share/k7Qp2xRm4T',
      '/skills',
      '/skills/',
    ]) {
      expect(route(uri).uri, uri).toBe('/index.html')
    }
  })

  it("gives everyone a prompt's or a skill's own page: people, search engines and link-preview bots", () => {
    for (const agent of [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0 Safari/537.36',
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Twitterbot/1.0',
      'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
      'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
      'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
      'WhatsApp/2.23.20.0',
      'LinkedInBot/1.0',
      'TelegramBot (like TwitterBot)',
    ]) {
      const prompt = route('/p/cinematic-travel-portrait-k7Qp2xRm4T', agent)
      expect(prompt.uri, agent).toBe('/page/k7Qp2xRm4T.html')
      expect(prompt.querystring.item.value, agent).toBe('/p/cinematic-travel-portrait-k7Qp2xRm4T')
      expect(route('/skills/socratic-tutor-Zz00000001', agent).uri, agent).toBe('/page/Zz00000001.html')
      expect(route('/p/k7Qp2xRm4T/', agent).uri, agent).toBe('/page/k7Qp2xRm4T.html')
    }
    // Only a prompt's or a skill's page has one of its own.
    for (const uri of ['/trending', '/skills', '/skills/', '/skills/socratic-tutor', '/u/k7Qp2xRm4T']) {
      expect(route(uri, 'Twitterbot/1.0').uri, uri).toBe('/index.html')
    }
  })

  it('gives the app itself with ?app=1', () => {
    expect(route('/p/cinematic-travel-portrait-k7Qp2xRm4T', undefined, { app: { value: '1' } }).uri).toBe('/index.html')
    expect(route('/skills/socratic-tutor-Zz00000001', undefined, { app: { value: '1' } }).uri).toBe('/index.html')
  })
})

describe('CloudFront response function', () => {
  type Response = { statusCode: number; headers?: Record<string, { value: string }> }
  const request = new Function(`${ROUTER_SOURCE}; return handler`)() as (event: unknown) => {
    uri: string
    querystring: Record<string, { value: string }>
    headers: Record<string, { value: string }>
  }
  const respond = new Function(`${ROUTER_RESPONSE_SOURCE}; return handler`)() as (event: unknown) => Response
  const visit = (uri: string, statusCode: number, agent = 'Mozilla/5.0 Chrome/142') => {
    const routed = request({ request: { uri, querystring: {}, headers: { 'user-agent': { value: agent } } } })
    return respond({ request: routed, response: { statusCode, headers: {} } })
  }

  it('sends people to the app when an item has no page, and on to the same address', () => {
    const missing = visit('/p/cinematic-travel-portrait-k7Qp2xRm4T', 404)
    expect(missing.statusCode).toBe(302)
    expect(missing.headers?.location?.value).toBe('/p/cinematic-travel-portrait-k7Qp2xRm4T?app=1')
    expect(visit('/skills/socratic-tutor-Zz00000001', 403).headers?.location?.value).toBe(
      '/skills/socratic-tutor-Zz00000001?app=1',
    )
  })

  it('finds the original address in the query, even when the request URI is already the page file (as in CloudFront)', () => {
    // This is what viewer-response actually receives after the viewer-request rewrite: /page/<id>.html,
    // plus ?item= with the address the person asked for. A header set in viewer-request is not relied on.
    const chrome = { 'user-agent': { value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0 Safari/537.36' } }
    const live = respond({
      request: {
        uri: '/page/AAAAAAAAAA.html',
        querystring: { item: { value: '/p/x-AAAAAAAAAA' } },
        headers: chrome,
      },
      response: { statusCode: 404, headers: {}, body: { data: '<Error/>', encoding: 'text' } },
    })
    expect(live.statusCode).toBe(302)
    expect(live.headers?.location?.value).toBe('/p/x-AAAAAAAAAA?app=1')
    expect(live.headers?.['cache-control']?.value).toBe('no-store')
    const skill = respond({
      request: {
        uri: '/page/Zz00000001.html',
        querystring: { item: { value: '/skills/socratic-tutor-Zz00000001' } },
        headers: chrome,
      },
      response: { statusCode: '404', headers: {} },
    })
    expect(skill.statusCode).toBe(302)
    expect(skill.headers?.location?.value).toBe('/skills/socratic-tutor-Zz00000001?app=1')
  })

  it('leaves everything else alone', () => {
    expect(visit('/p/cinematic-travel-portrait-k7Qp2xRm4T', 200).statusCode).toBe(200)
    expect(visit('/data/p/k7Qp2xRm4T.json', 404).statusCode).toBe(404)
    expect(visit('/img/AbCdEfGh12/XyZ0123456.webp', 404).statusCode).toBe(404)
    // A missing page file with no original address (a direct request to /page/<id>.html) stays a 404.
    expect(
      respond({
        request: {
          uri: '/page/AAAAAAAAAA.html',
          querystring: {},
          headers: { 'user-agent': { value: 'Mozilla/5.0 Chrome/142' } },
        },
        response: { statusCode: 404, headers: {} },
      }).statusCode,
    ).toBe(404)
    // Search engines should see that a removed item is gone.
    expect(
      visit('/p/cinematic-travel-portrait-k7Qp2xRm4T', 404, 'Mozilla/5.0 (compatible; Googlebot/2.1)').statusCode,
    ).toBe(404)
    expect(visit('/skills/socratic-tutor-Zz00000001', 404, 'Twitterbot/1.0').statusCode).toBe(404)
    // ?app=1 already has the app: no loop.
    expect(
      respond({
        request: request({
          request: {
            uri: '/p/x-AAAAAAAAAA',
            querystring: { app: { value: '1' } },
            headers: { 'user-agent': { value: 'Mozilla/5.0 Chrome/142' } },
          },
        }),
        response: { statusCode: 404, headers: {} },
      }).statusCode,
    ).toBe(404)
  })
})
