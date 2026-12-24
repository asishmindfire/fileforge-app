// Lambda entry point (6.1). EventBridge calls this for every S3 "Object Created" event in uploads/.
// The logic is in process.ts; this file only builds the dependencies once and handles errors.
import type { Context, EventBridgeEvent } from 'aws-lambda';
import {
  awsSettingsFrom,
  createAwsClients,
  createJobsRepo,
  createLogger,
  lambdaConfigSchema,
  loadConfig,
} from '@fileforge/shared';
import type { S3ObjectCreatedDetail } from './event.js';
import { processUploadEvent, type Outcome, type ValidateDeps } from './process.js';

export type S3ObjectCreatedEvent = EventBridgeEvent<'Object Created', S3ObjectCreatedDetail>;

const logger = createLogger('lambda-validate');

/**
 * Built on the first call and reused while the container stays warm (no new clients per event).
 * Built lazily, not at import time: a bad config then fails the invocation (visible in logs and
 * the Errors metric) instead of crashing the init phase.
 */
let deps: ValidateDeps | undefined;
function getDeps(): ValidateDeps {
  if (!deps) {
    const config = loadConfig(lambdaConfigSchema);
    logger.level = config.LOG_LEVEL;
    const clients = createAwsClients(awsSettingsFrom(config));
    deps = {
      config,
      logger,
      repo: createJobsRepo(clients.ddb, config.JOBS_TABLE),
      s3: clients.s3,
      sqs: clients.sqs,
    };
  }
  return deps;
}

export const handler = async (event: S3ObjectCreatedEvent, context?: Context): Promise<Outcome> => {
  const base = getDeps();
  // requestId on every line links our logs to the Lambda's START/END/REPORT lines.
  const invocationLogger = base.logger.child({
    requestId: context?.awsRequestId,
    eventId: event.id,
  });

  try {
    return await processUploadEvent(event.detail, { ...base, logger: invocationLogger });
  } catch (err) {
    // 6.8 Log, then rethrow: EventBridge retries, then sends the event to the validate DLQ.
    invocationLogger.error({ err, key: event.detail?.object?.key }, 'validation failed, will be retried');
    throw err;
  }
};
