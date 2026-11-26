/**
 * Network and database. Deployed first; the deploy script then sets up the database logins (first time only)
 * and applies the migrations through the migrate Lambda, then deploys the app stack.
 *
 *   - VPC in 2 Availability Zones with private subnets only: no internet gateway, no NAT gateway (~$33/month
 *     saved). The Lambdas inside reach S3 through a free gateway endpoint and the database directly.
 *   - PostgreSQL 18 on db.t4g.micro, private, encrypted, 7 days of backups (1 on the AWS Free plan), deletion
 *     protection, kept if the stack is ever deleted. Logins use IAM tokens; the master password is only for
 *     emergencies.
 *   - The migrate Lambda, which applies migrations as the `migrator` role.
 */
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib'
import * as ec2 from 'aws-cdk-lib/aws-ec2'
import type * as lambda from 'aws-cdk-lib/aws-lambda'
import * as rds from 'aws-cdk-lib/aws-rds'
import * as ssm from 'aws-cdk-lib/aws-ssm'
import type { Construct } from 'constructs'
import { type CodeProvider, nodeFunction } from './lambda'
import { CAPS, parameterNames, type Settings } from './settings'

export interface DataStackProps extends StackProps {
  settings: Settings
  code: CodeProvider
}

export const DB_NAME = 'underrated'

export class DataStack extends Stack {
  readonly vpc: ec2.Vpc
  readonly lambdaSecurityGroup: ec2.SecurityGroup
  readonly database: rds.DatabaseInstance
  readonly migrateFunction: lambda.Function

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props)
    const { settings } = props

    this.vpc = new ec2.Vpc(this, 'Network', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'private', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
      gatewayEndpoints: { S3: { service: ec2.GatewayVpcEndpointAwsService.S3 } },
    })

    this.lambdaSecurityGroup = new ec2.SecurityGroup(this, 'LambdaSecurityGroup', {
      vpc: this.vpc,
      description: 'Lambdas that use the database',
      allowAllOutbound: true,
    })
    const shellSecurityGroup = new ec2.SecurityGroup(this, 'ShellSecurityGroup', {
      vpc: this.vpc,
      description: 'CloudShell in VPC mode, for running SQL by hand',
      allowAllOutbound: true,
    })
    const databaseSecurityGroup = new ec2.SecurityGroup(this, 'DatabaseSecurityGroup', {
      vpc: this.vpc,
      description: 'PostgreSQL: only the Lambdas and CloudShell',
      allowAllOutbound: false,
    })
    databaseSecurityGroup.addIngressRule(this.lambdaSecurityGroup, ec2.Port.tcp(5432), 'Lambdas')
    databaseSecurityGroup.addIngressRule(shellSecurityGroup, ec2.Port.tcp(5432), 'CloudShell')

    const engine = rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_18 })
    this.database = new rds.DatabaseInstance(this, 'Database', {
      engine,
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      vpc: this.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [databaseSecurityGroup],
      publiclyAccessible: false,
      multiAz: false,
      databaseName: DB_NAME,
      // Generated into Secrets Manager. For you, for emergencies; no Lambda reads it.
      credentials: rds.Credentials.fromGeneratedSecret('postgres'),
      iamAuthentication: true,
      storageType: rds.StorageType.GP3,
      allocatedStorage: 20,
      // On the AWS Free plan: fixed 20 GB and 1 day of backups, the most RDS allows there (settings.freePlan).
      maxAllocatedStorage: settings.freePlan ? undefined : 50,
      storageEncrypted: true,
      backupRetention: Duration.days(settings.freePlan ? 1 : 7),
      deleteAutomatedBackups: false,
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
      autoMinorVersionUpgrade: true,
      // 02:30–03:00 and 01:30–02:00 in India: the quietest hours.
      preferredMaintenanceWindow: 'sun:21:00-sun:21:30',
      preferredBackupWindow: '20:00-20:30',
      parameterGroup: new rds.ParameterGroup(this, 'DatabaseParameters', {
        engine,
        description: 'Underrated Prompts',
        parameters: {
          'rds.force_ssl': '1',
          idle_session_timeout: '600000',
          idle_in_transaction_session_timeout: '10000',
        },
      }),
    })

    const ipHashSecret = ssm.StringParameter.valueForStringParameter(this, parameterNames(settings.stage).ipHashSecret)
    this.migrateFunction = nodeFunction(this, 'Migrate', {
      name: 'migrate',
      description: 'Applies database migrations (invoked by the deploy script)',
      code: props.code,
      vpc: this.vpc,
      securityGroups: [this.lambdaSecurityGroup],
      timeout: Duration.minutes(5),
      reserved: settings.lambdaCaps ? CAPS.migrate : undefined,
      environment: {
        STAGE: settings.stage,
        DB_MODE: 'postgres',
        DB_HOST: this.database.instanceEndpoint.hostname,
        DB_PORT: '5432',
        DB_NAME,
        DB_USER: 'migrator',
        DB_IAM_AUTH: 'true',
        DB_STATEMENT_TIMEOUT_MS: '600000',
        MIGRATIONS_DIR: '/var/task/migrations',
        STORAGE_MODE: 's3',
        AUTH_MODE: 'apigw',
        IP_HASH_SECRET: ipHashSecret,
      },
    })
    this.database.grantConnect(this.migrateFunction, 'migrator')

    new CfnOutput(this, 'DatabaseEndpoint', { value: this.database.instanceEndpoint.hostname })
    new CfnOutput(this, 'DatabaseSecretArn', { value: this.database.secret?.secretArn ?? '' })
    new CfnOutput(this, 'MigrateFunctionName', { value: this.migrateFunction.functionName })
    new CfnOutput(this, 'DatabaseInstanceId', { value: this.database.instanceIdentifier })
    new CfnOutput(this, 'ShellSecurityGroupId', { value: shellSecurityGroup.securityGroupId })
    new CfnOutput(this, 'PrivateSubnetIds', {
      value: this.vpc.isolatedSubnets.map((s) => s.subnetId).join(','),
    })
  }
}
