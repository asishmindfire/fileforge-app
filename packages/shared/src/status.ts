import type { JobStatus } from './types.js';

/**
 * For each target status, the statuses a job is allowed to come FROM.
 * The jobs repository turns this into a DynamoDB ConditionExpression, so the database itself
 * refuses a change that would move a job backwards (for example completed -> processing).
 *
 *   pending    <- failed                  only via the user's retry (new jobs are created, not transitioned)
 *   processing <- pending, processing     'processing' again = SQS redelivered after a worker crash
 *   completed  <- processing
 *   failed     <- pending, processing     pending: Lambda rejected the file; processing: worker gave up
 */
export const ALLOWED_PREVIOUS: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  pending: ['failed'],
  processing: ['pending', 'processing'],
  completed: ['processing'],
  failed: ['pending', 'processing'],
};

export function canTransition(from: JobStatus, to: JobStatus): boolean {
  return ALLOWED_PREVIOUS[to].includes(from);
}

/** A completed job never changes again. (A failed job can still be retried.) */
export function isTerminal(status: JobStatus): boolean {
  return status === 'completed';
}
