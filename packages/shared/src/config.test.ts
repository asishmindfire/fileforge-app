import { describe, expect, it } from 'vitest';
import {
  apiConfigSchema,
  ConfigError,
  lambdaConfigSchema,
  loadConfig,
  workerConfigSchema,
} from './config.js';

const localEnv = {
  AWS_REGION: 'us-east-1',
  AWS_ENDPOINT_URL: 'http://localhost:4566',
  UPLOADS_BUCKET: 'uploads',
  OUTPUTS_BUCKET: 'outputs',
  JOBS_TABLE: 'jobs',
  JOBS_QUEUE_URL: 'http://localhost:4566/000000000000/jobs',
  API_KEY: 'local-dev-key',
};

describe('loadConfig', () => {
  it('loads the API config and applies defaults', () => {
    const config = loadConfig(apiConfigSchema, localEnv);
    expect(config.PORT).toBe(3000);
    expect(config.MAX_UPLOAD_BYTES).toBe(20 * 1024 * 1024);
    expect(config.LOG_LEVEL).toBe('info');
    expect(config.AWS_ENDPOINT_URL).toBe('http://localhost:4566');
  });

  it('turns number strings into numbers', () => {
    const config = loadConfig(apiConfigSchema, { ...localEnv, PORT: '8080', MAX_UPLOAD_BYTES: '1000' });
    expect(config.PORT).toBe(8080);
    expect(config.MAX_UPLOAD_BYTES).toBe(1000);
  });

  it('works without AWS_ENDPOINT_URL, as on AWS', () => {
    const { AWS_ENDPOINT_URL: _unused, ...awsEnv } = localEnv;
    const config = loadConfig(workerConfigSchema, awsEnv);
    expect(config.AWS_ENDPOINT_URL).toBeUndefined();
    expect(config.WORKER_CONCURRENCY).toBe(2);
  });

  it('treats empty strings as missing', () => {
    expect(() => loadConfig(apiConfigSchema, { ...localEnv, UPLOADS_BUCKET: '' })).toThrow(/UPLOADS_BUCKET/);
  });

  it('lists every problem, by variable name, in one error', () => {
    let error: unknown;
    try {
      loadConfig(apiConfigSchema, { API_KEY: 'super-secret', JOBS_QUEUE_URL: 'not a url' });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const message = (error as Error).message;
    expect(message).toMatch(/UPLOADS_BUCKET/);
    expect(message).toMatch(/OUTPUTS_BUCKET/);
    expect(message).toMatch(/JOBS_TABLE/);
    expect(message).toMatch(/JOBS_QUEUE_URL/);
    expect(message).not.toMatch(/super-secret/); // values are never printed
  });

  it('rejects an unknown log level', () => {
    expect(() => loadConfig(lambdaConfigSchema, { ...localEnv, LOG_LEVEL: 'loud' })).toThrow(/LOG_LEVEL/);
  });
});
