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
- Status: **not verified yet.** Check in Phase 7, when the validate Lambda is deployed
  (run `docker ps` during an upload and look for a second container).

## Open items

Fill these in as the later phases reach them:

- [ ] Presigned URL host (browser vs. container endpoint), Phase 5
- [ ] S3 → EventBridge event shape vs. real AWS, Phase 7
- [ ] Lambda → emulator networking (which endpoint the function must use), Phase 7
- [ ] CloudWatch alarm evaluation (whether alarms ever change state locally), Phase 9
