import { Router } from 'express';
import { z } from 'zod';
import {
  buildUploadKey,
  checkDeclaredFile,
  InvalidCursorError,
  PRESIGN_EXPIRES_SECONDS,
  presignDownload,
  presignUpload,
  sanitizeFileName,
  sendJobMessage,
  type Job,
} from '@fileforge/shared';
import type { AppDeps } from './app.js';
import { requireApiKey } from './auth.js';
import { HttpError } from './errors.js';
import { validate, validated } from './validate.js';

// ---- request schemas -----------------------------------------------------------------------

const jobIdParams = z.object({ jobId: z.uuid() });

const createJobSchemas = {
  body: z.object({
    fileName: z.string().trim().min(1).max(255),
    contentType: z.string().trim().min(1).max(100),
    size: z.number().int().nonnegative(),
  }),
};

const listJobsSchemas = {
  query: z.object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().min(1).max(2048).optional(),
  }),
};

const jobIdSchemas = { params: jobIdParams };

/** Fields cleared when a failed job is retried, so the new attempt starts clean. */
const RETRY_CLEARS = [
  'error',
  'errorCode',
  'outputKey',
  'result',
  'receiveCount',
  'startedAt',
  'completedAt',
] as const;

/** Name the browser saves the output as: "photo.png" -> "photo-thumbnail.png". */
function downloadNameFor(job: Job): string {
  const base = sanitizeFileName(job.fileName).replace(/\.[^.]+$/, '');
  return job.kind === 'image' ? `${base}-thumbnail.png` : `${base}-metadata.json`;
}

export function createJobsRouter(deps: AppDeps): Router {
  const { config, repo, s3Presign, sqs } = deps;
  const newJobId = deps.newJobId ?? (() => crypto.randomUUID());
  const now = deps.now ?? (() => new Date());
  const apiKey = requireApiKey(config.API_KEY);

  const router = Router();

  // 5.3 Create a job and return a presigned PUT URL. The API never sees the file bytes.
  router.post('/', apiKey, validate(createJobSchemas), async (req, res) => {
    const { body } = validated(res, createJobSchemas);

    // Cheap check of what the client SAYS. The Lambda checks the real bytes after upload.
    const check = checkDeclaredFile(body, config.MAX_UPLOAD_BYTES);
    if (!check.ok) throw new HttpError(400, check.errorCode, check.message);

    const jobId = newJobId();
    req.log = req.log.child({ jobId }); // every following log line of this request has the jobId
    const key = buildUploadKey(jobId, body.fileName);

    await repo.createJob({
      jobId,
      fileName: body.fileName,
      contentType: check.contentType,
      size: body.size,
      kind: check.kind,
      uploadKey: key,
    });
    const uploadUrl = await presignUpload(s3Presign, {
      bucket: config.UPLOADS_BUCKET,
      key,
      contentType: check.contentType,
    });

    req.log.info({ kind: check.kind, size: body.size }, 'job created');
    res.status(201).json({ jobId, uploadUrl, key, expiresIn: PRESIGN_EXPIRES_SECONDS });
  });

  // 5.4 Recent jobs, newest first, from the gsi1 index.
  router.get('/', validate(listJobsSchemas), async (_req, res) => {
    const { query } = validated(res, listJobsSchemas);
    try {
      res.json(
        await repo.listRecentJobs({ limit: query.limit, ...(query.cursor ? { cursor: query.cursor } : {}) }),
      );
    } catch (err) {
      if (err instanceof InvalidCursorError) throw new HttpError(400, 'INVALID_CURSOR', 'Invalid cursor');
      throw err;
    }
  });

  // 5.5 One job.
  router.get('/:jobId', validate(jobIdSchemas), async (req, res) => {
    const { params } = validated(res, jobIdSchemas);
    req.log = req.log.child({ jobId: params.jobId });
    const job = await repo.getJob(params.jobId);
    if (!job) throw new HttpError(404, 'JOB_NOT_FOUND', 'Job not found');
    res.json(job);
  });

  // 5.6 Presigned download of the output, only once the job is completed.
  router.get('/:jobId/download', validate(jobIdSchemas), async (req, res) => {
    const { params } = validated(res, jobIdSchemas);
    req.log = req.log.child({ jobId: params.jobId });
    const job = await repo.getJob(params.jobId);
    if (!job) throw new HttpError(404, 'JOB_NOT_FOUND', 'Job not found');
    if (job.status !== 'completed' || !job.outputKey) {
      throw new HttpError(409, 'JOB_NOT_COMPLETED', `Job is ${job.status}, not completed`);
    }

    const url = await presignDownload(s3Presign, {
      bucket: config.OUTPUTS_BUCKET,
      key: job.outputKey,
      downloadName: downloadNameFor(job),
    });
    res.json({ url });
  });

  // 5.7 Retry a failed job: failed -> pending, attempt + 1, then queue it again.
  router.post('/:jobId/retry', apiKey, validate(jobIdSchemas), async (req, res) => {
    const { params } = validated(res, jobIdSchemas);
    const { jobId } = params;
    req.log = req.log.child({ jobId });

    // The condition (status must be failed) is checked by DynamoDB, so two clicks can't both win.
    const job = await repo.transition(jobId, 'pending', {
      incrementAttempt: true,
      remove: [...RETRY_CLEARS],
      set: { queuedAt: now().toISOString() },
    });
    if (!job) {
      const current = await repo.getJob(jobId);
      if (!current) throw new HttpError(404, 'JOB_NOT_FOUND', 'Job not found');
      throw new HttpError(
        409,
        'JOB_NOT_FAILED',
        `Only failed jobs can be retried (job is ${current.status})`,
      );
    }

    try {
      await sendJobMessage(sqs, config.JOBS_QUEUE_URL, {
        jobId,
        bucket: config.UPLOADS_BUCKET,
        key: job.uploadKey,
        kind: job.kind,
        attempt: job.attempt,
      });
    } catch (err) {
      // Not queued: put the job back to failed so the user can retry again, instead of
      // leaving it pending forever. expectedAttempt: don't touch a newer attempt.
      await repo
        .transition(jobId, 'failed', {
          set: { error: 'Retry could not be queued', errorCode: 'PROCESSING_FAILED' },
          expectedAttempt: job.attempt,
        })
        .catch((rollbackErr: unknown) =>
          req.log.error({ err: rollbackErr }, 'rollback to failed did not work'),
        );
      throw err;
    }

    req.log.info({ attempt: job.attempt }, 'job retried');
    res.status(202).json(job);
  });

  return router;
}
