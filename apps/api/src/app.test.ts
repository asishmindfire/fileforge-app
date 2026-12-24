import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createAwsClients, createJobsRepo, createLogger, type Job } from '@fileforge/shared';
import { createApp } from './app.js';

// supertest calls the app directly (no port). DynamoDB and SQS are mocked with aws-sdk-client-mock;
// presigning is real, because it's only local computation (no network).

const JOB_ID = '3f2a1c9e-8b7d-4e6f-9a01-23456789abcd';
const NOW = new Date('2026-12-23T10:00:00.000Z');
const API_KEY = 'test-key';

const ddbMock = mockClient(DynamoDBDocumentClient);
const sqsMock = mockClient(SQSClient);

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));
const { s3Presign } = createAwsClients({ region: 'us-east-1', endpoint: 'http://localhost:4566' });

const app = createApp({
  config: {
    UPLOADS_BUCKET: 'uploads-bucket',
    OUTPUTS_BUCKET: 'outputs-bucket',
    JOBS_QUEUE_URL: 'http://localhost:4566/000000000000/jobs',
    MAX_UPLOAD_BYTES: 1000,
    API_KEY,
  },
  logger: createLogger('api-test', { level: 'silent' }),
  repo: createJobsRepo(ddb, 'Jobs', () => NOW),
  s3Presign,
  sqs: new SQSClient({ region: 'us-east-1' }),
  newJobId: () => JOB_ID,
  now: () => NOW,
});

function job(overrides: Partial<Job> = {}): Job {
  return {
    jobId: JOB_ID,
    fileName: 'photo.png',
    contentType: 'image/png',
    size: 500,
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

const conditionFailed = () =>
  new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });

beforeEach(() => {
  ddbMock.reset();
  sqsMock.reset();
});

