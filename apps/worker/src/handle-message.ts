import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { ChangeMessageVisibilityCommand, DeleteMessageCommand, type Message } from '@aws-sdk/client-sqs';
import {
  buildOutputKey,
  jobLogger,
  JobMessageSchema,
  type AwsClients,
  type JobMessage,
  type JobsRepo,
  type Logger,
  type WorkerConfig,
} from '@fileforge/shared';
import { processImage, processPdf } from './processors.js';

/** Must match maxReceiveCount on the jobs queue (infra/cdk CoreStack, plan 4.4). */
export const MAX_RECEIVE_COUNT = 3;
/** Must match the jobs queue visibility timeout (CoreStack). The heartbeat extends to this. */
export const VISIBILITY_TIMEOUT_SECONDS = 180;
/** 7.4 Heartbeat interval: well inside the visibility timeout. */
export const HEARTBEAT_MS = 60_000;
/** 7.3 Backoff before a failed message is retried: 10 s x receiveCount (instead of the full 180 s). */
export const RETRY_BACKOFF_SECONDS = 10;
/** Long error messages are cut so a DynamoDB row stays small. */
const MAX_ERROR_LENGTH = 500;

export interface HandlerDeps {
  config: Pick<WorkerConfig, 'UPLOADS_BUCKET' | 'OUTPUTS_BUCKET' | 'JOBS_QUEUE_URL'>;
  logger: Logger;
  repo: JobsRepo;
  s3: AwsClients['s3'];
  sqs: AwsClients['sqs'];
  now?: () => Date;
  /** Tests make this short. */
  heartbeatMs?: number;
}

export type HandleOutcome =
  | 'completed'
  | 'skipped' // nothing to do (already completed, stale, unknown job): message deleted
  | 'retrying' // failed, will be received again
  | 'failed' // failed for the last time: job marked failed, message goes to the DLQ
  | 'invalid'; // message we can't read: left for the DLQ

/** Thrown for messages that can never succeed, so the handler doesn't try to process them. */
class InvalidMessageError extends Error {}

function parseMessage(message: Message, uploadsBucket: string): JobMessage {
  let body: unknown;
  try {
    body = JSON.parse(message.Body ?? '');
  } catch {
    throw new InvalidMessageError('message body is not JSON');
  }
  const parsed = JobMessageSchema.safeParse(body);
  if (!parsed.success)
    throw new InvalidMessageError(`message does not match JobMessage: ${parsed.error.message}`);
  // Only ever read from our own uploads bucket, whatever a message says.
  if (parsed.data.bucket !== uploadsBucket)
    throw new InvalidMessageError(`unexpected bucket ${parsed.data.bucket}`);
  return parsed.data;
}

/**
 * Processes one SQS message (7.2) and decides what happens to it (7.3). Never throws:
 *   success / nothing to do  -> DeleteMessage (SQS forgets it)
 *   error, receiveCount < 3  -> keep it, shorter visibility -> it comes back for another try
 *   error, receiveCount >= 3 -> job marked failed, keep it -> SQS moves it to the DLQ
 * Not deleting is what makes retries and the DLQ work: SQS only forgets a message when told to.
 */
