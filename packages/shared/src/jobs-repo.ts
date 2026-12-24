import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { JOB_SK, jobPk, RECENT_JOBS_INDEX, RECENT_JOBS_PK, recentJobsSk } from './keys.js';
import { ALLOWED_PREVIOUS } from './status.js';
import type { Job, JobStatus } from './types.js';

/** Rows (and the S3 objects, via the bucket lifecycle) expire after this many days. */
export const JOB_TTL_DAYS = 7;

/** Fields the caller supplies when creating a job. Status, attempt and timestamps are set here. */
export type NewJob = Pick<Job, 'jobId' | 'fileName' | 'contentType' | 'size' | 'kind' | 'uploadKey'>;

/** Fields a transition may set. jobId and status can't be set this way (status is the transition itself). */
export type JobUpdate = Partial<Omit<Job, 'jobId' | 'status' | 'createdAt' | 'updatedAt' | 'expiresAt'>>;

export interface TransitionOptions {
  /** Fields to set together with the new status. */
  set?: JobUpdate;
  /** Fields to delete, for example ['error', 'errorCode'] when retrying. */
  remove?: (keyof JobUpdate)[];
  /** attempt = attempt + 1 (user retry). */
  incrementAttempt?: boolean;
  /** Only apply if attempt still has this value, so an old message can't change a newer attempt. */
  expectedAttempt?: number;
}

export interface RecentJobsPage {
  items: Job[];
  /** Pass back as `cursor` to get the next page. Missing on the last page. */
  nextCursor?: string;
}

export class InvalidCursorError extends Error {
  override name = 'InvalidCursorError';
}

/** Key attributes stored on the item but not part of a Job. */
type JobItem = Job & { pk: string; sk: string; gsi1pk: string; gsi1sk: string };

function toJob(item: Record<string, unknown>): Job {
  const { pk: _pk, sk: _sk, gsi1pk: _gsi1pk, gsi1sk: _gsi1sk, ...job } = item;
  return job as unknown as Job;
}

function encodeCursor(key: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(key)).toString('base64url');
}

function decodeCursor(cursor: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value as Record<string, unknown>;
  } catch {
    throw new InvalidCursorError('Invalid cursor');
  }
}

/**
 * All reads and writes of the Jobs table go through here, so the key layout (Appendix A)
 * and the status rules live in one place.
 */
