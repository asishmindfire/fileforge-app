import { pino, type DestinationStream, type Logger } from 'pino';

export type { Logger } from 'pino';

/**
 * Paths whose values are replaced with [REDACTED] before a line is written.
 * Presigned URLs are on the list because anyone holding one can upload or download until it expires.
 */
const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'req.headers.cookie',
  'apiKey',
  'API_KEY',
  'uploadUrl',
  'downloadUrl',
  '*.apiKey',
  '*.uploadUrl',
  '*.downloadUrl',
  '*.secret',
  '*.password',
];

export interface LoggerOptions {
  /** Defaults to LOG_LEVEL, then 'info'. */
  level?: string;
  /** Where lines are written. Defaults to stdout (which ECS and Lambda send to CloudWatch). Tests pass a stream. */
  destination?: DestinationStream;
}

/**
 * Creates the JSON logger for one service ('api', 'worker', 'lambda-validate').
 * Every line has: level (as text), ISO time, service, msg.
 */
export function createLogger(service: string, options: LoggerOptions = {}): Logger {
  const config = {
    level: options.level ?? process.env.LOG_LEVEL ?? 'info',
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      // "level":"info" instead of "level":30, so CloudWatch queries can filter on the word.
      level: (label: string) => ({ level: label }),
    },
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
  };
  return options.destination ? pino(config, options.destination) : pino(config);
}

/**
 * Child logger that adds jobId to every line it writes.
 * This is what makes `filter jobId = "..."` in CloudWatch Logs Insights find a job across API, Lambda and worker.
 */
export function jobLogger(logger: Logger, jobId: string): Logger {
  return logger.child({ jobId });
}
