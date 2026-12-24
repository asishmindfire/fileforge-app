import { readFile } from 'node:fs/promises';
import { DynamoDBClient, ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { createJobsRepo, createLogger, type Job } from '@fileforge/shared';
import { decodeS3Key } from './event.js';
import { processUploadEvent, type ValidateDeps } from './process.js';

const JOB_ID = '3f2a1c9e-8b7d-4e6f-9a01-23456789abcd';
const KEY = `uploads/${JOB_ID}/photo.png`;
const NOW = new Date('2026-12-24T10:00:00.000Z');

/** The event Floci sent in step 4.0, with our bucket and key. */
function objectCreatedEvent(key = KEY) {
  return {
    version: '0',
    id: '1eb16818-096c-46cc-90d9-e9f0cacb7592',
    source: 'aws.s3',
    'detail-type': 'Object Created',
    account: '000000000000',
    time: '2026-12-17T15:08:01Z',
    region: 'us-east-1',
    resources: ['arn:aws:s3:::uploads-bucket'],
    detail: {
      version: '0',
      bucket: { name: 'uploads-bucket' },
      object: { key, size: 107695, etag: 'a06dc93a8f8bf05832fc85f153016643' },
      'request-id': 'aad4e1a1-f5e7-4e3f-9a7e-4a47f3fc328c',
      requester: 'aws:emulator',
      'source-ip-address': '127.0.0.1',
      reason: 'PutObject',
    },
  };
}

function job(overrides: Partial<Job> = {}): Job {
  return {
    jobId: JOB_ID,
    fileName: 'photo.png',
    contentType: 'image/png',
    size: 107695,
    kind: 'image',
    uploadKey: KEY,
    status: 'pending',
    attempt: 1,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    expiresAt: 0,
    ...overrides,
  };
}

/** First 16 bytes of a file in test-fixtures/, like the Lambda's ranged GetObject returns. */
async function firstBytes(name: string): Promise<Uint8Array> {
  const buf = await readFile(new URL(`../../../test-fixtures/${name}`, import.meta.url));
  return new Uint8Array(buf.subarray(0, 16));
}

const ddbMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);
const sqsMock = mockClient(SQSClient);

const deps: ValidateDeps = {
  config: { JOBS_QUEUE_URL: 'http://localhost:4566/000000000000/jobs', MAX_UPLOAD_BYTES: 20 * 1024 * 1024 },
  logger: createLogger('lambda-test', { level: 'silent' }),
  repo: createJobsRepo(
    DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' })),
    'Jobs',
    () => NOW,
  ),
  s3: new S3Client({ region: 'us-east-1' }),
  sqs: new SQSClient({ region: 'us-east-1' }),
  now: () => NOW,
};

/** Sets up S3 to answer like Floci does for an uploaded file. */
async function uploaded(fixture: string, size: number, contentType = 'image/png') {
  const bytes = await firstBytes(fixture);
  s3Mock.on(HeadObjectCommand).resolves({ ContentLength: size, ContentType: contentType });
  s3Mock.on(GetObjectCommand).resolves({ Body: { transformToByteArray: async () => bytes } as never });
}

const run = (key?: string) => processUploadEvent(objectCreatedEvent(key).detail, deps);
const updates = () => ddbMock.commandCalls(UpdateCommand).map((c) => c.args[0].input);

beforeEach(() => {
  ddbMock.reset();
  s3Mock.reset();
  sqsMock.reset();
});

describe('valid file', () => {
  it('sample.png: validated, marked queued, message sent', async () => {
    ddbMock.on(GetCommand).resolves({ Item: job() });
    ddbMock.on(UpdateCommand).resolves({ Attributes: job({ queuedAt: NOW.toISOString() }) });
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'm-1' });
    await uploaded('sample.png', 107695);

    expect(await run()).toBe('enqueued');

    // Only the first 16 bytes were read.
    expect(s3Mock.commandCalls(GetObjectCommand)[0]?.args[0].input.Range).toBe('bytes=0-15');
    // queuedAt set while still pending, before sending.
    expect(updates()[0]?.UpdateExpression).toBe('SET #queuedAt = :now, #updatedAt = :now');
    const sent = sqsMock.commandCalls(SendMessageCommand)[0]?.args[0].input;
    expect(JSON.parse(sent?.MessageBody ?? '')).toEqual({
      jobId: JOB_ID,
      bucket: 'uploads-bucket',
      key: KEY,
      kind: 'image',
      attempt: 1,
    });
    expect(sent?.MessageAttributes?.jobId?.StringValue).toBe(JOB_ID);
  });

  it('sample.pdf is queued as kind pdf', async () => {
    const pdfKey = `uploads/${JOB_ID}/doc.pdf`;
    ddbMock.on(GetCommand).resolves({
      Item: job({ uploadKey: pdfKey, fileName: 'doc.pdf', contentType: 'application/pdf', kind: 'pdf' }),
    });
    ddbMock.on(UpdateCommand).resolves({ Attributes: job() });
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'm-2' });
    await uploaded('sample.pdf', 1432, 'application/pdf');

    expect(await run(pdfKey)).toBe('enqueued');
    expect(
      JSON.parse(sqsMock.commandCalls(SendMessageCommand)[0]?.args[0].input.MessageBody ?? '').kind,
    ).toBe('pdf');
  });
});

