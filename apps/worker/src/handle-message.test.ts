import { readFile } from 'node:fs/promises';
import { DynamoDBClient, ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  SQSClient,
  type Message,
} from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { createJobsRepo, createLogger, type Job, type JobMessage } from '@fileforge/shared';
import { handleMessage, type HandlerDeps } from './handle-message.js';

const JOB_ID = '3f2a1c9e-8b7d-4e6f-9a01-23456789abcd';
const NOW = new Date('2026-12-24T12:00:00.000Z');

const ddbMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);
const sqsMock = mockClient(SQSClient);

const deps: HandlerDeps = {
  config: {
    UPLOADS_BUCKET: 'uploads-bucket',
    OUTPUTS_BUCKET: 'outputs-bucket',
    JOBS_QUEUE_URL: 'http://localhost:4566/000000000000/jobs',
  },
  logger: createLogger('worker-test', { level: 'silent' }),
  repo: createJobsRepo(
    DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' })),
    'Jobs',
    () => NOW,
  ),
  s3: new S3Client({ region: 'us-east-1' }),
  sqs: new SQSClient({ region: 'us-east-1' }),
  now: () => NOW,
};

function jobMessage(overrides: Partial<JobMessage> = {}): JobMessage {
  return {
    jobId: JOB_ID,
    bucket: 'uploads-bucket',
    key: `uploads/${JOB_ID}/photo.png`,
    kind: 'image',
    attempt: 1,
    ...overrides,
  };
}

function sqsMessage(body: unknown, receiveCount = 1): Message {
  return {
    MessageId: 'm-1',
    ReceiptHandle: 'rh-1',
    Body: typeof body === 'string' ? body : JSON.stringify(body),
    Attributes: { ApproximateReceiveCount: String(receiveCount) },
  };
}

function job(overrides: Partial<Job> = {}): Job {
  return {
    jobId: JOB_ID,
    fileName: 'photo.png',
    contentType: 'image/png',
    size: 107695,
    kind: 'image',
    uploadKey: `uploads/${JOB_ID}/photo.png`,
    status: 'pending',
    attempt: 1,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    expiresAt: 0,
    ...overrides,
  };
}

/** S3 returns this fixture's bytes for the upload. */
async function uploadIs(name: string) {
  const bytes = new Uint8Array(await readFile(new URL(`../../../test-fixtures/${name}`, import.meta.url)));
  s3Mock.on(GetObjectCommand).resolves({ Body: { transformToByteArray: async () => bytes } as never });
  s3Mock.on(PutObjectCommand).resolves({});
}

/** The job is pending; every transition succeeds. */
function jobIsPending(overrides: Partial<Job> = {}) {
  ddbMock.on(GetCommand).resolves({ Item: job(overrides) });
  ddbMock.on(UpdateCommand).resolves({ Attributes: job({ status: 'processing', ...overrides }) });
}

const transitionsTo = () =>
  ddbMock.commandCalls(UpdateCommand).map((c) => c.args[0].input.ExpressionAttributeValues?.[':to']);
const deleted = () => sqsMock.commandCalls(DeleteMessageCommand).length;
const visibility = () =>
  sqsMock.commandCalls(ChangeMessageVisibilityCommand).map((c) => c.args[0].input.VisibilityTimeout);

beforeEach(() => {
  ddbMock.reset();
  s3Mock.reset();
  sqsMock.reset();
  sqsMock.on(DeleteMessageCommand).resolves({});
  sqsMock.on(ChangeMessageVisibilityCommand).resolves({});
});

describe('success', () => {
  it('image: processing -> thumbnail in outputs/ -> completed -> message deleted', async () => {
    jobIsPending();
    await uploadIs('sample.png');

    expect(await handleMessage(sqsMessage(jobMessage()), deps)).toBe('completed');

    expect(transitionsTo()).toEqual(['processing', 'completed']);
    const put = s3Mock.commandCalls(PutObjectCommand)[0]?.args[0].input;
    expect(put).toMatchObject({
      Bucket: 'outputs-bucket',
      Key: `outputs/${JOB_ID}/thumbnail.png`,
      ContentType: 'image/png',
    });
    const completed = ddbMock.commandCalls(UpdateCommand)[1]?.args[0].input.ExpressionAttributeValues;
    expect(Object.values(completed ?? {})).toContainEqual(
      expect.objectContaining({ kind: 'image', width: 800, thumbnailWidth: 256 }),
    );
    expect(deleted()).toBe(1);
  });

  it('pdf: metadata.json with the page count', async () => {
    jobIsPending({ kind: 'pdf' });
    await uploadIs('sample.pdf');

    const msg = jobMessage({ kind: 'pdf', key: `uploads/${JOB_ID}/doc.pdf` });
    expect(await handleMessage(sqsMessage(msg), deps)).toBe('completed');

    const put = s3Mock.commandCalls(PutObjectCommand)[0]?.args[0].input;
    expect(put?.Key).toBe(`outputs/${JOB_ID}/metadata.json`);
    expect(JSON.parse(String(put?.Body)).pageCount).toBe(3);
  });

  it('records startedAt and the receive count when processing starts', async () => {
    jobIsPending();
    await uploadIs('sample.png');

    await handleMessage(sqsMessage(jobMessage(), 2), deps);

    const values = ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input.ExpressionAttributeValues;
    expect(Object.values(values ?? {})).toEqual(expect.arrayContaining([NOW.toISOString(), 2]));
  });
});

