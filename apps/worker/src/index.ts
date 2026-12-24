// Worker entry point: loads config, creates the AWS clients, starts the poll loop, and shuts down
// cleanly on SIGTERM (7.5). The logic is in handle-message.ts and poller.ts.
import {
  awsSettingsFrom,
  ConfigError,
  createAwsClients,
  createJobsRepo,
  createLogger,
  loadConfig,
  workerConfigSchema,
  type WorkerConfig,
} from '@fileforge/shared';
import { handleMessage } from './handle-message.js';
import { startPoller } from './poller.js';

/** ECS stopTimeout is set to 60 s (Phase 12). Exit a little before ECS kills the task. */
const SHUTDOWN_TIMEOUT_MS = 55_000;

const logger = createLogger('worker');

let config: WorkerConfig;
try {
  config = loadConfig(workerConfigSchema);
} catch (err) {
  logger.fatal(err instanceof ConfigError ? err.message : { err }, 'cannot start: bad configuration');
  process.exit(1);
}
logger.level = config.LOG_LEVEL;

const clients = createAwsClients(awsSettingsFrom(config));
const deps = {
  config,
  logger,
  repo: createJobsRepo(clients.ddb, config.JOBS_TABLE),
  s3: clients.s3,
  sqs: clients.sqs,
};

logger.info(
  { queueUrl: config.JOBS_QUEUE_URL, awsEndpoint: config.AWS_ENDPOINT_URL ?? 'default (AWS)' },
  'worker starting',
);
const poller = startPoller({
  sqs: clients.sqs,
  queueUrl: config.JOBS_QUEUE_URL,
  logger,
  concurrency: config.WORKER_CONCURRENCY,
  handle: (message) => handleMessage(message, deps),
});

// 7.5 SIGTERM (ECS stop, deploy, scale-in) or Ctrl+C: stop taking messages, finish the ones in progress.
// A message we don't finish isn't lost: it wasn't deleted, so SQS gives it to another worker later.
function shutdown(signal: NodeJS.Signals): void {
  logger.info({ signal }, 'shutting down: no new messages, finishing in-flight jobs');
  poller.stop();
  const forceExit = setTimeout(() => {
    logger.error(`jobs still running after ${SHUTDOWN_TIMEOUT_MS / 1000} s, exiting anyway`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await poller.done;
logger.info('worker stopped');
process.exit(0);
