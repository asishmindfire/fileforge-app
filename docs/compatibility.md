# Emulator compatibility notes

Differences between the local emulator (Floci) and real AWS. Add to this file whenever something
behaves strangely locally, straight away, with the date and what you saw.

## Environment

| Tool           | Version                                |
| -------------- | -------------------------------------- |
| Floci          | 2.7.0 (`floci/floci:2.7.0`)            |
| Docker Desktop | 4.31.1 (Engine 26.1.4, Compose 2.27.1) |
| AWS CLI        | 2.44.1                                 |
| Node.js        | 24.11.1                                |
| OS             | Windows 10 Pro (build 19045)           |

## Persistence

_Checked 2026-12-17 (step 3.3)._

- Floci keeps all data **in memory only**.
- Test: created bucket `smoke`, uploaded `sample.png`, listed it, then ran
  `docker compose -f infra/local/docker-compose.yml restart aws`.
  Afterwards `aws s3 ls s3://smoke --profile local` returned `NoSuchBucket`.
- `npm run local:down` + `npm run local:up` also starts empty (the container is recreated).

**What to do:** after any emulator restart (including a PC reboot or a Docker Desktop restart),
run `npm run local:wait` and then `npm run local:deploy` again. If you see `NoSuchBucket`,
`QueueDoesNotExist` or `ResourceNotFoundException` locally, check whether Floci restarted
before debugging the code.

## Docker socket (Lambda containers)

- `infra/local/docker-compose.yml` mounts `/var/run/docker.sock` so Floci can start Lambda containers.
- On Windows, Docker Desktop translates this path.
- Status: **works** (2026-12-23, step 4.9). During `cdklocal deploy`, Floci started CDK's
  `autoDeleteObjects` helper Lambda in its own container and returned its logs.

## Lambda -> emulator networking

_Checked 2026-12-24 (Phase 6, deployed validate Lambda)._

- `AWS_ENDPOINT_URL=http://host.docker.internal:4566` (set by CoreStack for `env=local` only) works
  from inside Floci's Lambda containers: the Lambda read the job from DynamoDB, did HeadObject and a
  ranged GetObject (`Range: bytes=0-15`) on S3, and sent the SQS message.
- Without it, the SDK would use the AWS hostnames, which reach Floci on port 443 and fail
  (see "CDK helper Lambdas" below).

## SQS retries and DLQ (worker)

_Checked 2026-12-24 (Phase 7, worker against Floci)._

- `ChangeMessageVisibility` works: `broken.pdf` came back after 10 s and then 20 s (our backoff),
  not after the queue's 180 s.
- `ApproximateReceiveCount` is returned and counts 1, 2, 3.
- Redrive works like AWS: after the 3rd receive (visibility set to 0), the next receive moved the
  message to `jobs-dlq`. The job row ended `failed` / `PROCESSING_FAILED`.

## CDK helper Lambdas (custom resources)

_Seen 2026-12-23 (step 4.9, first `cdklocal deploy CoreStack`)._

- Deploy failed on `Custom::S3AutoDeleteObjects` with `connect ECONNREFUSED 172.21.0.2:443`.
- `172.21.0.2` is Floci's container IP. CDK's helper Lambdas have no `AWS_ENDPOINT_URL`, so they call
  S3 at its normal AWS address over HTTPS (port 443). Inside Floci's Lambda containers that address
  reaches Floci (likely Floci resolves AWS hostnames to itself; not confirmed in its docs), but Floci
  only listens on 4566, so 443 is refused.
- Affects every CDK feature that adds a helper Lambda. In CoreStack: `autoDeleteObjects` and
  `eventBridgeEnabled` on S3 buckets.

**What we do** (`infra/cdk/lib/core-stack.ts`):

- `autoDeleteObjects` only when `env=aws`. Locally not needed: Floci wipes everything on restart.
- EventBridge notifications are set directly on the CloudFormation bucket
  (`NotificationConfiguration.EventBridgeConfiguration`) instead of `eventBridgeEnabled: true`.
  Same result on AWS, no helper Lambda.
- Rule for later phases: avoid CDK constructs that add custom resources in CoreStack, or enable them
  for `env=aws` only.

## Presigned URLs

_Checked 2026-12-23 (Phase 5, API against Floci)._

- `POST /api/jobs` returns a URL on `localhost:4566` (path-style); `curl -X PUT --upload-file` to it
  works and the object appears in the uploads bucket.
- **Floci does not check the signature.** A PUT with `Content-Type: image/jpeg` to a URL signed for
  `image/png` returned `200`. Real S3 returns `403 SignatureDoesNotMatch`. The signing itself is
  covered by unit tests (`X-Amz-SignedHeaders` contains `content-type`); the real rejection can
  only be seen on AWS (Phase 15).
- Not checked yet: whether Floci rejects an expired URL (wait > 5 min and reuse it).

## Open items

Fill these in as the later phases reach them:

- [ ] Presigned URL host when the API runs in Compose (`AWS_PUBLIC_ENDPOINT_URL`), Phase 9
- [x] Lambda → emulator networking: `http://host.docker.internal:4566` works (see above)
- [ ] CloudWatch alarm evaluation (whether alarms ever change state locally), Phase 9