describe('health and errors', () => {
  it.each(['/health', '/api/health'])('GET %s -> 200 without touching AWS', async (path) => {
    const res = await request(app).get(path).expect(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it('sets a request id, and reuses a valid incoming one', async () => {
    const generated = await request(app).get('/health');
    expect(generated.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const reused = await request(app).get('/health').set('x-request-id', 'abc-123');
    expect(reused.headers['x-request-id']).toBe('abc-123');
  });

  it('sends security headers and hides Express', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('unknown route -> 404 in the standard error shape', async () => {
    const res = await request(app).get('/api/nope').expect(404);
    expect(res.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Route GET /api/nope not found' } });
  });

  it('AWS failure -> 500 without internal details', async () => {
    ddbMock.on(GetCommand).rejects(new Error('secret internal detail'));
    const res = await request(app).get(`/api/jobs/${JOB_ID}`).expect(500);
    expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  });
});

describe('POST /api/jobs', () => {
  const post = (body: unknown, key: string | null = API_KEY) => {
    const req = request(app).post('/api/jobs');
    if (key) req.set('x-api-key', key);
    return req.send(body as object);
  };
  const valid = { fileName: 'photo.png', contentType: 'image/png', size: 500 };

  it('creates a pending job and returns a presigned PUT URL', async () => {
    ddbMock.on(PutCommand).resolves({});

    const res = await post(valid).expect(201);

    expect(res.body).toMatchObject({ jobId: JOB_ID, key: `uploads/${JOB_ID}/photo.png`, expiresIn: 300 });
    const url = new URL(res.body.uploadUrl as string);
    expect(url.host).toBe('localhost:4566');
    expect(url.pathname).toBe(`/uploads-bucket/uploads/${JOB_ID}/photo.png`);
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain('content-type');

    const put = ddbMock.commandCalls(PutCommand)[0]?.args[0].input;
    expect(put?.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(put?.Item).toMatchObject({ status: 'pending', kind: 'image', size: 500 });
  });

  it('sanitizes the file name in the key', async () => {
    ddbMock.on(PutCommand).resolves({});
    const res = await post({ ...valid, fileName: '../my photo.png' }).expect(201);
    expect(res.body.key).toBe(`uploads/${JOB_ID}/my_photo.png`);
  });

  it.each([
    [null, 401, 'UNAUTHORIZED'],
    ['wrong-key', 401, 'UNAUTHORIZED'],
  ])('API key %s -> %i', async (key, status, code) => {
    const res = await post(valid, key).expect(status);
    expect(res.body.error.code).toBe(code);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it.each([
    [{ fileName: 'a.png' }, 'VALIDATION_ERROR'],
    [{ ...valid, size: 'big' }, 'VALIDATION_ERROR'],
    [{ ...valid, fileName: 'a.gif', contentType: 'image/gif' }, 'INVALID_FILE_TYPE'],
    [{ ...valid, fileName: 'a.pdf' }, 'INVALID_FILE_TYPE'], // extension doesn't match the type
    [{ ...valid, size: 0 }, 'EMPTY_FILE'],
    [{ ...valid, size: 1001 }, 'FILE_TOO_LARGE'],
  ])('rejects %o with 400 %s', async (body, code) => {
    const res = await post(body).expect(400);
    expect(res.body.error.code).toBe(code);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it('rejects broken JSON and big bodies', async () => {
    const broken = await request(app)
      .post('/api/jobs')
      .set('x-api-key', API_KEY)
      .set('content-type', 'application/json')
      .send('{"fileName":');
    expect(broken.status).toBe(400);
    expect(broken.body.error.code).toBe('INVALID_JSON');

    const big = await post({ ...valid, fileName: 'x'.repeat(20_000) });
    expect(big.status).toBe(413);
  });
});

describe('GET /api/jobs', () => {
  it('lists newest first with a cursor', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [job()], LastEvaluatedKey: { pk: 'a', sk: 'b' } });

    const res = await request(app).get('/api/jobs?limit=5').expect(200);

    expect(res.body.items).toHaveLength(1);
    expect(res.body.nextCursor).toEqual(expect.any(String));
    expect(ddbMock.commandCalls(QueryCommand)[0]?.args[0].input).toMatchObject({
      IndexName: 'gsi1',
      ScanIndexForward: false,
      Limit: 5,
    });
  });

  it('defaults to 20', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    await request(app).get('/api/jobs').expect(200);
    expect(ddbMock.commandCalls(QueryCommand)[0]?.args[0].input.Limit).toBe(20);
  });

  it.each([
    ['?limit=500', 'VALIDATION_ERROR'],
    ['?limit=abc', 'VALIDATION_ERROR'],
    ['?cursor=not-a-cursor', 'INVALID_CURSOR'],
  ])('%s -> 400 %s', async (query, code) => {
    const res = await request(app).get(`/api/jobs${query}`).expect(400);
    expect(res.body.error.code).toBe(code);
  });
});

describe('GET /api/jobs/:jobId', () => {
  it('returns the job', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { pk: 'x', sk: 'META', ...job() } });
    const res = await request(app).get(`/api/jobs/${JOB_ID}`).expect(200);
    expect(res.body).toMatchObject({ jobId: JOB_ID, status: 'pending' });
    expect(res.body).not.toHaveProperty('pk');
  });

  it('404 when missing, 400 when the id is not a UUID', async () => {
    ddbMock.on(GetCommand).resolves({});
    expect((await request(app).get(`/api/jobs/${JOB_ID}`).expect(404)).body.error.code).toBe('JOB_NOT_FOUND');
    expect((await request(app).get('/api/jobs/123').expect(400)).body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('GET /api/jobs/:jobId/download', () => {
  it('completed: presigned GET that downloads as a file', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: job({ status: 'completed', outputKey: `outputs/${JOB_ID}/thumbnail.png` }),
    });

    const res = await request(app).get(`/api/jobs/${JOB_ID}/download`).expect(200);

    const url = new URL(res.body.url as string);
    expect(url.pathname).toBe(`/outputs-bucket/outputs/${JOB_ID}/thumbnail.png`);
    expect(url.searchParams.get('response-content-disposition')).toBe(
      'attachment; filename="photo-thumbnail.png"',
    );
  });

  it('not completed -> 409', async () => {
    ddbMock.on(GetCommand).resolves({ Item: job({ status: 'processing' }) });
    const res = await request(app).get(`/api/jobs/${JOB_ID}/download`).expect(409);
    expect(res.body.error.code).toBe('JOB_NOT_COMPLETED');
  });
});

describe('POST /api/jobs/:jobId/retry', () => {
  const retry = () => request(app).post(`/api/jobs/${JOB_ID}/retry`).set('x-api-key', API_KEY);

  it('failed -> pending, attempt + 1, queued again', async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: job({ status: 'pending', attempt: 2 }) });
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'm-1' });

    const res = await retry().expect(202);

    expect(res.body).toMatchObject({ status: 'pending', attempt: 2 });
    const update = ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input;
    expect(update?.ExpressionAttributeValues?.[':from0']).toBe('failed'); // only from failed
    expect(update?.UpdateExpression).toContain('#attempt = #attempt + :one');
    expect(update?.UpdateExpression).toContain('REMOVE');

    const sent = sqsMock.commandCalls(SendMessageCommand)[0]?.args[0].input;
    expect(JSON.parse(sent?.MessageBody ?? '')).toEqual({
      jobId: JOB_ID,
      bucket: 'uploads-bucket',
      key: `uploads/${JOB_ID}/photo.png`,
      kind: 'image',
      attempt: 2,
    });
  });

  it('job not failed -> 409, nothing queued', async () => {
    ddbMock.on(UpdateCommand).rejects(conditionFailed());
    ddbMock.on(GetCommand).resolves({ Item: job({ status: 'completed' }) });

    const res = await retry().expect(409);

    expect(res.body.error.code).toBe('JOB_NOT_FAILED');
    expect(sqsMock.calls()).toHaveLength(0);
  });

  it('job missing -> 404', async () => {
    ddbMock.on(UpdateCommand).rejects(conditionFailed());
    ddbMock.on(GetCommand).resolves({});
    expect((await retry().expect(404)).body.error.code).toBe('JOB_NOT_FOUND');
  });

  it('queue down -> 500, and the job goes back to failed', async () => {
    ddbMock
      .on(UpdateCommand)
      .resolvesOnce({ Attributes: job({ status: 'pending', attempt: 2 }) })
      .resolves({ Attributes: job({ status: 'failed', attempt: 2 }) });
    sqsMock.on(SendMessageCommand).rejects(new Error('SQS unavailable'));

    await retry().expect(500);

    const rollback = ddbMock.commandCalls(UpdateCommand)[1]?.args[0].input;
    expect(rollback?.ExpressionAttributeValues).toMatchObject({ ':to': 'failed', ':expectedAttempt': 2 });
  });

  it('needs the API key', async () => {
    await request(app).post(`/api/jobs/${JOB_ID}/retry`).expect(401);
    expect(ddbMock.calls()).toHaveLength(0);
  });
});