export function createJobsRepo(
  ddb: DynamoDBDocumentClient,
  tableName: string,
  now: () => Date = () => new Date(),
) {
  return {
    /** Creates a pending job. Fails if the jobId already exists. */
    async createJob(input: NewJob): Promise<Job> {
      const at = now();
      const createdAt = at.toISOString();
      const job: Job = {
        ...input,
        status: 'pending',
        attempt: 1,
        createdAt,
        updatedAt: createdAt,
        expiresAt: Math.floor(at.getTime() / 1000) + JOB_TTL_DAYS * 24 * 60 * 60,
      };
      const item: JobItem = {
        ...job,
        pk: jobPk(job.jobId),
        sk: JOB_SK,
        gsi1pk: RECENT_JOBS_PK,
        gsi1sk: recentJobsSk(createdAt, job.jobId),
      };
      await ddb.send(
        new PutCommand({ TableName: tableName, Item: item, ConditionExpression: 'attribute_not_exists(pk)' }),
      );
      return job;
    },

    async getJob(jobId: string): Promise<Job | null> {
      const { Item } = await ddb.send(
        new GetCommand({ TableName: tableName, Key: { pk: jobPk(jobId), sk: JOB_SK } }),
      );
      return Item ? toJob(Item) : null;
    },

    /** Newest first, from the gsi1 index. */
    async listRecentJobs(options: { limit?: number; cursor?: string } = {}): Promise<RecentJobsPage> {
      const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
      const result = await ddb.send(
        new QueryCommand({
          TableName: tableName,
          IndexName: RECENT_JOBS_INDEX,
          KeyConditionExpression: 'gsi1pk = :pk',
          ExpressionAttributeValues: { ':pk': RECENT_JOBS_PK },
          ScanIndexForward: false,
          Limit: limit,
          ...(options.cursor ? { ExclusiveStartKey: decodeCursor(options.cursor) } : {}),
        }),
      );
      return {
        items: (result.Items ?? []).map(toJob),
        ...(result.LastEvaluatedKey ? { nextCursor: encodeCursor(result.LastEvaluatedKey) } : {}),
      };
    },

    /**
     * Moves a job to `to`, but only if its current status is allowed by ALLOWED_PREVIOUS.
     * DynamoDB checks the condition and writes in one step, so two processes can't both win.
     * Returns the updated job, or null if the job doesn't exist or the change isn't allowed.
     */
    async transition(jobId: string, to: JobStatus, options: TransitionOptions = {}): Promise<Job | null> {
      const names: Record<string, string> = { '#status': 'status', '#updatedAt': 'updatedAt' };
      const values: Record<string, unknown> = { ':to': to, ':now': now().toISOString() };
      const setParts = ['#status = :to', '#updatedAt = :now'];

      Object.entries(options.set ?? {}).forEach(([field, value], i) => {
        if (value === undefined) return;
        names[`#s${i}`] = field;
        values[`:s${i}`] = value;
        setParts.push(`#s${i} = :s${i}`);
      });

      if (options.incrementAttempt) {
        names['#attempt'] = 'attempt';
        values[':one'] = 1;
        setParts.push('#attempt = #attempt + :one');
      }

      const removeParts = (options.remove ?? []).map((field, i) => {
        names[`#r${i}`] = field;
        return `#r${i}`;
      });

      const allowed = ALLOWED_PREVIOUS[to];
      const placeholders = allowed.map((status, i) => {
        values[`:from${i}`] = status;
        return `:from${i}`;
      });
      const conditions = ['attribute_exists(pk)', `#status IN (${placeholders.join(', ')})`];

      if (options.expectedAttempt !== undefined) {
        names['#attempt'] = 'attempt';
        values[':expectedAttempt'] = options.expectedAttempt;
        conditions.push('#attempt = :expectedAttempt');
      }

      const updateExpression =
        `SET ${setParts.join(', ')}` + (removeParts.length > 0 ? ` REMOVE ${removeParts.join(', ')}` : '');

      try {
        const { Attributes } = await ddb.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { pk: jobPk(jobId), sk: JOB_SK },
            UpdateExpression: updateExpression,
            ConditionExpression: conditions.join(' AND '),
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
            ReturnValues: 'ALL_NEW',
          }),
        );
        return Attributes ? toJob(Attributes) : null;
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException) return null;
        throw err;
      }
    },

    /**
     * Validate Lambda: records that the job is being put on the queue (status stays pending).
     * Only succeeds once per upload: if S3 sends the same event twice, the second call returns
     * null, so the job is queued only once. Also null if the job is no longer pending.
     */
    async markQueued(jobId: string): Promise<Job | null> {
      try {
        const { Attributes } = await ddb.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { pk: jobPk(jobId), sk: JOB_SK },
            UpdateExpression: 'SET #queuedAt = :now, #updatedAt = :now',
            ConditionExpression:
              'attribute_exists(pk) AND #status = :pending AND attribute_not_exists(#queuedAt)',
            ExpressionAttributeNames: {
              '#queuedAt': 'queuedAt',
              '#updatedAt': 'updatedAt',
              '#status': 'status',
            },
            ExpressionAttributeValues: { ':now': now().toISOString(), ':pending': 'pending' },
            ReturnValues: 'ALL_NEW',
          }),
        );
        return Attributes ? toJob(Attributes) : null;
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException) return null;
        throw err;
      }
    },

    /** Undoes markQueued when SendMessage failed, so EventBridge's retry of the event can queue it. */
    async clearQueued(jobId: string): Promise<void> {
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { pk: jobPk(jobId), sk: JOB_SK },
            UpdateExpression: 'REMOVE #queuedAt',
            ConditionExpression: 'attribute_exists(pk) AND #status = :pending',
            ExpressionAttributeNames: { '#queuedAt': 'queuedAt', '#status': 'status' },
            ExpressionAttributeValues: { ':pending': 'pending' },
          }),
        );
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException) return; // no longer pending: nothing to undo
        throw err;
      }
    },
  };
}

export type JobsRepo = ReturnType<typeof createJobsRepo>;
