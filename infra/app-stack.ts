/**
 * Everything except the network and database:
 *   storage    public bucket (site, data files, approved images) and private bucket (uploads, ops notes)
 *   sign-in    Cognito user pool (Lite), Google only, an `admin` group
 *   compute    engage (anonymous), api (signed-in), publisher (every minute), ops (outside the VPC)
 *   API        HTTP API: anonymous routes, everything else behind the JWT authorizer, throttled
 *   CDN        CloudFront: the bucket for pages and files, /api/* to the API, a routing function, WAF
 *   safety     alarms and a budget with a kill switch, all reported by email
 */
import { CfnOutput, Duration, RemovalPolicy, SecretValue, Stack, type StackProps } from 'aws-cdk-lib'
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2'
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers'
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations'
import * as budgets from 'aws-cdk-lib/aws-budgets'
import * as acm from 'aws-cdk-lib/aws-certificatemanager'
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront'
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins'
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch'
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions'
import * as cognito from 'aws-cdk-lib/aws-cognito'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as s3 from 'aws-cdk-lib/aws-s3'
import * as s3n from 'aws-cdk-lib/aws-s3-notifications'
import * as scheduler from 'aws-cdk-lib/aws-scheduler'
import * as targets from 'aws-cdk-lib/aws-scheduler-targets'
import * as sns from 'aws-cdk-lib/aws-sns'
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions'
import * as ssm from 'aws-cdk-lib/aws-ssm'
import * as wafv2 from 'aws-cdk-lib/aws-wafv2'
import type { Construct } from 'constructs'
import { type DataStack, DB_NAME } from './data-stack'
import { type CodeProvider, nodeFunction } from './lambda'
import { ROUTER_RESPONSE_SOURCE, ROUTER_SOURCE } from './router'
import { CAPS, PROJECT_TAG, parameterNames, type Settings, THROTTLES } from './settings'

export interface AppStackProps extends StackProps {
  settings: Settings
  data: DataStack
  code: CodeProvider
}

const ADMIN_GROUP = 'admin'
const API_ROUTE = 'ANY /api/{proxy+}'

