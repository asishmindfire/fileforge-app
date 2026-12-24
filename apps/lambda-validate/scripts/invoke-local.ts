/**
 * Calls the handler directly on your machine, against the emulator, with a hand-made event
 * (plan 6, "Check it yourself"). No deploy needed: quick to try changes.
 *
 *   npm run invoke -w @fileforge/lambda-validate -- <bucket> <key>
 *
 * Example (bucket from .env.local, key from POST /api/jobs):
 *   npm run invoke -w @fileforge/lambda-validate -- corestack-uploadsbucket... uploads/<jobId>/sample.png
 */
import { handler, type S3ObjectCreatedEvent } from '../src/handler.js';

const [bucket = process.env.UPLOADS_BUCKET, key] = process.argv.slice(2);
if (!bucket || !key) {
  console.error('Usage: npm run invoke -w @fileforge/lambda-validate -- <bucket> <key>');
  process.exit(1);
}

// Same shape as the event EventBridge delivers (captured in step 4.0).
const event: S3ObjectCreatedEvent = {
  version: '0',
  id: `local-${Date.now()}`,
  source: 'aws.s3',
  'detail-type': 'Object Created',
  account: '000000000000',
  time: new Date().toISOString(),
  region: process.env.AWS_REGION ?? 'us-east-1',
  resources: [`arn:aws:s3:::${bucket}`],
  detail: { bucket: { name: bucket }, object: { key } },
};

const outcome = await handler(event);
console.log(`\nOutcome: ${outcome}`);
