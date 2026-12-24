import type { ErrorRequestHandler, RequestHandler } from 'express';

/**
 * An error with an HTTP status and a machine-readable code. Thrown from handlers and turned into
 * `{ error: { code, message } }` (Appendix B) by errorHandler. The message is shown to the client.
 */
export class HttpError extends Error {
  override name = 'HttpError';

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Shape of errors thrown by express.json() (body-parser). */
interface BodyParserError {
  type?: string;
  status?: number;
}

function toHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;

  const parserError = (err ?? {}) as BodyParserError;
  if (parserError.type === 'entity.parse.failed') {
    return new HttpError(400, 'INVALID_JSON', 'Request body is not valid JSON');
  }
  if (parserError.type === 'entity.too.large') {
    return new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
  }
  if (typeof parserError.status === 'number' && parserError.status >= 400 && parserError.status < 500) {
    return new HttpError(parserError.status, 'BAD_REQUEST', 'Bad request');
  }
  // Anything else is a bug or an AWS failure: never send internal details to the client.
  return new HttpError(500, 'INTERNAL_ERROR', 'Internal server error');
}

/** Last route: nothing matched. */
export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new HttpError(404, 'NOT_FOUND', `Route ${req.method} ${req.path} not found`));
};

/**
 * Final error middleware (4 arguments = Express knows it handles errors).
 * Express 5 also sends rejected promises from async handlers here, so handlers can just throw.
 */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  const httpError = toHttpError(err);

  if (httpError.status >= 500) {
    req.log.error({ err }, 'request failed');
  } else {
    req.log.warn({ code: httpError.code, reason: httpError.message }, 'request rejected');
  }

  // Too late to send a JSON error (for example a stream already started): let Express close it.
  if (res.headersSent) {
    next(err);
    return;
  }
  res.status(httpError.status).json({ error: { code: httpError.code, message: httpError.message } });
};
