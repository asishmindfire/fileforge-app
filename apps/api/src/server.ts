// Entry point: loads config, creates the AWS clients, starts the HTTP server, and shuts down cleanly.
// The app itself is built in app.ts (so tests can use it without a port).
import {
  apiConfigSchema,
  awsSettingsFrom,
  ConfigError,
  createAwsClients,
  createJobsRepo,
  createLogger,
  loadConfig,
  type ApiConfig,
} from '@fileforge/shared';
import { createApp } from './app.js';

/** ALB idle timeout is 60 s. Keep connections open longer, so the ALB always closes first (no random 502s). */
const KEEP_ALIVE_TIMEOUT_MS = 65_000;
/** After SIGTERM, wait this long for in-flight requests, then exit anyway. */
const SHUTDOWN_TIMEOUT_MS = 10_000;

const logger = createLogger('api');

let config: ApiConfig;
try {
  // 5.8 Secrets come from the environment like everything else (API_KEY: ecs.Secret on AWS, .env.local locally).
  config = loadConfig(apiConfigSchema);
} catch (err) {
  // Only variable names are in the message, never values.
  logger.fatal(err instanceof ConfigError ? err.message : { err }, 'cannot start: bad configuration');
  process.exit(1);
}
logger.level = config.LOG_LEVEL;

const clients = createAwsClients(awsSettingsFrom(config));
const app = createApp({
  config,
  logger,
  repo: createJobsRepo(clients.ddb, config.JOBS_TABLE),
  s3Presign: clients.s3Presign,
  sqs: clients.sqs,
});

const server = app.listen(config.PORT, (err?: Error) => {
  if (err) {
    logger.fatal({ err }, 'cannot listen');
    process.exit(1);
  }
  logger.info(
    { port: config.PORT, awsEndpoint: config.AWS_ENDPOINT_URL ?? 'default (AWS)' },
    'api listening',
  );
});
server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
server.headersTimeout = KEEP_ALIVE_TIMEOUT_MS + 1_000; // must be larger than keepAliveTimeout

// 5.9 Graceful shutdown. ECS sends SIGTERM before stopping a task (deploys, scale-in).
let shuttingDown = false;
function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down: no new connections, finishing in-flight requests');

  const forceExit = setTimeout(() => {
    logger.error(`requests still running after ${SHUTDOWN_TIMEOUT_MS / 1000} s, exiting anyway`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref(); // the timer alone must not keep the process alive

  server.close((err) => {
    if (err) logger.error({ err }, 'error while closing the server');
    logger.info('server closed');
    process.exit(err ? 1 : 0);
  });
  server.closeIdleConnections(); // idle keep-alive connections would otherwise hold close() open
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown); // Ctrl+C locally
