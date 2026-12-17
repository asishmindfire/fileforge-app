import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * THE ONE SWITCH (requirement R3): the same code talks to the emulator or to AWS,
 * depending only on whether an endpoint is set.
 *
 *                 locally                       on AWS
 *   endpoint      http://localhost:4566         not set -> real AWS endpoints
 *   credentials   test / test                   not set -> task role / Lambda role, found automatically
 *   path style    on  (host/bucket/key)         off (bucket.s3.region.amazonaws.com/key)
 */
export interface AwsSettings {
  region: string;
  /** AWS_ENDPOINT_URL: where this process reaches the emulator. Unset on AWS. */
  endpoint?: string;
  /** AWS_PUBLIC_ENDPOINT_URL: where the BROWSER reaches the emulator. Only used to sign URLs. */
  publicEndpoint?: string;
}

export interface AwsClients {
  s3: S3Client;
  /** Signs presigned URLs with the address the browser can reach (Appendix E, gotcha #1). */
  s3Presign: S3Client;
  ddb: DynamoDBDocumentClient;
  sqs: SQSClient;
}

/** Reads the settings from the config loaded by each service (or straight from the environment). */
export function awsSettingsFrom(config: {
  AWS_REGION: string;
  AWS_ENDPOINT_URL?: string | undefined;
  AWS_PUBLIC_ENDPOINT_URL?: string | undefined;
}): AwsSettings {
  return {
    region: config.AWS_REGION,
    ...(config.AWS_ENDPOINT_URL ? { endpoint: config.AWS_ENDPOINT_URL } : {}),
    ...(config.AWS_PUBLIC_ENDPOINT_URL ? { publicEndpoint: config.AWS_PUBLIC_ENDPOINT_URL } : {}),
  };
}

/** Options shared by every client. Credentials are only set for the emulator. */
function commonOptions(region: string, endpoint: string | undefined) {
  if (!endpoint) return { region };
  return {
    region,
    endpoint,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  };
}

function createS3(region: string, endpoint: string | undefined): S3Client {
  return new S3Client({
    ...commonOptions(region, endpoint),
    forcePathStyle: Boolean(endpoint),
    // Recent SDK versions add a CRC32 checksum to uploads by default. In a presigned PUT URL that
    // checksum would have to be sent by the browser, which it doesn't do, so the upload fails.
    // Only add checksums when an operation requires them.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}

/** Creates every client once per process. Pass the result to the code that needs it. */
export function createAwsClients(settings: AwsSettings): AwsClients {
  const { region, endpoint } = settings;
  const ddbClient = new DynamoDBClient(commonOptions(region, endpoint));
  return {
    s3: createS3(region, endpoint),
    s3Presign: createS3(region, settings.publicEndpoint ?? endpoint),
    ddb: DynamoDBDocumentClient.from(ddbClient, {
      // Optional Job fields are often undefined; skip them instead of failing.
      marshallOptions: { removeUndefinedValues: true },
    }),
    sqs: new SQSClient(commonOptions(region, endpoint)),
  };
}

/** Presigned URLs live 5 minutes (from the brief). */
export const PRESIGN_EXPIRES_SECONDS = 300;

/**
 * URL the browser uses to PUT the file straight into S3 (requirement R1: the API never touches file bytes).
 * Content-Type is part of the signature: the browser must send exactly the same header.
 */
export function presignUpload(
  s3Presign: S3Client,
  input: { bucket: string; key: string; contentType: string; expiresIn?: number },
): Promise<string> {
  return getSignedUrl(
    s3Presign,
    new PutObjectCommand({ Bucket: input.bucket, Key: input.key, ContentType: input.contentType }),
    {
      expiresIn: input.expiresIn ?? PRESIGN_EXPIRES_SECONDS,
      // By default only `host` is signed, so any Content-Type would be accepted.
      // Signing it means S3 rejects an upload whose Content-Type differs from what the job was created with.
      signableHeaders: new Set(['content-type']),
    },
  );
}

/** URL the browser uses to download an output. `downloadName` makes the browser save it instead of opening it. */
export function presignDownload(
  s3Presign: S3Client,
  input: { bucket: string; key: string; downloadName?: string; expiresIn?: number },
): Promise<string> {
  return getSignedUrl(
    s3Presign,
    new GetObjectCommand({
      Bucket: input.bucket,
      Key: input.key,
      ...(input.downloadName
        ? { ResponseContentDisposition: `attachment; filename="${input.downloadName.replace(/"/g, '')}"` }
        : {}),
    }),
    { expiresIn: input.expiresIn ?? PRESIGN_EXPIRES_SECONDS },
  );
}
