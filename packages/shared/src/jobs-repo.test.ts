import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { createJobsRepo, InvalidCursorError } from './jobs-repo.js';

// aws-sdk-client-mock replaces client.send(), so no emulator is needed.
// It checks the requests we BUILD; Phase 4 checks them against a real table.

const JOB_ID = '3f2a1c9e-8b7d-4e6f-9a01-23456789abcd';
const NOW = new Date('2026-12-16T10:00:00.000Z');

const ddbMock = mockClient(DynamoDBDocumentClient);
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));
const repo = createJobsRepo(ddb, 'Jobs', () => NOW);

beforeEach(() => ddbMock.reset());

describe('createJob', () => {
  it('writes a pending job with keys, GSI keys and TTL, only if new', async () => {
    ddbMock.on(PutCommand).resolves({});

    const job = await repo.createJob({
      jobId: JOB_ID,
      fileName: 'a.png',
      contentType: 'image/png',
      size: 10,
      kind: 'image',
      uploadKey: `uploads/${JOB_ID}/a.png`,
    });

    expect(job).toMatchObject({ status: 'pending', attempt: 1, createdAt: NOW.toISOString() });
    expect(job.expiresAt).toBe(NOW.getTime() / 1000 + 7 * 86400);

    const input = ddbMock.commandCalls(PutCommand)[0]?.args[0].input;
    expect(input?.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(input?.Item).toMatchObject({
      pk: `FILE#${JOB_ID}`,
      sk: 'META',
      gsi1pk: 'JOBS',
      gsi1sk: `${NOW.toISOString()}#${JOB_ID}`,
    });
  });
});

describe('getJob', () => {
  it('returns the job without the key attributes', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { pk: 'x', sk: 'META', gsi1pk: 'JOBS', gsi1sk: 'y', jobId: JOB_ID, status: 'pending' },
    });
    expect(await repo.getJob(JOB_ID)).toEqual({ jobId: JOB_ID, status: 'pending' });
  });

  it('returns null when missing', async () => {
    ddbMock.on(GetCommand).resolves({});
    expect(await repo.getJob(JOB_ID)).toBeNull();
  });
});

describe('listRecentJobs', () => {
  it('queries the GSI newest first and returns a cursor for the next page', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [], LastEvaluatedKey: { pk: 'a', sk: 'b' } });

    const page = await repo.listRecentJobs({ limit: 5 });

    const input = ddbMock.commandCalls(QueryCommand)[0]?.args[0].input;
    expect(input).toMatchObject({ IndexName: 'gsi1', ScanIndexForward: false, Limit: 5 });
    expect(page.nextCursor).toBeDefined();

    // The cursor goes back in as ExclusiveStartKey.
    await repo.listRecentJobs({ cursor: page.nextCursor! });
    expect(ddbMock.commandCalls(QueryCommand)[1]?.args[0].input.ExclusiveStartKey).toEqual({
      pk: 'a',
      sk: 'b',
    });
  });

  it('rejects a cursor that was tampered with', async () => {
    await expect(repo.listRecentJobs({ cursor: 'not-a-cursor' })).rejects.toBeInstanceOf(InvalidCursorError);
  });
});

describe('transition', () => {
  it('only allows the statuses from ALLOWED_PREVIOUS', async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: { pk: 'x', jobId: JOB_ID, status: 'completed' } });

    const job = await repo.transition(JOB_ID, 'completed', {
      set: { outputKey: `outputs/${JOB_ID}/thumbnail.png`, completedAt: NOW.toISOString() },
    });

    expect(job).toEqual({ jobId: JOB_ID, status: 'completed' });
    const input = ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input;
    expect(input?.ConditionExpression).toBe('attribute_exists(pk) AND #status IN (:from0)');
    expect(input?.ExpressionAttributeValues?.[':from0']).toBe('processing');
    expect(input?.UpdateExpression).toBe('SET #status = :to, #updatedAt = :now, #s0 = :s0, #s1 = :s1');
    expect(input?.ExpressionAttributeNames).toMatchObject({ '#s0': 'outputKey', '#s1': 'completedAt' });
  });

  it('retry: increments attempt and removes the old error', async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: { jobId: JOB_ID, status: 'pending', attempt: 2 } });

    await repo.transition(JOB_ID, 'pending', { incrementAttempt: true, remove: ['error', 'errorCode'] });

    const input = ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input;
    expect(input?.UpdateExpression).toBe(
      'SET #status = :to, #updatedAt = :now, #attempt = #attempt + :one REMOVE #r0, #r1',
    );
    expect(input?.ExpressionAttributeValues?.[':from0']).toBe('failed');
  });

  it('adds the expected-attempt guard', async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    await repo.transition(JOB_ID, 'processing', { expectedAttempt: 2 });

    const input = ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input;
    expect(input?.ConditionExpression).toBe(
      'attribute_exists(pk) AND #status IN (:from0, :from1) AND #attempt = :expectedAttempt',
    );
  });

  it('returns null instead of throwing when the change is not allowed', async () => {
    ddbMock
      .on(UpdateCommand)
      .rejects(
        new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} }),
      );

    expect(await repo.transition(JOB_ID, 'processing')).toBeNull();
  });

  it('still throws real errors', async () => {
    ddbMock.on(UpdateCommand).rejects(new Error('network down'));
    await expect(repo.transition(JOB_ID, 'processing')).rejects.toThrow('network down');
  });
});

describe('markQueued / clearQueued', () => {
  it('sets queuedAt only if still pending and not queued yet', async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: { jobId: JOB_ID, status: 'pending', queuedAt: 'x' } });

    expect(await repo.markQueued(JOB_ID)).toMatchObject({ queuedAt: 'x' });

    const input = ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input;
    expect(input?.ConditionExpression).toBe(
      'attribute_exists(pk) AND #status = :pending AND attribute_not_exists(#queuedAt)',
    );
    expect(input?.ExpressionAttributeValues?.[':now']).toBe(NOW.toISOString());
  });

  it('returns null for a duplicate (already queued)', async () => {
    ddbMock
      .on(UpdateCommand)
      .rejects(new ConditionalCheckFailedException({ message: 'failed', $metadata: {} }));
    expect(await repo.markQueued(JOB_ID)).toBeNull();
  });

  it('clearQueued removes queuedAt, and ignores a job that moved on', async () => {
    ddbMock.on(UpdateCommand).resolves({});
    await repo.clearQueued(JOB_ID);
    expect(ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input.UpdateExpression).toBe('REMOVE #queuedAt');

    ddbMock
      .on(UpdateCommand)
      .rejects(new ConditionalCheckFailedException({ message: 'failed', $metadata: {} }));
    await expect(repo.clearQueued(JOB_ID)).resolves.toBeUndefined();
  });
});
