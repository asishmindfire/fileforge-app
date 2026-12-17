import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, jobLogger } from './logger.js';

/** Captures what the logger writes so the test can read the JSON lines. */
function capture(): { stream: Writable; lines: () => Record<string, unknown>[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, done) {
      chunks.push(String(chunk));
      done();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join('')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

describe('logger', () => {
  it('writes JSON with service, text level, ISO time and jobId', () => {
    const { stream, lines } = capture();
    const logger = createLogger('worker', { level: 'info', destination: stream });

    jobLogger(logger, 'job-123').info('job started');

    const [line] = lines();
    expect(line).toMatchObject({ level: 'info', service: 'worker', jobId: 'job-123', msg: 'job started' });
    expect(String(line?.time)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('redacts presigned URLs and secrets', () => {
    const { stream, lines } = capture();
    const logger = createLogger('api', { level: 'info', destination: stream });

    logger.info({ uploadUrl: 'https://signed', body: { apiKey: 'k', fileName: 'a.png' } }, 'job created');

    const [line] = lines();
    expect(line?.uploadUrl).toBe('[REDACTED]');
    expect(line?.body).toEqual({ apiKey: '[REDACTED]', fileName: 'a.png' });
  });

  it('skips lines below the level', () => {
    const { stream, lines } = capture();
    const logger = createLogger('api', { level: 'warn', destination: stream });

    logger.info('hidden');
    logger.warn('shown');

    expect(lines().map((l) => l.msg)).toEqual(['shown']);
  });
});