describe('redelivery / nothing to do: delete and skip (idempotent)', () => {
  it.each([
    ['completed', job({ status: 'completed' })],
    ['failed', job({ status: 'failed' })],
    ['newer attempt (user retried)', job({ attempt: 2 })],
  ])('job %s', async (_name, current) => {
    ddbMock.on(GetCommand).resolves({ Item: current });

    expect(await handleMessage(sqsMessage(jobMessage()), deps)).toBe('skipped');
    expect(deleted()).toBe(1);
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it('job no longer exists', async () => {
    ddbMock.on(GetCommand).resolves({});
    expect(await handleMessage(sqsMessage(jobMessage()), deps)).toBe('skipped');
    expect(deleted()).toBe(1);
  });

  it('another worker moved the job on (condition failed)', async () => {
    ddbMock.on(GetCommand).resolves({ Item: job() });
    ddbMock
      .on(UpdateCommand)
      .rejects(new ConditionalCheckFailedException({ message: 'failed', $metadata: {} }));

    expect(await handleMessage(sqsMessage(jobMessage()), deps)).toBe('skipped');
    expect(deleted()).toBe(1);
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it('redelivered while "processing" (worker crashed): processes it again', async () => {
    jobIsPending({ status: 'processing' });
    await uploadIs('sample.png');
    expect(await handleMessage(sqsMessage(jobMessage(), 2), deps)).toBe('completed');
  });
});

describe('errors: keep the message (7.3)', () => {
  it('broken.pdf, receive 1: not deleted, retried after 10 s, job not failed yet', async () => {
    jobIsPending({ kind: 'pdf' });
    await uploadIs('broken.pdf');

    const msg = jobMessage({ kind: 'pdf', key: `uploads/${JOB_ID}/broken.pdf` });
    expect(await handleMessage(sqsMessage(msg, 1), deps)).toBe('retrying');

    expect(deleted()).toBe(0);
    expect(visibility()).toEqual([10]);
    expect(transitionsTo()).toEqual(['processing']);
  });

  it('receive 2: backoff grows to 20 s', async () => {
    jobIsPending({ kind: 'pdf' });
    await uploadIs('broken.pdf');
    await handleMessage(sqsMessage(jobMessage({ kind: 'pdf' }), 2), deps);
    expect(visibility()).toEqual([20]);
  });

  it('broken.pdf, receive 3: job failed, not deleted, visible again so it moves to the DLQ', async () => {
    jobIsPending({ kind: 'pdf' });
    await uploadIs('broken.pdf');

    const msg = jobMessage({ kind: 'pdf', key: `uploads/${JOB_ID}/broken.pdf` });
    expect(await handleMessage(sqsMessage(msg, 3), deps)).toBe('failed');

    expect(deleted()).toBe(0);
    expect(transitionsTo()).toEqual(['processing', 'failed']);
    const failed = ddbMock.commandCalls(UpdateCommand)[1]?.args[0].input.ExpressionAttributeValues;
    expect(Object.values(failed ?? {})).toContain('PROCESSING_FAILED');
    expect(visibility()).toEqual([0]);
  });

  it('S3 error is retried the same way', async () => {
    jobIsPending();
    s3Mock.on(GetObjectCommand).rejects(new Error('socket hang up'));
    expect(await handleMessage(sqsMessage(jobMessage()), deps)).toBe('retrying');
    expect(deleted()).toBe(0);
  });
});

describe('invalid messages: left for the DLQ, never processed', () => {
  it.each([
    ['not JSON', 'hello'],
    ['wrong shape', { jobId: 'x' }],
    ['another bucket', jobMessage({ bucket: 'someone-elses-bucket' })],
  ])('%s', async (_name, body) => {
    expect(await handleMessage(sqsMessage(body), deps)).toBe('invalid');
    expect(deleted()).toBe(0);
    expect(ddbMock.calls()).toHaveLength(0);
    expect(s3Mock.calls()).toHaveLength(0);
  });
});

describe('heartbeat (7.4)', () => {
  it('extends visibility to 180 s while a job runs', async () => {
    jobIsPending();
    const bytes = new Uint8Array(
      await readFile(new URL('../../../test-fixtures/sample.png', import.meta.url)),
    );
    s3Mock.on(GetObjectCommand).callsFake(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60)); // a "slow" download
      return { Body: { transformToByteArray: async () => bytes } };
    });
    s3Mock.on(PutObjectCommand).resolves({});

    await handleMessage(sqsMessage(jobMessage()), { ...deps, heartbeatMs: 20 });

    expect(visibility().length).toBeGreaterThan(0);
    expect(new Set(visibility())).toEqual(new Set([180]));
  });
});
