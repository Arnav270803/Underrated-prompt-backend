import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Duration, RemovalPolicy } from 'aws-cdk-lib'
import * as ec2 from 'aws-cdk-lib/aws-ec2'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import * as logs from 'aws-cdk-lib/aws-logs'
import type { Construct } from 'constructs'

/** Where each function's code comes from: the bundles from `npm run build:lambdas`, or stand-ins in tests. */
export type CodeProvider = (name: string) => lambda.Code

const BUNDLES = fileURLToPath(new URL('../dist/lambda/', import.meta.url))

export const bundledCode: CodeProvider = (name) =>
  lambda.Code.fromAsset(join(BUNDLES, name), { exclude: ['meta.json'] })

export interface NodeFunctionProps {
  name: string
  code: CodeProvider
  environment: Record<string, string>
  memorySize?: number
  timeout?: Duration
  /** Inside the VPC (the database's network), or outside it. */
  vpc?: ec2.IVpc
  securityGroups?: ec2.ISecurityGroup[]
  reserved?: number
  description: string
}

/** A Node.js 24 Lambda on ARM with its own log group (kept two weeks). */
export function nodeFunction(scope: Construct, id: string, props: NodeFunctionProps): lambda.Function {
  const logGroup = new logs.LogGroup(scope, `${id}Logs`, {
    retention: logs.RetentionDays.TWO_WEEKS,
    removalPolicy: RemovalPolicy.DESTROY,
  })
  return new lambda.Function(scope, id, {
    description: props.description,
    runtime: lambda.Runtime.NODEJS_24_X,
    architecture: lambda.Architecture.ARM_64,
    handler: 'index.handler',
    code: props.code(props.name),
    memorySize: props.memorySize ?? 512,
    timeout: props.timeout ?? Duration.seconds(10),
    environment: {
      NODE_OPTIONS: '--enable-source-maps',
      // Node doesn't trust the RDS certificate authority by default; the runtime ships it in this file.
      NODE_EXTRA_CA_CERTS: '/var/runtime/ca-cert.pem',
      ...props.environment,
    },
    logGroup,
    vpc: props.vpc,
    vpcSubnets: props.vpc ? { subnetType: ec2.SubnetType.PRIVATE_ISOLATED } : undefined,
    securityGroups: props.securityGroups,
    reservedConcurrentExecutions: props.reserved,
  })
}
