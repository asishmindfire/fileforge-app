import { randomUUID } from 'node:crypto';
import express, { type Express, type RequestHandler } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import type { ApiConfig, AwsClients, JobsRepo, Logger } from '@fileforge/shared';
import { errorHandler, notFoundHandler } from './errors.js';
import { createJobsRouter } from './jobs-routes.js';

/** Everything the app needs, passed in so tests can use mocks (5.11). */
export interface AppDeps {
  config: Pick<
    ApiConfig,
    'UPLOADS_BUCKET' | 'OUTPUTS_BUCKET' | 'JOBS_QUEUE_URL' | 'MAX_UPLOAD_BYTES' | 'API_KEY'
  >;
  logger: Logger;
  repo: JobsRepo;
  /** S3 client that signs URLs with the address the BROWSER can reach. */
  s3Presign: AwsClients['s3Presign'];
  sqs: AwsClients['sqs'];
  /** Tests pass fixed values; defaults are crypto.randomUUID() and the current time. */
  newJobId?: () => string;
  now?: () => Date;
}

const HEALTH_PATHS = new Set(['/health', '/api/health']);
const REQUEST_ID_RE = /^[\w-]{1,100}$/;

/** Cheap: never touches AWS, so the ALB health check every 15 s costs nothing. */
const health: RequestHandler = (_req, res) => {
  res.json({ status: 'ok' });
};

/**
 * Builds the Express app (5.1). No listen() here: server.ts does that, and tests call the app
 * directly with supertest, without opening a port.
 */
export function createApp(deps: AppDeps): Express {
  const app = express();

  app.disable('x-powered-by');
  // Requests come through CloudFront and the ALB: use X-Forwarded-For for the client IP.
  app.set('trust proxy', true);
  app.use(helmet()); // security headers

  // 5.2 One JSON log line per request, with a requestId (reused from x-request-id if the caller sent one).
  app.use(
    pinoHttp({
      logger: deps.logger,
      genReqId: (req, res) => {
        const incoming = req.headers['x-request-id'];
        const id = typeof incoming === 'string' && REQUEST_ID_RE.test(incoming) ? incoming : randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      autoLogging: { ignore: (req) => HEALTH_PATHS.has(req.url ?? '') }, // health checks would flood the logs
      customLogLevel: (_req, res, err) => {
        if (err || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
      },
      customAttributeKeys: { reqId: 'requestId' },
    }),
  );

  // Only small JSON bodies: file bytes go straight to S3, never through the API.
  app.use(express.json({ limit: '10kb' }));

  app.get('/health', health);

  const api = express.Router();
  api.get('/health', health);
  api.use('/jobs', createJobsRouter(deps));
  app.use('/api', api);

  // 5.2b Unknown routes, then every error -> { error: { code, message } }.
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
