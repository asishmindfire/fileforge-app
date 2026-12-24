import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { HttpError } from './errors.js';

/** Header that carries the API key. Redacted in logs (see REDACT_PATHS in @fileforge/shared). */
export const API_KEY_HEADER = 'x-api-key';

const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();

/**
 * Plan 5.8: protects the routes that change data (create job, retry) with a secret.
 * The secret comes from the environment: Secrets Manager via ecs.Secret on AWS, .env.local locally.
 * It's never logged. The browser never holds it either: CloudFront (Phase 13) and the Vite dev proxy
 * (Phase 8) add the header on the way to the API.
 *
 * Compared as SHA-256 hashes with timingSafeEqual: equal length, and the time taken doesn't reveal
 * how many characters matched.
 */
export function requireApiKey(apiKey: string): RequestHandler {
  const expected = sha256(apiKey);
  return (req, _res, next) => {
    const given = req.get(API_KEY_HEADER);
    if (!given || !timingSafeEqual(sha256(given), expected)) {
      next(new HttpError(401, 'UNAUTHORIZED', `Missing or invalid ${API_KEY_HEADER} header`));
      return;
    }
    next();
  };
}