export class AppStack extends Stack {
  constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props)
    const { settings, data, code } = props
    const params = parameterNames(settings.stage)
    const ipHashSecret = ssm.StringParameter.valueForStringParameter(this, params.ipHashSecret)
    const originSecret = ssm.StringParameter.valueForStringParameter(this, params.originSecret)

    /* ---------------------------------------------------------------- storage */

    const siteBucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
    })

    /* ---------------------------------------------------------------- API (routes are added below) */

    const httpApi = new apigwv2.HttpApi(this, 'Api', {
      apiName: `underrated-${settings.stage}`,
      description: 'Underrated Prompts API (reached through CloudFront)',
      createDefaultStage: false,
    })
    const stage = new apigwv2.HttpStage(this, 'ApiStage', {
      httpApi,
      stageName: '$default',
      autoDeploy: true,
      throttle: { rateLimit: THROTTLES.default.rate, burstLimit: THROTTLES.default.burst },
    })
    // Signed-in routes get their own, lower limit. (The L2 construct has no per-route settings, and this
    // property is raw JSON, so the keys must be written exactly as CloudFormation spells them.)
    ;(stage.node.defaultChild as apigwv2.CfnStage).addPropertyOverride('RouteSettings', {
      [API_ROUTE]: {
        ThrottlingRateLimit: THROTTLES.routes[API_ROUTE].rate,
        ThrottlingBurstLimit: THROTTLES.routes[API_ROUTE].burst,
      },
    })

    /* ---------------------------------------------------------------- CDN */

    let webAclArn: string | undefined
    if (settings.waf) {
      const visibility = (name: string) => ({
        cloudWatchMetricsEnabled: true,
        metricName: `underrated-${settings.stage}-${name}`,
        sampledRequestsEnabled: true,
      })
      const firewall = new wafv2.CfnWebACL(this, 'Firewall', {
        scope: 'CLOUDFRONT',
        defaultAction: { allow: {} },
        visibilityConfig: visibility('waf'),
        rules: [
          {
            // A real visitor makes 10–30 requests in 5 minutes; schools and offices share IPs, so be generous.
            name: 'rate-limit-per-ip',
            priority: 0,
            action: { block: {} },
            statement: { rateBasedStatement: { limit: 2000, aggregateKeyType: 'IP', evaluationWindowSec: 300 } },
            visibilityConfig: visibility('rate-limit'),
          },
          {
            name: 'aws-ip-reputation',
            priority: 1,
            overrideAction: { none: {} },
            statement: {
              managedRuleGroupStatement: { vendorName: 'AWS', name: 'AWSManagedRulesAmazonIpReputationList' },
            },
            visibilityConfig: visibility('ip-reputation'),
          },
        ],
      })
      webAclArn = firewall.attrArn
    }

    const router = new cloudfront.Function(this, 'Router', {
      comment: 'Item pages to page/<id>.html, other pages to index.html',
      code: cloudfront.FunctionCode.fromInline(ROUTER_SOURCE),
      runtime: cloudfront.FunctionRuntime.JS_2_0,
    })
    // People sent to an item page that isn't there (not approved yet, removed) get the app instead (infra/router.ts).
    const routerResponse = new cloudfront.Function(this, 'RouterResponse', {
      comment: 'Missing item pages: people to the app',
      code: cloudfront.FunctionCode.fromInline(ROUTER_RESPONSE_SOURCE),
      runtime: cloudfront.FunctionRuntime.JS_2_0,
    })

    const distribution = new cloudfront.Distribution(this, 'Cdn', {
      comment: `Underrated Prompts (${settings.stage})`,
      defaultRootObject: 'index.html',
      domainNames: settings.domain ? [settings.domain, ...settings.domainAliases] : undefined,
      certificate: settings.certificateArn
        ? acm.Certificate.fromCertificateArn(this, 'Certificate', settings.certificateArn)
        : undefined,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      // Only applies with your own certificate; the default *.cloudfront.net one has a fixed policy.
      minimumProtocolVersion: settings.certificateArn ? cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021 : undefined,
      webAclId: webAclArn,
      defaultBehavior: {
        // LIST lets CloudFront tell a missing file (404) from a forbidden one.
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket, {
          originAccessLevels: [cloudfront.AccessLevel.READ, cloudfront.AccessLevel.LIST],
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
        functionAssociations: [
          { function: router, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
          { function: routerResponse, eventType: cloudfront.FunctionEventType.VIEWER_RESPONSE },
        ],
        compress: true,
      },
      additionalBehaviors: {
        '/api/*': {
          origin: new origins.HttpOrigin(`${httpApi.apiId}.execute-api.${this.region}.amazonaws.com`, {
            protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
            // The API refuses requests without this, so nobody can go around the firewall.
            customHeaders: { 'X-Origin-Verify': originSecret },
          }),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
        },
      },
    })
    const cdnUrl = `https://${distribution.distributionDomainName}`
    const siteUrl = settings.domain ? `https://${settings.domain}` : cdnUrl
    // Every address the site is opened at: people must be able to sign in and to send pictures at all of them. The
    // CloudFront address keeps working next to a domain. (The API has no such list: pages call it at their own address.)
    const aliasUrls = settings.domainAliases.map((name) => `https://${name}`)
    const appOrigins = [...new Set([siteUrl, ...aliasUrls, cdnUrl, ...settings.extraOrigins])]

    // Browsers upload images straight to this bucket (signed form uploads), so it allows the site's origins.
    const uploadsBucket = new s3.Bucket(this, 'UploadsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
      cors: [
        {
          allowedMethods: [s3.HttpMethods.POST],
          allowedOrigins: appOrigins,
          allowedHeaders: ['*'],
          maxAge: 3000,
        },
      ],
      lifecycleRules: [
        { id: 'ops-notes', prefix: 'ops/', expiration: Duration.days(7) },
        { id: 'unfinished-uploads', abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
    })

    /* ---------------------------------------------------------------- sign-in */

    const userPool = new cognito.UserPool(this, 'Users', {
      userPoolName: `underrated-${settings.stage}`,
      featurePlan: cognito.FeaturePlan.LITE,
      // Google only: no passwords, no sign-up form, no emails to send.
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      standardAttributes: { email: { required: false, mutable: true }, fullname: { required: false, mutable: true } },
      accountRecovery: cognito.AccountRecovery.NONE,
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    })
    // Mirrors the admin list for the AWS console (kept in step by `npm run deploy -- admin`). The API decides by
    // the list itself (ADMIN_EMAILS below), so membership alone grants nothing.
    new cognito.CfnUserPoolGroup(this, 'AdminGroup', {
      userPoolId: userPool.userPoolId,
      groupName: ADMIN_GROUP,
      description: 'Can review, approve, reject and remove prompts, and ban creators',
    })
    const authDomain = userPool.addDomain('SignInDomain', {
      cognitoDomain: { domainPrefix: settings.authDomainPrefix },
      managedLoginVersion: cognito.ManagedLoginVersion.CLASSIC_HOSTED_UI,
    })

    let google: cognito.UserPoolIdentityProviderGoogle | undefined
    if (settings.googleClientId) {
      google = new cognito.UserPoolIdentityProviderGoogle(this, 'Google', {
        userPool,
        clientId: settings.googleClientId,
        clientSecretValue: SecretValue.secretsManager(settings.googleSecretName),
        scopes: ['openid', 'email', 'profile'],
        attributeMapping: {
          email: cognito.ProviderAttribute.GOOGLE_EMAIL,
          emailVerified: cognito.ProviderAttribute.GOOGLE_EMAIL_VERIFIED,
          fullname: cognito.ProviderAttribute.GOOGLE_NAME,
        },
      })
    }
    const webClient = userPool.addClient('WebClient', {
      userPoolClientName: 'web',
      generateSecret: false,
      authFlows: {},
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: appOrigins.map((o) => `${o}/auth/callback`),
        logoutUrls: appOrigins.map((o) => `${o}/`),
      },
      // Until the Google client exists, only the (empty, sign-up disabled) Cognito directory: nobody can sign in.
      supportedIdentityProviders: [
        google ? cognito.UserPoolClientIdentityProvider.GOOGLE : cognito.UserPoolClientIdentityProvider.COGNITO,
      ],
      idTokenValidity: Duration.hours(1),
      accessTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(30),
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
    })
    if (google) webClient.node.addDependency(google)

    /* ---------------------------------------------------------------- functions */

    const db = data.database
    const shared: Record<string, string> = {
      STAGE: settings.stage,
      DB_MODE: 'postgres',
      DB_HOST: db.instanceEndpoint.hostname,
      DB_PORT: '5432',
      DB_NAME,
      DB_USER: 'app',
      DB_IAM_AUTH: 'true',
      STORAGE_MODE: 's3',
      PUBLIC_BUCKET: siteBucket.bucketName,
      PRIVATE_BUCKET: uploadsBucket.bucketName,
      PUBLIC_BASE_URL: siteUrl,
      AUTH_MODE: 'apigw',
      ADMIN_GROUP,
      IP_HASH_SECRET: ipHashSecret,
      LOG_LEVEL: 'info',
    }
    const inVpc = { vpc: data.vpc, securityGroups: [data.lambdaSecurityGroup] }
    const cap = (n: number) => (settings.lambdaCaps ? n : undefined)

    const engageFn = nodeFunction(this, 'Engage', {
      name: 'engage',
      description: 'Anonymous actions: heartbeat, like, copy, report',
      code,
      ...inVpc,
      reserved: cap(CAPS.engage),
      environment: { ...shared, ORIGIN_VERIFY_SECRET: originSecret },
    })
    const apiFn = nodeFunction(this, 'ApiFunction', {
      name: 'api',
      description: 'Signed-in actions: profile, uploads, prompts, admin',
      code,
      ...inVpc,
      timeout: Duration.seconds(15),
      reserved: cap(CAPS.api),
      // The admin list: the only accounts the admin routes accept (src/http/auth.ts).
      environment: { ...shared, ORIGIN_VERIFY_SECRET: originSecret, ADMIN_EMAILS: settings.adminEmails.join(',') },
    })
    const publisherFn = nodeFunction(this, 'Publisher', {
      name: 'publisher',
      description: 'Turns the database into the files the site reads, every minute',
      code,
      ...inVpc,
      memorySize: 1024,
      timeout: Duration.minutes(3),
      reserved: cap(CAPS.publisher),
      environment: { ...shared, DB_STATEMENT_TIMEOUT_MS: '120000' },
    })
    // A failed run isn't retried: the next minute's run picks up its work. (Lambda would otherwise retry it
    // twice, and one bad minute would already count as the 3 failures the alarm waits for.)
    publisherFn.configureAsyncInvoke({ retryAttempts: 0, maxEventAge: Duration.minutes(2) })

    const alerts = new sns.Topic(this, 'Alerts', { displayName: 'Underrated Prompts alerts' })
    if (settings.alertEmail) alerts.addSubscription(new subscriptions.EmailSubscription(settings.alertEmail))

    const opsFn = nodeFunction(this, 'Ops', {
      name: 'ops',
      description: 'Outside the VPC: CDN invalidations, the review digest email, the budget kill switch',
      code,
      memorySize: 256,
      timeout: Duration.minutes(1),
      environment: {
        ...shared,
        ALERT_TOPIC_ARN: alerts.topicArn,
        API_ID: httpApi.apiId,
        API_STAGE: '$default',
        DISTRIBUTION_ID: distribution.distributionId,
        API_THROTTLES: JSON.stringify(THROTTLES),
      },
    })

    /* ---------------------------------------------------------------- permissions: only what each one uses */

    for (const fn of [engageFn, apiFn, publisherFn]) db.grantConnect(fn, 'app')
    // api: signed upload forms and private links for uploads; deletes the files of deleted prompts.
    uploadsBucket.grantPut(apiFn, 'uploads/*')
    uploadsBucket.grantRead(apiFn, 'uploads/*')
    uploadsBucket.grantDelete(apiFn, 'uploads/*')
    // publisher: copies approved images out, writes the site's files, notes for the ops Lambda, clean-up.
    uploadsBucket.grantRead(publisherFn, 'uploads/*')
    uploadsBucket.grantRead(publisherFn, 'seed/*')
    uploadsBucket.grantDelete(publisherFn, 'uploads/*')
    uploadsBucket.grantPut(publisherFn, 'ops/*')
    siteBucket.grantReadWrite(publisherFn, 'data/*')
    siteBucket.grantReadWrite(publisherFn, 'og/*')
    siteBucket.grantReadWrite(publisherFn, 'page/*')
    siteBucket.grantReadWrite(publisherFn, 'img/*')
    siteBucket.grantReadWrite(publisherFn, 'sitemap.xml')
    // ops: reads and clears its notes, invalidates the CDN, emails, and flips the API's throttles.
    uploadsBucket.grantRead(opsFn, 'ops/*')
    uploadsBucket.grantDelete(opsFn, 'ops/*')
    alerts.grantPublish(opsFn)
    opsFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cloudfront:CreateInvalidation'],
        resources: [`arn:aws:cloudfront::${this.account}:distribution/${distribution.distributionId}`],
      }),
    )
    opsFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['apigateway:PATCH'],
        resources: [`arn:aws:apigateway:${this.region}::/apis/${httpApi.apiId}/stages/$default`],
      }),
    )
    uploadsBucket.addEventNotification(s3.EventType.OBJECT_CREATED, new s3n.LambdaDestination(opsFn), {
      prefix: 'ops/',
    })

    /* ---------------------------------------------------------------- API routes */

    const engage = new HttpLambdaIntegration('EngageIntegration', engageFn)
    const anonymous: Array<[string, apigwv2.HttpMethod[]]> = [
      ['/api/presence', [apigwv2.HttpMethod.POST]],
      ['/api/prompts/{id}/like', [apigwv2.HttpMethod.PUT, apigwv2.HttpMethod.DELETE]],
      ['/api/prompts/{id}/copy', [apigwv2.HttpMethod.POST]],
      ['/api/reports', [apigwv2.HttpMethod.POST]],
      ['/api/health', [apigwv2.HttpMethod.GET]],
    ]
    for (const [path, methods] of anonymous) httpApi.addRoutes({ path, methods, integration: engage })
    // Everything else needs a valid Cognito ID token; bad or missing tokens never reach a Lambda.
    const signedInRoutes = httpApi.addRoutes({
      path: '/api/{proxy+}',
      methods: [apigwv2.HttpMethod.ANY],
      integration: new HttpLambdaIntegration('ApiIntegration', apiFn),
      authorizer: new HttpJwtAuthorizer(
        'Cognito',
        `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`,
        {
          jwtAudience: [webClient.userPoolClientId],
        },
      ),
    })
    // The stage's RouteSettings name this route; CloudFormation rejects the stage if the route isn't there yet.
    stage.node.addDependency(...signedInRoutes)

    /* ---------------------------------------------------------------- schedule */

    const schedule = new scheduler.Schedule(this, 'PublishEveryMinute', {
      scheduleName: `underrated-${settings.stage}-publish`,
      description: 'Runs the publisher',
      schedule: scheduler.ScheduleExpression.rate(Duration.minutes(1)),
      // No retries: the next minute's run picks up whatever a failed run left.
      target: new targets.LambdaInvoke(publisherFn, { retryAttempts: 0, maxEventAge: Duration.minutes(1) }),
    })

    /* ---------------------------------------------------------------- alarms */

    // Named, so `npm run aws:pause` can silence the ones a paused database would set off.
    const alarmNames: string[] = []
    const alarm = (id: string, description: string, props: cloudwatch.AlarmProps) => {
      const alarmName = `underrated-${settings.stage}-${id.replace(/[A-Z]/g, (c, i) => (i ? '-' : '') + c.toLowerCase())}`
      alarmNames.push(alarmName)
      new cloudwatch.Alarm(this, id, { ...props, alarmName, alarmDescription: description }).addAlarmAction(
        new cwActions.SnsAction(alerts),
      )
    }
    const fiveMinutes = Duration.minutes(5)
    alarm('PublisherFailing', 'The publisher failed 3 times in 5 minutes: the site stops updating.', {
      metric: publisherFn.metricErrors({ period: fiveMinutes, statistic: 'Sum' }),
      threshold: 3,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    })
    alarm('PublisherStopped', 'The publisher has not run for 10 minutes.', {
      metric: publisherFn.metricInvocations({ period: Duration.minutes(10), statistic: 'Sum' }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    })
    alarm('ApiErrors', 'The API returned 10 or more server errors in 5 minutes.', {
      metric: new cloudwatch.Metric({
        namespace: 'AWS/ApiGateway',
        metricName: '5xx',
        dimensionsMap: { ApiId: httpApi.apiId },
        period: fiveMinutes,
        statistic: 'Sum',
      }),
      threshold: 10,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    })
    alarm('DatabaseCpu', 'Database CPU above 80% for 15 minutes.', {
      metric: db.metricCPUUtilization({ period: fiveMinutes }),
      threshold: 80,
      evaluationPeriods: 3,
    })
    alarm('DatabaseStorage', 'Less than 2 GB of database storage left.', {
      metric: db.metricFreeStorageSpace({ period: fiveMinutes }),
      threshold: 2 * 1024 ** 3,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 1,
    })
    alarm('DatabaseConnections', 'More than 60 database connections.', {
      metric: db.metricDatabaseConnections({ period: fiveMinutes }),
      threshold: 60,
      evaluationPeriods: 2,
    })

    /* ---------------------------------------------------------------- budget and kill switch */

    const killSwitch = new sns.Topic(this, 'BudgetKillSwitch', { displayName: 'Underrated Prompts kill switch' })
    killSwitch.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('budgets.amazonaws.com')],
        actions: ['SNS:Publish'],
        resources: [killSwitch.topicArn],
      }),
    )
    killSwitch.addSubscription(new subscriptions.LambdaSubscription(opsFn))
    const emailSubscribers = settings.alertEmail ? [{ subscriptionType: 'EMAIL', address: settings.alertEmail }] : []
    const budget = new budgets.CfnBudget(this, 'MonthlyBudget', {
      budget: {
        budgetName: `underrated-${settings.stage}`,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: settings.budgetUsd, unit: 'USD' },
        // The real cost, before credits and refunds.
        costTypes: { includeCredit: false, includeRefund: false },
        // Only this project's costs: other projects in the account must not set off the kill switch.
        costFilters: { TagKeyValue: [`user:${PROJECT_TAG.key}$${PROJECT_TAG.value}`] },
      },
      notificationsWithSubscribers: [
        ...(emailSubscribers.length
          ? [
              {
                notification: {
                  notificationType: 'FORECASTED',
                  comparisonOperator: 'GREATER_THAN',
                  threshold: 100,
                  thresholdType: 'PERCENTAGE',
                },
                subscribers: emailSubscribers,
              },
            ]
          : []),
        {
          notification: {
            notificationType: 'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold: settings.killSwitchUsd,
            thresholdType: 'ABSOLUTE_VALUE',
          },
          subscribers: [{ subscriptionType: 'SNS', address: killSwitch.topicArn }, ...emailSubscribers],
        },
      ],
    })
    // AWS Budgets checks that it may publish to the topic, so the topic's access policy must exist first.
    budget.node.addDependency(killSwitch)

    /* ---------------------------------------------------------------- outputs */

    const out = (id: string, value: string, description?: string) => new CfnOutput(this, id, { value, description })
    out('SiteUrl', siteUrl)
    out('DistributionId', distribution.distributionId)
    out('DistributionDomain', distribution.distributionDomainName)
    out('ApiId', httpApi.apiId)
    out('SiteBucketName', siteBucket.bucketName)
    out('UploadsBucketName', uploadsBucket.bucketName)
    out('UserPoolId', userPool.userPoolId)
    out('UserPoolClientId', webClient.userPoolClientId)
    out('AuthDomain', `${authDomain.domainName}.auth.${this.region}.amazoncognito.com`)
    out(
      'GoogleRedirectUri',
      `https://${authDomain.domainName}.auth.${this.region}.amazoncognito.com/oauth2/idpresponse`,
      'Add this as an authorized redirect URI in the Google client',
    )
    out('PublisherFunctionName', publisherFn.functionName)
    out('OpsFunctionName', opsFn.functionName)
    out('ScheduleName', schedule.scheduleName)
    out('AlarmNames', alarmNames.join(','))
  }
}
