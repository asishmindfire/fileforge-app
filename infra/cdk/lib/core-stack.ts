// CoreStack holds the core infrastructure (S3, DynamoDB, SQS, Lambda, EventBridge) that is needed
// for both local (emulator, via cdklocal) and AWS deployments.
import { fileURLToPath } from 'node:url';
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** Validate Lambda source. Resolved from this file, so synth works from any folder. */
const VALIDATE_ENTRY = fileURLToPath(
  new URL('../../../apps/lambda-validate/src/handler.ts', import.meta.url),
);

/** 20 MB, same as DEFAULT_MAX_UPLOAD_BYTES in packages/shared/src/filetype.ts. */
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/**
 * Emulator address as seen from INSIDE the Lambda container (Appendix E, gotcha #2).
 * `localhost` there is the Lambda container itself, so use Docker Desktop's name for the host PC,
 * which forwards to Floci's published port. To be verified at the first local deploy (4.9).
 */
const LOCAL_LAMBDA_AWS_ENDPOINT = 'http://host.docker.internal:4566';

/** Where the stack is deployed. `local` = the emulator, `aws` = a real account. */
export type DeployTarget = 'local' | 'aws';

export interface CoreStackProps extends StackProps {
  /** Some settings differ per target (for example the Lambda's AWS_ENDPOINT_URL in 4.5). */
  readonly target: DeployTarget;
  /** Origin the browser uploads from; used for the uploads bucket CORS rule (4.2). */
  readonly webOrigin: string;
}

export class CoreStack extends Stack {
  readonly target: DeployTarget;
  readonly webOrigin: string;
  /** Originals uploaded by the browser (presigned PUT). Sends events to EventBridge. */
  readonly uploadsBucket: s3.Bucket;
  /** Thumbnails and metadata written by the worker. */
  readonly outputsBucket: s3.Bucket;
  /** Job status. Key layout: Appendix A of the plan and packages/shared/src/keys.ts. */
  readonly jobsTable: dynamodb.Table;
  /** Jobs waiting for the worker. Filled by the validate Lambda. */
  readonly jobsQueue: sqs.Queue;
  /** Messages that failed 3 times. The DLQ alarm watches it. */
  readonly jobsDlq: sqs.Queue;
  /** Called by EventBridge for each upload: validates the file and enqueues the job (Phase 6). */
  readonly validateFn: NodejsFunction;
  /** Upload events the Lambda still failed on after EventBridge's retries. */
  readonly validateDlq: sqs.Queue;
  /** S3 "Object Created" in uploads/ -> validate Lambda. */
  readonly uploadCreatedRule: events.Rule;