describe('invalid file: job failed, nothing queued', () => {
  it.each([
    ['fake.png', 50, 'image/png', 'INVALID_FILE_TYPE'], // text file named .png
    ['sample.pdf', 1432, 'image/png', 'INVALID_FILE_TYPE'], // real PDF declared as PNG
    ['sample.png', 107695, 'image/jpeg', 'INVALID_FILE_TYPE'], // uploaded with another Content-Type
    ['sample.png', 0, 'image/png', 'EMPTY_FILE'],
    ['sample.png', 21 * 1024 * 1024, 'image/png', 'FILE_TOO_LARGE'],
  ])('%s (%i bytes, %s) -> %s', async (fixture, size, uploadedAs, errorCode) => {
    ddbMock.on(GetCommand).resolves({ Item: job() });
    ddbMock.on(UpdateCommand).resolves({ Attributes: job({ status: 'failed' }) });
    await uploaded(fixture, size, uploadedAs);

    expect(await run()).toBe('rejected');

    const update = updates()[0];
    expect(update?.ExpressionAttributeValues).toMatchObject({ ':to': 'failed', ':expectedAttempt': 1 });
    expect(Object.values(update?.ExpressionAttributeValues ?? {})).toContain(errorCode);
    expect(sqsMock.calls()).toHaveLength(0);
  });

  it('too large or empty: no need to download any bytes', async () => {
    ddbMock.on(GetCommand).resolves({ Item: job() });
    ddbMock.on(UpdateCommand).resolves({ Attributes: job({ status: 'failed' }) });
    await uploaded('sample.png', 0);

    await run();
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
  });
});

describe('nothing to do: return without throwing (no pointless retries)', () => {
  it.each([['uploads/not-a-uuid/a.png'], ['somewhere/else.png'], [`uploads/${JOB_ID}/nested/a.png`]])(
    'key %s is ignored',
    async (key) => {
      expect(await run(key)).toBe('ignored');
      expect(ddbMock.calls()).toHaveLength(0);
    },
  );

  it('unexpected event shape is ignored', async () => {
    expect(await processUploadEvent({ bucket: {} }, deps)).toBe('ignored');
  });

  it('no job for the upload is ignored', async () => {
    ddbMock.on(GetCommand).resolves({});
    expect(await run()).toBe('ignored');
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it('object already deleted is ignored', async () => {
    ddbMock.on(GetCommand).resolves({ Item: job() });
    s3Mock.on(HeadObjectCommand).rejects(Object.assign(new Error('Not Found'), { name: 'NotFound' }));
    expect(await run()).toBe('ignored');
  });
});

describe('duplicate events (6.7)', () => {
  it.each([
    [{ status: 'processing' as const }],
    [{ status: 'completed' as const }],
    [{ queuedAt: '2026-12-24T09:59:00.000Z' }], // still pending, but already queued
  ])('job %o: skipped without touching S3 or SQS', async (overrides) => {
    ddbMock.on(GetCommand).resolves({ Item: job(overrides) });

    expect(await run()).toBe('duplicate');
    expect(s3Mock.calls()).toHaveLength(0);
    expect(sqsMock.calls()).toHaveLength(0);
  });

  it('two events at the same time: the one that loses the queuedAt claim sends nothing', async () => {
    ddbMock.on(GetCommand).resolves({ Item: job() });
    ddbMock
      .on(UpdateCommand)
      .rejects(new ConditionalCheckFailedException({ message: 'failed', $metadata: {} }));
    await uploaded('sample.png', 107695);

    expect(await run()).toBe('duplicate');
    expect(sqsMock.calls()).toHaveLength(0);
  });
});

describe('AWS errors throw, so EventBridge retries (6.8)', () => {
  it('DynamoDB down', async () => {
    ddbMock.on(GetCommand).rejects(new Error('ThrottlingException'));
    await expect(run()).rejects.toThrow('ThrottlingException');
  });

  it('S3 down', async () => {
    ddbMock.on(GetCommand).resolves({ Item: job() });
    s3Mock.on(HeadObjectCommand).rejects(new Error('socket hang up'));
    await expect(run()).rejects.toThrow('socket hang up');
  });

  it('SQS down: queuedAt is cleared again so the retry can queue it', async () => {
    ddbMock.on(GetCommand).resolves({ Item: job() });
    ddbMock.on(UpdateCommand).resolves({ Attributes: job() });
    sqsMock.on(SendMessageCommand).rejects(new Error('SQS unavailable'));
    await uploaded('sample.png', 107695);

    await expect(run()).rejects.toThrow('SQS unavailable');
    expect(updates().map((u) => u?.UpdateExpression)).toEqual([
      'SET #queuedAt = :now, #updatedAt = :now',
      'REMOVE #queuedAt',
    ]);
  });
});

describe('decodeS3Key', () => {
  it.each([
    ['uploads/x/my+photo.png', 'uploads/x/my photo.png'],
    ['uploads/x/a%2Bb.png', 'uploads/x/a+b.png'],
    ['uploads/x/caf%C3%A9.png', 'uploads/x/café.png'],
  ])('%s -> %s', (raw, decoded) => {
    expect(decodeS3Key(raw)).toBe(decoded);
  });
});