export async function handleMessage(message: Message, deps: HandlerDeps): Promise<HandleOutcome> {
  const { config, repo, s3, sqs } = deps;
  const now = deps.now ?? (() => new Date());
  const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? '1');
  const receiptHandle = message.ReceiptHandle ?? '';

  const deleteMessage = () =>
    sqs.send(new DeleteMessageCommand({ QueueUrl: config.JOBS_QUEUE_URL, ReceiptHandle: receiptHandle }));
  const setVisibility = (seconds: number) =>
    sqs.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: config.JOBS_QUEUE_URL,
        ReceiptHandle: receiptHandle,
        VisibilityTimeout: seconds,
      }),
    );

  // 1. Parse and check the message.
  let job: JobMessage;
  try {
    job = parseMessage(message, config.UPLOADS_BUCKET);
  } catch (err) {
    // Can't link it to a job. Left alone, it lands in the DLQ after 3 receives, where it can be inspected.
    deps.logger.error(
      { err, messageId: message.MessageId, receiveCount },
      'invalid message, leaving it for the DLQ',
    );
    return 'invalid';
  }
  const log = jobLogger(deps.logger, job.jobId).child({ receiveCount, attempt: job.attempt });

  // 7.4 Heartbeat: keep the message hidden while a long job runs, so no other worker takes it.
  const heartbeat = setInterval(() => {
    setVisibility(VISIBILITY_TIMEOUT_SECONDS).catch((err: unknown) =>
      log.warn({ err }, 'heartbeat could not extend visibility'),
    );
  }, deps.heartbeatMs ?? HEARTBEAT_MS);

  try {
    // 2. Load the job. Redelivery of a finished or outdated message: delete it, nothing to do.
    const current = await repo.getJob(job.jobId);
    if (!current) {
      log.warn('job not found (expired or deleted), dropping message');
      await deleteMessage();
      return 'skipped';
    }
    if (current.status === 'completed' || current.status === 'failed' || current.attempt !== job.attempt) {
      log.info(
        { status: current.status, jobAttempt: current.attempt },
        'already handled or outdated, dropping message',
      );
      await deleteMessage();
      return 'skipped';
    }

    // 3. -> processing. The condition also covers a race with another worker or a newer retry.
    const started = await repo.transition(job.jobId, 'processing', {
      set: { startedAt: now().toISOString(), receiveCount },
      expectedAttempt: job.attempt,
    });
    if (!started) {
      log.info('job changed meanwhile, dropping message');
      await deleteMessage();
      return 'skipped';
    }
    log.info({ kind: job.kind, key: job.key }, 'processing');

    // 4. Download. Uploads are at most 20 MB (checked by the API and the Lambda), so a buffer is fine.
    const object = await s3.send(new GetObjectCommand({ Bucket: job.bucket, Key: job.key }));
    if (!object.Body) throw new Error('S3 returned an empty body');
    const input = Buffer.from(await object.Body.transformToByteArray());

    // 5. Process.
    const output = job.kind === 'image' ? await processImage(input) : await processPdf(input);

    // 6. Write the output. Same key every time, so a re-run overwrites instead of duplicating.
    const outputKey = buildOutputKey(job.jobId, job.kind);
    await s3.send(
      new PutObjectCommand({
        Bucket: config.OUTPUTS_BUCKET,
        Key: outputKey,
        Body: output.body,
        ContentType: output.contentType,
      }),
    );

    // 7. -> completed.
    const completed = await repo.transition(job.jobId, 'completed', {
      set: { outputKey, result: output.result, completedAt: now().toISOString() },
      remove: ['error', 'errorCode'],
      expectedAttempt: job.attempt,
    });
    if (!completed) log.warn('job changed while processing; output written, status left as is');

    // 8. Done: SQS can forget the message.
    await deleteMessage();
    log.info({ outputKey, result: output.result }, 'completed');
    return 'completed';
  } catch (err) {
    // 7.3 Failure. Never delete here: retries and the DLQ depend on the message staying.
    const reason = (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_LENGTH);
    log.error({ err, reason }, 'processing failed');

    if (receiveCount >= MAX_RECEIVE_COUNT) {
      // Last try: show the failure on the dashboard now. The message goes to the DLQ on its next receive.
      await repo
        .transition(job.jobId, 'failed', {
          set: { error: reason, errorCode: 'PROCESSING_FAILED', completedAt: now().toISOString() },
          expectedAttempt: job.attempt,
        })
        .catch((dbErr: unknown) => log.error({ err: dbErr }, 'could not mark the job failed'));
      // Visible again right away, so SQS moves it to the DLQ on the next poll (not 180 s later).
      await setVisibility(0).catch((sqsErr: unknown) =>
        log.warn({ err: sqsErr }, 'could not reset visibility'),
      );
      log.warn('giving up after the last attempt: job failed, message goes to the DLQ');
      return 'failed';
    }

    const backoff = RETRY_BACKOFF_SECONDS * receiveCount;
    await setVisibility(backoff).catch((sqsErr: unknown) =>
      log.warn({ err: sqsErr }, 'could not set backoff'),
    );
    log.warn({ retryInSeconds: backoff }, 'will retry');
    return 'retrying';
  } finally {
    clearInterval(heartbeat);
  }
}
