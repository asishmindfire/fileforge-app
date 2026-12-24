import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import {
  checkDeclaredFile,
  checkUploadedFile,
  jobLogger,
  MAGIC_BYTES_LENGTH,
  parseUploadKey,
  sendJobMessage,
  type AwsClients,
  type FileCheck,
  type JobsRepo,
  type Logger,
} from '@fileforge/shared';
import { decodeS3Key, S3ObjectCreatedDetailSchema } from './event.js';

export interface ValidateDeps {
  config: { JOBS_QUEUE_URL: string; MAX_UPLOAD_BYTES: number };
  logger: Logger;
  repo: JobsRepo;
  s3: AwsClients['s3'];
  sqs: AwsClients['sqs'];
  now?: () => Date;
}

/** What happened to one event. Returned (and logged) so tests and the local invoke script can see it. */
export type Outcome =
  | 'ignored' // not our key / event shape: nothing to do
  | 'duplicate' // job already queued or past pending (6.7)
  | 'rejected' // invalid file: job marked failed, not queued (6.5)
  | 'enqueued'; // valid file: message sent (6.6)

/** S3 returns these when the object is gone (for example deleted by the lifecycle rule). */
function isNotFound(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  return name === 'NotFound' || name === 'NoSuchKey';
}

/**
 * Validates one uploaded file and queues the job. Rules for the return value vs throwing:
 * - Problems that a retry can't fix (bad key, unknown job, invalid file) RETURN normally:
 *   a throw would only make EventBridge retry pointlessly.
 * - AWS errors (throttling, network) THROW (6.8): EventBridge retries twice, then sends the
 *   event to the validate DLQ, and the Lambda Errors metric (alarm) goes up.
 */
export async function processUploadEvent(detail: unknown, deps: ValidateDeps): Promise<Outcome> {
  const { config, repo, s3, sqs } = deps;
  const now = deps.now ?? (() => new Date());

  // 6.2 Bucket and key from the event.
  const parsedDetail = S3ObjectCreatedDetailSchema.safeParse(detail);
  if (!parsedDetail.success) {
    deps.logger.warn({ issues: parsedDetail.error.issues }, 'ignored: unexpected event shape');
    return 'ignored';
  }
  const bucket = parsedDetail.data.bucket.name;
  const key = decodeS3Key(parsedDetail.data.object.key);

  const upload = parseUploadKey(key);
  if (!upload) {
    deps.logger.warn({ bucket, key }, 'ignored: key is not uploads/<jobId>/<file>');
    return 'ignored';
  }

  // 6.9 Every line from here on carries the jobId.
  const log = jobLogger(deps.logger, upload.jobId);

  const job = await repo.getJob(upload.jobId);
  if (!job) {
    log.warn({ key }, 'ignored: no job for this upload');
    return 'ignored';
  }
  // 6.7 Duplicate S3 event: the first one already handled it.
  if (job.status !== 'pending' || job.queuedAt) {
    log.info(
      { status: job.status, queuedAt: job.queuedAt },
      'duplicate event: job already handled, skipping',
    );
    return 'duplicate';
  }
  if (job.uploadKey !== key) {
    log.warn({ key, expected: job.uploadKey }, 'ignored: key does not match the job');
    return 'ignored';
  }

  // 6.3 Real size (and the Content-Type the file was uploaded with).
  let head;
  try {
    head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  } catch (err) {
    if (isNotFound(err)) {
      log.warn({ key }, 'ignored: object no longer exists');
      return 'ignored';
    }
    throw err;
  }
  const size = head.ContentLength ?? 0;

  // The job's content type was checked by the API; the upload must match it, by extension and size...
  let check: FileCheck = checkDeclaredFile(
    { fileName: upload.fileName, contentType: job.contentType, size },
    config.MAX_UPLOAD_BYTES,
  );
  // ...and by the Content-Type header. On AWS the signed URL enforces this; Floci doesn't (compatibility.md).
  if (check.ok && head.ContentType && head.ContentType !== job.contentType) {
    check = {
      ok: false,
      errorCode: 'INVALID_FILE_TYPE',
      message: `Uploaded as ${head.ContentType}, expected ${job.contentType}`,
    };
  }

  // 6.4 Magic bytes: only the first 16 bytes are downloaded, not the whole file.
  if (check.ok) {
    const first = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${MAGIC_BYTES_LENGTH - 1}` }),
    );
    const firstBytes = first.Body ? await first.Body.transformToByteArray() : new Uint8Array();
    check = checkUploadedFile({ contentType: job.contentType, size, firstBytes }, config.MAX_UPLOAD_BYTES);
  }

  // 6.5 Invalid: fail the job, don't queue it.
  if (!check.ok) {
    const failed = await repo.transition(job.jobId, 'failed', {
      set: { errorCode: check.errorCode, error: check.message, completedAt: now().toISOString() },
      expectedAttempt: job.attempt,
    });
    if (!failed) {
      log.info('duplicate event: job changed meanwhile, not marking it failed');
      return 'duplicate';
    }
    log.warn({ errorCode: check.errorCode, reason: check.message, size }, 'rejected');
    return 'rejected';
  }

  log.info({ kind: check.kind, size }, 'validated');

  // 6.6 + 6.7 Claim first (only one event can), then send. If sending fails, release the claim
  // and throw, so EventBridge's retry can queue it.
  const claimed = await repo.markQueued(job.jobId);
  if (!claimed) {
    log.info('duplicate event: another invocation is queuing this job');
    return 'duplicate';
  }
  try {
    const messageId = await sendJobMessage(sqs, config.JOBS_QUEUE_URL, {
      jobId: job.jobId,
      bucket,
      key,
      kind: check.kind,
      attempt: job.attempt,
    });
    log.info({ messageId, attempt: job.attempt }, 'enqueued');
    return 'enqueued';
  } catch (err) {
    await repo
      .clearQueued(job.jobId)
      .catch((clearErr: unknown) => log.error({ err: clearErr }, 'could not clear queuedAt'));
    throw err;
  }
}
