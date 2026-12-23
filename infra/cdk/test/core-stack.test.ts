import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { CoreStack, type DeployTarget } from '../lib/core-stack.js';

// Synths CoreStack in memory (the same JSON as cdk.out/CoreStack.template.json) and checks it.
// Synth runs esbuild for the Lambda, so each target is built once and shared by its tests.

function synth(target: DeployTarget): Template {
  const app = new App();
  const stack = new CoreStack(app, `Test-${target}`, { target, webOrigin: 'https://web.example.com' });
  return Template.fromStack(stack);
}

let aws: Template;
let local: Template;

beforeAll(() => {
  aws = synth('aws');
  local = synth('local');
}, 120_000);

type Statement = { Action?: unknown; Resource?: unknown };
type PolicyDocument = { Statement?: Statement[] };

/** Every IAM statement in the template: managed policies and inline role policies. */
function allStatements(template: Template): { where: string; statement: Statement }[] {
  const found: { where: string; statement: Statement }[] = [];
  const add = (where: string, doc: PolicyDocument | undefined) =>
    (doc?.Statement ?? []).forEach((statement) => found.push({ where, statement }));

  for (const [id, res] of Object.entries(template.findResources('AWS::IAM::Policy'))) {
    add(id, res.Properties?.PolicyDocument as PolicyDocument);
  }
  for (const [id, res] of Object.entries(template.findResources('AWS::IAM::Role'))) {
    for (const policy of (res.Properties?.Policies ?? []) as { PolicyDocument: PolicyDocument }[]) {
      add(id, policy.PolicyDocument);
    }
  }
  return found;
}

/** True for a bare "*" (alone or in a list). Service-scoped patterns like "s3:GetObject*" are fine. */
function hasFullWildcard(value: unknown): boolean {
  return value === '*' || (Array.isArray(value) && value.includes('*'));
}

describe.each([
  ['aws', () => aws],
  ['local', () => local],
] as const)('CoreStack (%s)', (_target, template) => {
  it('jobs queue: 180 s visibility, 20 s long polling, DLQ after 3 receives', () => {
    template().hasResourceProperties('AWS::SQS::Queue', {
      VisibilityTimeout: 180,
      ReceiveMessageWaitTimeSeconds: 20,
      RedrivePolicy: { deadLetterTargetArn: Match.anyValue(), maxReceiveCount: 3 },
    });
  });

  it('every bucket blocks public access and is encrypted', () => {
    template().resourceCountIs('AWS::S3::Bucket', 2);
    template().allResourcesProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: Match.objectLike({
        ServerSideEncryptionConfiguration: [
          Match.objectLike({ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }),
        ],
      }),
    });
  });

  it('no IAM policy has "*" as Action or Resource', () => {
    const statements = allStatements(template());
    expect(statements.length).toBeGreaterThan(0); // the check below must actually see something

    const offenders = statements
      .filter(({ statement }) => hasFullWildcard(statement.Action) || hasFullWildcard(statement.Resource))
      .map(({ where, statement }) => `${where}: ${JSON.stringify(statement)}`);
    expect(offenders).toEqual([]);
  });

  it('uploads bucket sends events to EventBridge without a helper Lambda', () => {
    template().hasResourceProperties('AWS::S3::Bucket', {
      NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: true } },
    });
    template().resourceCountIs('Custom::S3BucketNotifications', 0);
  });

  it('uploads bucket allows browser PUTs from webOrigin only', () => {
    template().hasResourceProperties('AWS::S3::Bucket', {
      CorsConfiguration: {
        CorsRules: [
          Match.objectLike({ AllowedMethods: ['PUT'], AllowedOrigins: ['https://web.example.com'] }),
        ],
      },
    });
  });

  it('jobs table: pk/sk, on-demand, TTL on expiresAt, gsi1', () => {
    template().hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      BillingMode: 'PAY_PER_REQUEST',
      TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
      GlobalSecondaryIndexes: [Match.objectLike({ IndexName: 'gsi1' })],
    });
  });

  it('upload rule retries the Lambda twice, then uses its own DLQ', () => {
    template().hasResourceProperties('AWS::Events::Rule', {
      EventPattern: Match.objectLike({ source: ['aws.s3'], 'detail-type': ['Object Created'] }),
      Targets: [
        Match.objectLike({
          RetryPolicy: Match.objectLike({ MaximumRetryAttempts: 2 }),
          DeadLetterConfig: { Arn: Match.anyValue() },
        }),
      ],
    });
  });

  it('stateful resources are deleted by cdk destroy', () => {
    for (const type of [
      'AWS::S3::Bucket',
      'AWS::DynamoDB::Table',
      'AWS::SQS::Queue',
      'AWS::Logs::LogGroup',
    ]) {
      const resources = Object.entries(template().findResources(type));
      expect(resources.length, type).toBeGreaterThan(0);
      for (const [id, res] of resources) {
        expect(res.DeletionPolicy, `${id} (${type})`).toBe('Delete');
      }
    }
  });
});

describe('differences between targets', () => {
  const validateEnv = (template: Template): Record<string, unknown> => {
    const fns = template.findResources('AWS::Lambda::Function', {
      Properties: { Environment: { Variables: Match.objectLike({ JOBS_TABLE: Match.anyValue() }) } },
    });
    const [fn] = Object.values(fns);
    return (fn?.Properties?.Environment?.Variables ?? {}) as Record<string, unknown>;
  };

  it('validate Lambda gets AWS_ENDPOINT_URL locally only', () => {
    expect(validateEnv(local).AWS_ENDPOINT_URL).toBe('http://host.docker.internal:4566');
    expect(validateEnv(aws)).not.toHaveProperty('AWS_ENDPOINT_URL');
  });

  it('auto-delete helper Lambdas exist on AWS only (they fail on Floci)', () => {
    aws.resourceCountIs('Custom::S3AutoDeleteObjects', 2);
    local.resourceCountIs('Custom::S3AutoDeleteObjects', 0);
  });
});
