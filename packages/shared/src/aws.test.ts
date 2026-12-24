import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { awsSettingsFrom, createAwsClients, presignDownload, presignUpload, sendJobMessage } from './aws.js';

// Presigning happens locally (no network), so these tests run without an emulator.

describe('AWS client switch', () => {
  it('locally: path-style URLs on the PUBLIC endpoint', async () => {
    const clients = createAwsClients(
      awsSettingsFrom({
        AWS_REGION: 'us-east-1',
        AWS_ENDPOINT_URL: 'http://aws:4566', // how the API container reaches Floci
        AWS_PUBLIC_ENDPOINT_URL: 'http://localhost:4566', // how the browser reaches Floci
      }),
    );
    const url = new URL(
      await presignUpload(clients.s3Presign, {
        bucket: 'uploads',
        key: 'uploads/1/a.png',
        contentType: 'image/png',
      }),
    );
    expect(url.host).toBe('localhost:4566');
    expect(url.pathname).toBe('/uploads/uploads/1/a.png');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain('content-type');
    // No checksum parameters: the browser couldn't send a matching header.
    expect([...url.searchParams.keys()].some((k) => k.toLowerCase().includes('checksum'))).toBe(false);
  });

  it('on AWS: virtual-hosted URLs on the real S3 endpoint', async () => {
    process.env.AWS_ACCESS_KEY_ID ??= 'AKIAEXAMPLE'; // signing needs some credentials, even in a test
    process.env.AWS_SECRET_ACCESS_KEY ??= 'example';
    const clients = createAwsClients(awsSettingsFrom({ AWS_REGION: 'eu-west-1' }));
    const url = new URL(
      await presignDownload(clients.s3Presign, {
        bucket: 'outputs',
        key: 'outputs/1/thumbnail.png',
        downloadName: 'thumbnail.png',
      }),
    );
    expect(url.host).toBe('outputs.s3.eu-west-1.amazonaws.com');
    expect(url.pathname).toBe('/outputs/1/thumbnail.png');
    expect(url.searchParams.get('response-content-disposition')).toBe('attachment; filename="thumbnail.png"');
  });
});

describe('sendJobMessage', () => {
  const JOB_ID = '3f2a1c9e-8b7d-4e6f-9a01-23456789abcd';
  const sqsMock = mockClient(SQSClient);
  const sqs = new SQSClient({ region: 'us-east-1' });

  it('sends the checked message with jobId as an attribute', async () => {
    sqsMock.reset();
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'm-1' });
    const message = {
      jobId: JOB_ID,
      bucket: 'b',
      key: `uploads/${JOB_ID}/a.png`,
      kind: 'image',
      attempt: 1,
    } as const;

    expect(await sendJobMessage(sqs, 'http://queue', message)).toBe('m-1');
    const input = sqsMock.commandCalls(SendMessageCommand)[0]?.args[0].input;
    expect(JSON.parse(input?.MessageBody ?? '')).toEqual(message);
    expect(input?.MessageAttributes?.jobId?.StringValue).toBe(JOB_ID);
  });

  it('refuses an invalid message before sending', async () => {
    sqsMock.reset();
    await expect(
      sendJobMessage(sqs, 'http://queue', {
        jobId: 'nope',
        bucket: 'b',
        key: 'k',
        kind: 'image',
        attempt: 1,
      }),
    ).rejects.toThrow();
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });
});
