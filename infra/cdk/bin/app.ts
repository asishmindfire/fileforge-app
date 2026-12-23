#!/usr/bin/env node
import { App, Tags } from 'aws-cdk-lib';
import { CoreStack, type DeployTarget } from '../lib/core-stack.js';

// Important - This is the entry point for the CDK application. It is responsible for creating the CDK App and adding stacks to it.

// Context values (pass with -c key=value):
//   env         local | aws   (local deploys only CoreStack, to the emulator via cdklocal)
//   webOrigin   origin the browser uploads from, for S3 CORS. Local default: http://localhost:5173
//               On AWS: https://<distribution>.cloudfront.net                     (Phase 13)
//   imageTag    git commit SHA of the images pushed to ECR                         (Phase 11)
//   alarmEmail  address subscribed to the alarm topic                              (Phase 14)
const app = new App();

/** Reads a string context value. Returns undefined when it wasn't passed (or is empty). */
function context(key: string): string | undefined {
  const value: unknown = app.node.tryGetContext(key);
  if (value === undefined || value === null || value === '') return undefined;
  return String(value);
}

const rawTarget = context('env') ?? 'local';
if (rawTarget !== 'local' && rawTarget !== 'aws') {
  throw new Error(`Unknown context env="${rawTarget}". Use -c env=local or -c env=aws.`);
}
const target: DeployTarget = rawTarget;

const webOrigin = context('webOrigin') ?? (target === 'local' ? 'http://localhost:5173' : undefined);
if (!webOrigin) {
  throw new Error(
    'Missing context webOrigin. On AWS pass -c webOrigin=https://<distribution>.cloudfront.net',
  );
}

// Not used yet. Read here so all context handling is in one place.
const imageTag = context('imageTag'); // Phase 11
const alarmEmail = context('alarmEmail'); // Phase 14

console.log(`Deploying to target: ${target} (webOrigin: ${webOrigin})`);

// Account and region come from the CLI profile (cdklocal sets the emulator's 000000000000).
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};

Tags.of(app).add('project', 'fileforge');
Tags.of(app).add('environment', target);

// Local and AWS: the core pipeline.
new CoreStack(app, 'CoreStack', { env, target, webOrigin });

if (target === 'aws') {
  // AWS only, added in later phases:
  //   NetworkStack (10), EcrStack (11, uses imageTag), ServicesStack (12), EdgeStack (13),
  //   ObservabilityStack (14, uses alarmEmail)
  void imageTag;
  void alarmEmail;
}

app.synth();
