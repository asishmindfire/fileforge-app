import { z } from 'zod';
import { DEFAULT_MAX_UPLOAD_BYTES } from './filetype.js';

/**
 * Environment variables, checked at startup with zod. Each service loads only the schema it needs,
 * and a missing or wrong value stops the process immediately with a readable message.
 * See Appendix C of the plan for where each variable is set.
 */

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

/** Variables every service has. */
const baseSchema = z.object({
  AWS_REGION: z.string().min(1).default('us-east-1'),
  /** The one switch: set locally (emulator), unset on AWS. */
  AWS_ENDPOINT_URL: z.url().optional(),
  /** Endpoint the browser can reach; only used to sign presigned URLs. Falls back to AWS_ENDPOINT_URL. */
  AWS_PUBLIC_ENDPOINT_URL: z.url().optional(),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
});

const maxUploadBytes = z.coerce.number().int().positive().default(DEFAULT_MAX_UPLOAD_BYTES);

export const apiConfigSchema = baseSchema.extend({
  UPLOADS_BUCKET: z.string().min(1),
  OUTPUTS_BUCKET: z.string().min(1),
  JOBS_TABLE: z.string().min(1),
  JOBS_QUEUE_URL: z.url(),
  MAX_UPLOAD_BYTES: maxUploadBytes,
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  /** Secret. Injected from Secrets Manager on AWS, from .env.local locally. Never log it. */
  API_KEY: z.string().min(1),
});

export const workerConfigSchema = baseSchema.extend({
  UPLOADS_BUCKET: z.string().min(1),
  OUTPUTS_BUCKET: z.string().min(1),
  JOBS_TABLE: z.string().min(1),
  JOBS_QUEUE_URL: z.url(),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(2),
});

export const lambdaConfigSchema = baseSchema.extend({
  JOBS_TABLE: z.string().min(1),
  JOBS_QUEUE_URL: z.url(),
  MAX_UPLOAD_BYTES: maxUploadBytes,
});

export type ApiConfig = z.infer<typeof apiConfigSchema>;
export type WorkerConfig = z.infer<typeof workerConfigSchema>;
export type LambdaConfig = z.infer<typeof lambdaConfigSchema>;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/**
 * Parses environment variables with the given schema.
 * Empty strings count as missing, so `UPLOADS_BUCKET=` in an .env file fails clearly instead of passing.
 * Throws ConfigError listing every problem at once (only variable names, never values).
 */
export function loadConfig<T extends z.ZodType>(
  schema: T,
  env: Record<string, string | undefined> = process.env,
): z.infer<T> {
  const cleaned = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value !== ''),
  );
  const result = schema.safeParse(cleaned);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new ConfigError(`Invalid configuration:\n${problems}`);
  }
  return result.data;
}