  constructor(scope: Construct, id: string, props: CoreStackProps) {
    super(scope, id, props);
    this.target = props.target;
    this.webOrigin = props.webOrigin;

    // 4.2 S3 buckets (uploads, outputs)
    // No bucketName: CDK generates a unique one (names are global on AWS). Services get it from outputs (4.8).
    //
    // CDK helper Lambdas (custom resources) call S3 at its real AWS address over HTTPS (port 443).
    // On Floci that address points at the emulator, which only listens on 4566, so they fail
    // (ECONNREFUSED <floci-ip>:443, see docs/compatibility.md). So locally we avoid them:
    //   - autoDeleteObjects only on AWS (Floci wipes everything on restart anyway)
    //   - EventBridge is switched on below without CDK's `eventBridgeEnabled` helper
    const autoDeleteObjects = props.target === 'aws';

    this.uploadsBucket = new s3.Bucket(this, 'UploadsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true, // bucket policy denies plain http
      encryption: s3.BucketEncryption.S3_MANAGED, // SSE-S3
      // Lets the web page PUT the file straight to S3 with the presigned URL.
      cors: [
        {
          allowedMethods: [s3.HttpMethods.PUT],
          allowedOrigins: [props.webOrigin],
          allowedHeaders: ['content-type'],
          exposedHeaders: ['ETag'],
        },
      ],
      lifecycleRules: [
        // 7 days = same as the job rows' TTL (JOB_TTL_DAYS in packages/shared).
        { prefix: 'uploads/', expiration: Duration.days(7) },
        { abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
      removalPolicy: RemovalPolicy.DESTROY, // cdk destroy deletes the bucket
      autoDeleteObjects, // ...after emptying it (AWS only: adds a helper Lambda)
    });

    // "Object Created" events -> EventBridge (same switch as {"EventBridgeConfiguration":{}} in step 4.0).
    // Set directly on the CloudFormation bucket (escape hatch) instead of `eventBridgeEnabled: true`,
    // which uses a helper Lambda. Works the same on AWS and locally.
    const cfnUploadsBucket = this.uploadsBucket.node.defaultChild as s3.CfnBucket;
    cfnUploadsBucket.notificationConfiguration = {
      eventBridgeConfiguration: { eventBridgeEnabled: true },
    };

    this.outputsBucket = new s3.Bucket(this, 'OutputsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      lifecycleRules: [{ expiration: Duration.days(7) }],
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects,
    });

    // 4.3 DynamoDB table (Jobs)
    // pk = FILE#<jobId>, sk = META. No tableName: services get the generated name from outputs (4.8).
    this.jobsTable = new dynamodb.Table(this, 'JobsTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST, // on-demand
      timeToLiveAttribute: 'expiresAt', // DynamoDB deletes the row after this time (set by createJob, 7 days)
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // "Recent jobs, newest first": gsi1pk = JOBS for every job, gsi1sk = <createdAt>#<jobId>.
    // Used by listRecentJobs() in packages/shared/src/jobs-repo.ts.
    this.jobsTable.addGlobalSecondaryIndex({
      indexName: 'gsi1',
      partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL, // the index holds full rows
    });

    // 4.4 SQS queues (jobs, jobs-dlq)
    // DLQ first: the main queue's RedrivePolicy needs its ARN (same order as step 4.0).
    this.jobsDlq = new sqs.Queue(this, 'JobsDlq', {
      retentionPeriod: Duration.days(14), // the maximum: time to look at failed jobs
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.jobsQueue = new sqs.Queue(this, 'JobsQueue', {
      // Processing budget is about 60 s; 3x headroom so a slow job isn't redelivered while still running.
      visibilityTimeout: Duration.seconds(180),
      receiveMessageWaitTime: Duration.seconds(20), // long polling: fewer empty receives
      // Received 3 times without being deleted -> moved to the DLQ.
      deadLetterQueue: { queue: this.jobsDlq, maxReceiveCount: 3 },
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // 4.5 Lambda validate
    // Own log group so it has a retention and is removed by cdk destroy (Lambda's default group is kept forever).
    const validateLogGroup = new logs.LogGroup(this, 'ValidateLogs', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.validateFn = new NodejsFunction(this, 'ValidateFn', {
      entry: VALIDATE_ENTRY,
      handler: 'handler', // the exported function name in handler.ts
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64, // Graviton: cheaper
      memorySize: 256,
      timeout: Duration.seconds(30),
      logGroup: validateLogGroup,
      // Exactly what lambdaConfigSchema in packages/shared/src/config.ts requires.
      environment: {
        JOBS_TABLE: this.jobsTable.tableName,
        JOBS_QUEUE_URL: this.jobsQueue.queueUrl,
        MAX_UPLOAD_BYTES: String(MAX_UPLOAD_BYTES),
        // Only locally. On AWS the SDK uses the real endpoints.
        ...(props.target === 'local' ? { AWS_ENDPOINT_URL: LOCAL_LAMBDA_AWS_ENDPOINT } : {}),
      },
      // esbuild bundles handler.ts + @fileforge/shared + packages into one file.
      bundling: {
        format: OutputFormat.ESM, // our code is ESM ("type": "module")
        target: 'node22',
        mainFields: ['module', 'main'],
        // Some bundled packages still call require(); ESM has no require, so create one.
        banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
        // The AWS SDK is bundled (not taken from the runtime) so the version matches what we test with.
        externalModules: [],
        sourceMap: true, // stack traces point at the .ts lines
        minify: false,
      },
    });

    // 4.6 EventBridge rule -> Lambda
    // Second safety net: the jobs DLQ catches worker failures, this one catches Lambda failures,
    // so an upload is never silently lost.
    this.validateDlq = new sqs.Queue(this, 'ValidateDlq', {
      retentionPeriod: Duration.days(14),
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // Same pattern as the event-pattern.json written by hand in step 4.0.
    this.uploadCreatedRule = new events.Rule(this, 'UploadCreatedRule', {
      description: 'S3 Object Created in the uploads bucket (uploads/ prefix) -> validate Lambda',
      eventPattern: {
        source: ['aws.s3'],
        detailType: ['Object Created'],
        detail: {
          bucket: { name: [this.uploadsBucket.bucketName] },
          object: { key: events.Match.prefix('uploads/') },
        },
      },
      targets: [
        // CDK also adds the Lambda permission that lets EventBridge invoke the function,
        // and a queue policy that lets EventBridge send to the DLQ.
        new targets.LambdaFunction(this.validateFn, {
          retryAttempts: 2, // 1 try + 2 retries when the Lambda throws (step 6.8)
          maxEventAge: Duration.hours(1), // stop retrying events older than this
          deadLetterQueue: this.validateDlq,
        }),
      ],
    });

    // 4.7 Grants: least privilege, grant* methods only (exact resource ARNs, never '*').
    // Validate Lambda (Phase 6): HeadObject + ranged GetObject, getJob/transition, SendMessage.
    // API and worker roles are added in Phase 12.
    this.uploadsBucket.grantRead(this.validateFn);
    this.jobsTable.grantReadWriteData(this.validateFn);
    this.jobsQueue.grantSendMessages(this.validateFn);

    // 4.8 Outputs: generated names the services need. Printed after deploy, and written to
    // .env.local by `npm run local:deploy` (4.9). No exportName: stacks share objects, not exports.
    new CfnOutput(this, 'UploadsBucketName', {
      value: this.uploadsBucket.bucketName,
      description: 'UPLOADS_BUCKET: originals uploaded by the browser',
    });
    new CfnOutput(this, 'OutputsBucketName', {
      value: this.outputsBucket.bucketName,
      description: 'OUTPUTS_BUCKET: thumbnails and metadata from the worker',
    });
    new CfnOutput(this, 'JobsTableName', {
      value: this.jobsTable.tableName,
      description: 'JOBS_TABLE: job status',
    });
    new CfnOutput(this, 'JobsQueueUrl', {
      value: this.jobsQueue.queueUrl,
      description: 'JOBS_QUEUE_URL: jobs waiting for the worker',
    });
    new CfnOutput(this, 'JobsDlqUrl', {
      value: this.jobsDlq.queueUrl,
      description: 'Jobs the worker failed 3 times (for inspection)',
    });
    new CfnOutput(this, 'ValidateDlqUrl', {
      value: this.validateDlq.queueUrl,
      description: 'Upload events the validate Lambda failed on (for inspection)',
    });
  }
}
