import type { RequestHandler, Response } from 'express';
import type { z } from 'zod';
import { HttpError } from './errors.js';

/** Zod schemas for the parts of a request a route wants checked. */
export interface RequestSchemas {
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
}

/** The parsed (and type-converted) values, one per schema given. */
export type Validated<S extends RequestSchemas> = {
  [K in keyof S]: S[K] extends z.ZodType ? z.infer<S[K]> : never;
};

const PARTS = ['params', 'query', 'body'] as const;

/**
 * Middleware: checks req.params / req.query / req.body with zod.
 * On failure: 400 { error: { code: 'VALIDATION_ERROR', message } }.
 * On success the parsed values are stored in res.locals (read them with `validated(res, schemas)`),
 * because Express 5 makes req.query read-only and zod may convert values (for example "20" -> 20).
 */
export function validate(schemas: RequestSchemas): RequestHandler {
  return (req, res, next) => {
    const parsed: Record<string, unknown> = {};
    for (const part of PARTS) {
      const schema = schemas[part];
      if (!schema) continue;
      const result = schema.safeParse(req[part]);
      if (!result.success) {
        const message = result.error.issues
          .map((issue) => `${[part, ...issue.path].join('.')}: ${issue.message}`)
          .join('; ');
        next(new HttpError(400, 'VALIDATION_ERROR', message));
        return;
      }
      parsed[part] = result.data;
    }
    res.locals.validated = parsed;
    next();
  };
}

/** Typed access to what `validate(schemas)` stored for this request. */
export function validated<S extends RequestSchemas>(res: Response, _schemas: S): Validated<S> {
  return res.locals.validated as Validated<S>;
}
