// CoreStack holds the core infrastructure (S3, DynamoDB, SQS, Lambda, EventBridge) that is needed
// for both local (emulator, via cdklocal) and AWS deployments.
import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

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

  constructor(scope: Construct, id: string, props: CoreStackProps) {
    super(scope, id, props);
    this.target = props.target;
    this.webOrigin = props.webOrigin;

    // 4.2 S3 buckets (uploads, outputs)
    // No bucketName: CDK generates a unique one (names are global on AWS). Services get it from outputs (4.8).
    this.uploadsBucket = new s3.Bucket(this, 'UploadsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true, // bucket policy denies plain http
      eventBridgeEnabled: true, // "Object Created" events -> EventBridge (same switch as step 4.0)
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
      autoDeleteObjects: true, // ...after emptying it (adds a small helper Lambda)
    });

    this.outputsBucket = new s3.Bucket(this, 'OutputsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      lifecycleRules: [{ expiration: Duration.days(7) }],
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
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
    // 4.6 EventBridge rule -> Lambda
    // 4.7 Grants
    // 4.8 Outputs
  }
}
