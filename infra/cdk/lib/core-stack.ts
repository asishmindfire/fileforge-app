// CoreStack holds the core infrastructure (S3, DynamoDB, SQS, Lambda, EventBridge) that is needed
// for both local (emulator, via cdklocal) and AWS deployments.
import { Stack, type StackProps } from 'aws-cdk-lib';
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

  constructor(scope: Construct, id: string, props: CoreStackProps) {
    super(scope, id, props);
    this.target = props.target;
    this.webOrigin = props.webOrigin;

    // 4.2 S3 buckets (uploads, outputs)
    // 4.3 DynamoDB table (Jobs)
    // 4.4 SQS queues (jobs, jobs-dlq)
    // 4.5 Lambda validate
    // 4.6 EventBridge rule -> Lambda
    // 4.7 Grants
    // 4.8 Outputs
  }
}
