# FileForge — Implementation Plan

A file-processing platform: the browser uploads a PDF/PNG/JPG straight to S3, and an event-driven pipeline processes it (thumbnail for images, page count + metadata for PDFs). A dashboard shows job status and lets the user download the output or retry a failed job.

The plan is split into **phases**. Each phase has numbered steps with checkboxes and a **Done when** check. Phases 0–9 can be built and tested locally. Phases 10–15 need AWS.

---

## How to work through this plan

**You write the code yourself.** The goal is to understand every hop of the flow, not just to have it working. Claude does not write the code; it explains concepts, answers questions and reviews your code when you ask.

Every phase from Phase 2 onwards has the same shape:

1. **Learn first:** the concepts and docs to read before coding. Spend 15–30 minutes here; it saves hours later.
2. **Steps:** *what* to build and *why*. Code snippets in steps are **hints**, not copy-paste answers. Write your own version, then compare.
3. **Check it yourself:** commands you run by hand to see that the piece works, before moving on.
4. **Done when:** the condition to tick the phase off.

**Working rhythm for each step**

- Read the step and say in one sentence what it does and why it's needed. If you can't, ask before coding.
- Write the smallest version that works, run it, and look at the result (logs, emulator contents, HTTP response).
- Write the test for it (where the step asks for one).
- Commit with a clear message, for example `feat(shared): add job status rules`.
- Tick the checkbox in this file.

**Getting help from Claude**

| You want | Ask like this |
|---|---|
| Understand a concept | "Explain SQS visibility timeout simply, with an example from this project" |
| Get unstuck | "Here's my code and the error. Give me a hint, not the full solution" |
| A review | "Review `packages/shared/src/status.ts` against step 2.4" |
| Check a whole phase | "Check whether Phase 2's 'Done when' is met" |

**Rules for yourself**

- Run things by hand before automating them. A helper script (for example `local:deploy` or `e2e.ts`) is written only **after** you have run its commands manually and understood them.
- When something behaves strangely on the emulator, write it in `docs/compatibility.md` straight away.
- Keep a short `docs/learning-notes.md`: one or two lines per concept you learned. It's useful for your SOD/EOD updates and for the final write-up.

---

## Table of contents

1. [Goals and acceptance criteria](#1-goals-and-acceptance-criteria)
2. [Key design decisions](#2-key-design-decisions)
3. [Repository layout](#3-repository-layout)
4. [Phase 0 — Prerequisites and cost guardrails](#phase-0--prerequisites-and-cost-guardrails)
5. [Phase 1 — Monorepo scaffold](#phase-1--monorepo-scaffold)
6. [Phase 2 — Shared package](#phase-2--shared-package-packagesshared)
7. [Phase 3 — Local emulator (Floci)](#phase-3--local-emulator-floci)
8. [Phase 4 — CDK core stack (runs locally and on AWS)](#phase-4--cdk-core-stack-runs-locally-and-on-aws)
9. [Phase 5 — API service](#phase-5--api-service-appsapi)
10. [Phase 6 — Lambda (validate and enqueue)](#phase-6--lambda-validate-and-enqueue-appslambda-validate)
11. [Phase 7 — Worker service](#phase-7--worker-service-appsworker)
12. [Phase 8 — React dashboard](#phase-8--react-dashboard-appsweb)
13. [Phase 9 — Local end-to-end with Docker Compose](#phase-9--local-end-to-end-with-docker-compose)
14. [Phase 10 — CDK: network stack](#phase-10--cdk-network-stack-aws-only)
15. [Phase 11 — CDK: ECR and container images](#phase-11--cdk-ecr-and-container-images)
16. [Phase 12 — CDK: ECS services, ALB, Secrets](#phase-12--cdk-ecs-services-alb-secrets)
17. [Phase 13 — CDK: CloudFront and web hosting](#phase-13--cdk-cloudfront-and-web-hosting)
18. [Phase 14 — Observability: logs, alarms, tracing](#phase-14--observability-logs-alarms-tracing)
19. [Phase 15 — AWS end-to-end verification and teardown](#phase-15--aws-end-to-end-verification-and-teardown)
20. [Phase 16 — CI (optional but recommended)](#phase-16--ci-optional-but-recommended)
21. [Phase 17 — Documentation](#phase-17--documentation)
22. [Appendix A — Data model](#appendix-a--data-model)
23. [Appendix B — API contract](#appendix-b--api-contract)
24. [Appendix C — Environment variables](#appendix-c--environment-variables)
25. [Appendix D — IAM permission matrix](#appendix-d--iam-permission-matrix)
26. [Appendix E — Known gotchas](#appendix-e--known-gotchas)
27. [Appendix F — Cost estimate](#appendix-f--cost-estimate)

---

## 1. Goals and acceptance criteria

### Functional

- Upload a PDF, PNG or JPG from the dashboard.
- Images get a thumbnail (for example 256 px wide, PNG or WebP).
- PDFs get page count plus metadata (title, author, creator, producer, creation and modification dates) saved as JSON.
- The dashboard lists jobs with status `pending → processing → completed | failed`.
- The user can download the output and retry a failed job.

### Non-functional (hard requirements)

| # | Requirement | How it is met |
|---|---|---|
| R1 | Browser uploads straight to S3; the API never handles file bytes | Presigned PUT URL from the API, valid for 5 minutes |
| R2 | Event-driven and async, with retries and a DLQ | S3 → EventBridge → Lambda → SQS (maxReceiveCount 3) → DLQ |
| R3 | Same code runs locally and on AWS; only env vars change | One AWS client factory that switches on `AWS_ENDPOINT_URL` |
| R4 | All resources in CDK; `cdk destroy` removes everything | `RemovalPolicy.DESTROY`, `autoDeleteObjects`, `emptyOnDelete` on ECR |

### Definition of done

- [ ] Upload, processing and download work **locally** (Floci + Docker Compose).
- [ ] Upload, processing and download work **on AWS** (CloudFront URL).
- [ ] A broken file ends up in the **DLQ** and triggers a **CloudWatch alarm**.
- [ ] One job can be traced end to end by **`jobId`** in CloudWatch Logs Insights (API → Lambda → worker).
- [ ] `cdk destroy` leaves no billable resources behind.

---

## 2. Key design decisions

Settle these before writing code; the rest of the plan assumes them.

| Topic | Decision | Why |
|---|---|---|
| Repo shape | npm workspaces monorepo | Shared types and AWS client code across API, worker and Lambda |
| API framework | **Express 5** + `zod` for request validation + `pino-http` for logs | Familiar and widely used; Express 5 passes errors from async handlers to the error middleware automatically |
| jobId | UUID v4 generated by the API **before** upload | The S3 key carries the jobId, so every later step knows it without a lookup |
| S3 key layout | `uploads/<jobId>/<sanitized-filename>` and `outputs/<jobId>/<artifact>` | Lambda reads jobId from the key; outputs are deterministic, which keeps the worker idempotent |
| Buckets | `uploads` (raw files), `outputs` (processed), `web` (React build) | Separate lifecycle and IAM per bucket |
| Status rules | Conditional DynamoDB updates with an allowed-previous-status list | A status cannot go backwards (Appendix A) |
| Retry | `POST /api/jobs/:id/retry` moves `failed → pending`, increments `attempt`, and sends a new SQS message | No re-upload needed; the API needs `sqs:SendMessage` |
| Validation split | **Lambda** checks cheap things (size, extension, magic bytes). **Worker** does real parsing | A renamed or corrupt file passes the Lambda, fails in the worker 3 times, and lands in the DLQ. This is the "broken file" test. |
| Lambda rejects | Wrong type or too large → job marked `failed` with a reason, **not** enqueued | Bad input never reaches the queue |
| Worker failure | Don't delete the message; on the 3rd receive (`ApproximateReceiveCount >= 3`) also mark the job `failed` | SQS moves the message to the DLQ; the dashboard shows `failed` and retry works |
| Local provisioning | Same CDK **CoreStack** deployed to Floci with `cdklocal` | One source of truth; no separate setup script to drift |
| CDK stacks | `Core` (local + AWS), `Network`, `Ecr`, `Services`, `Edge`, `Observability` (AWS only) | Local deploy only needs Core; ECR must exist before images are pushed |
| Logging | `pino` JSON with a child logger per job: `logger.child({ jobId })` | Every line carries `jobId` |
| Fargate size | 0.25 vCPU / 512 MiB for both services, 1 task each | Cheapest option; raise the worker to 1 GiB if `sharp` runs out of memory |
| Network egress | Private isolated subnets + VPC endpoints, no NAT | Default from the brief |

---

## 3. Repository layout

```
fileforge/
├─ package.json                # npm workspaces root
├─ tsconfig.base.json
├─ .env.example                # local env vars (no secrets committed)
├─ apps/
│  ├─ web/                     # React + Vite + TS
│  ├─ api/                     # Express API (ECS service)
│  ├─ worker/                  # SQS poller (ECS service)
│  └─ lambda-validate/         # EventBridge → validate → SQS
├─ packages/
│  └─ shared/                  # types, status rules, AWS client factory, logger, config
├─ infra/
│  ├─ cdk/                     # CDK v2 app (bin/, lib/stacks/*)
│  └─ local/
│     └─ docker-compose.yml    # Floci + api + worker + web
├─ scripts/                    # cross-platform Node scripts (tsx): deploy-local, push-images, e2e
├─ test-fixtures/              # sample.png, sample.jpg, sample.pdf, broken.pdf, fake.png
└─ docs/
   ├─ compatibility.md         # emulator gaps
   ├─ runbook.md               # deploy / verify / destroy
   └─ architecture.md
```

> **Windows note:** write helper scripts as Node/TypeScript (`tsx scripts/*.ts`) rather than bash so they run in PowerShell, Git Bash and CI the same way.

---

## Phase 0 — Prerequisites and cost guardrails

Do these **one at a time**. After each install, run its check command and confirm the output before moving on. Open a **new** PowerShell window after each install so the `PATH` change is picked up.

Part A: local tools (needed now)

- [ ] **0.1 Git.** Install from git-scm.com (or check what you have).
  - Check: `git --version` (2.x is fine).
  - Then set your identity once: `git config --global user.name "<your name>"` and `git config --global user.email "<your email>"`.
- [ ] **0.2 Node.js LTS.** Install from nodejs.org (22.x or 24.x). npm comes with it.
  - Check: `node -v` (v22.12+ or v24.x) and `npm -v`.
  - Learn: what `npm`, `npx` and `package.json` are.
- [ ] **0.3 Docker Desktop.** Install, start it, and wait until it says "Engine running". On Windows it uses WSL 2.
  - Check: `docker --version`, then `docker run --rm hello-world` (prints "Hello from Docker!").
  - Learn: image vs container; `docker ps`, `docker logs`.
- [ ] **0.4 AWS CLI v2.** Install the Windows MSI from the AWS CLI docs.
  - Check: `aws --version` (must start with `aws-cli/2.`).
- [ ] **0.5 AWS CLI profile for the emulator.** No Python or `awslocal` needed. Run once:
  ```powershell
  aws configure set aws_access_key_id test --profile local
  - Set aws_access_key_id = test
  aws configure set aws_secret_access_key test --profile local
  - Set aws_secret_access_key = test 
  aws configure set region us-east-1 --profile local
  - Set region = us-east-1
  aws configure set endpoint_url http://localhost:4566 --profile local
  - Set endpoint_url = http://localhost:4566
  ```
  - Check: `aws configure list --profile local` shows the values. (It can only talk to the emulator once Floci runs in Phase 3.)
  - Rule: `aws <command> --profile local` → emulator; `aws <command>` with no flag → real AWS. Every local CLI command in this plan uses `--profile local`.
- [ ] **0.6 cdklocal.** `npm i -g aws-cdk-local`.
  - Check: `cdklocal --version` (it may say it can't find `aws-cdk` until Phase 1 adds it to the project; that's fine).
  - Note: `cdk` itself is installed **inside the project** in step 1.9, and you run it as `npx cdk`. No global install.
- [ ] **0.7 Editor.** VS Code extensions: ESLint, Prettier, Docker, EditorConfig.

Part B: AWS account (needed before Phase 10; can be done later)

- [ ] **0.8 Sandbox account and profile.** Get access to an AWS **sandbox** account (ask your lead which one). Configure a named profile, for example `aws configure sso --profile sandbox` (or access keys with `aws configure --profile sandbox`).
  - Check: `aws sts get-caller-identity --profile sandbox` shows the sandbox account ID.
- [ ] **0.9 Budget alert, before any deploy.** AWS console → Billing → Budgets → monthly cost budget (for example $10) with email alerts at 50%, 80% and 100%. Create it by hand, not in CDK, so `cdk destroy` doesn't remove it.
  - Check: the budget is listed in the console.
- [ ] **0.10 Region.** Pick one (for example `us-east-1`) and use it everywhere: `aws configure set region us-east-1 --profile sandbox`.
- [ ] **0.11 CDK bootstrap** (after Phase 1, because it needs `cdk` from the project): from `infra/cdk`, run `npx cdk bootstrap aws://<account-id>/<region> --profile sandbox`.
  - Learn: bootstrap creates a `CDKToolkit` stack (an S3 bucket and roles CDK uses to deploy).
  - Check: CloudFormation console shows `CDKToolkit` in `CREATE_COMPLETE`.

**Done when:** Part A: every check command works. Part B (before Phase 10): `aws sts get-caller-identity --profile sandbox` works, the budget exists, and `CDKToolkit` is `CREATE_COMPLETE`.

---

## Phase 1 — Monorepo scaffold

You build the project skeleton yourself, **one step at a time**. Each step ends with a check; don't start the next step until the check passes.

**Learn first:** npm workspaces (one repo, several packages sharing `node_modules`); `tsconfig.json` and `extends`; ES modules (`"type": "module"`, `import`/`export`).

> **About the existing files.** Claude already created a working scaffold in this folder. Keep it as a **reference** to compare against, not as your starting point:
> ```powershell
> git checkout -b reference/claude-scaffold
> git add -A
> git commit -m "chore: reference scaffold by Claude"
> git checkout main
> ```
> On `main`, delete everything **except** `IMPLEMENTATION_PLAN.md` and `.git/` (also delete `node_modules/`), then start at 1.1. Compare your work with the reference at any time: `git diff main reference/claude-scaffold -- package.json`.

- [x] **1.1 Git and ignore file.** The repo is already initialised (`git status` works). Create `.gitignore` for `node_modules/`, `dist/`, `cdk.out/`, `coverage/`, `.env`, `.env.*` (but keep `.env.example`), `*.local`.
  - Check: `git status` doesn't list `node_modules` after step 1.2.
  - Commit: `chore: add gitignore`.
- [x] **1.2 Root `package.json`.** Run `npm init -y`, then edit it: `"private": true`, `"type": "module"`, `"engines": { "node": ">=22.12.0" }`, `"workspaces": ["packages/*", "apps/*", "infra/cdk"]`.
  - Check: `npm install` runs without errors (nothing to install yet).
- [x] **1.3 TypeScript base config.** `npm i -D typescript@~5.9.3 @types/node@22 tsx` at the root. (TypeScript 5.9, not 7.x: the lint tools in 1.4 don't support newer versions yet.) Create `tsconfig.base.json`: `target ES2022`, `module`/`moduleResolution NodeNext`, `strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `isolatedModules`, `skipLibCheck`, `declaration`, `sourceMap`, `types: ["node"]`.
  - Check: `npx tsc --version` prints 5.9.x.
  - Learn: what each option does (hover over it in VS Code).
- [x] **1.4 Lint and format.** `npm i -D eslint @eslint/js typescript-eslint eslint-config-prettier globals prettier`. Create `eslint.config.js` (flat config: `js.configs.recommended`, `tseslint.configs.recommended`, `prettier` last, ignore `dist`/`cdk.out`/`node_modules`), `.prettierrc.json`, `.prettierignore` (include `IMPLEMENTATION_PLAN.md` and `test-fixtures`), `.editorconfig`, and `.gitattributes` (`* text=auto eol=lf`, images and PDFs as `binary`).
  - Check: `npx eslint .` and `npx prettier --check .` both run (no files yet is fine).
  - Commit: `chore: typescript, eslint, prettier`.
- [x] **1.5 Test runner.** `npm i -D vitest`.
  - Check: `npx vitest run --passWithNoTests` exits 0.
- [x] **1.6 Shared package** `packages/shared`: `package.json` (name `@fileforge/shared`, `"type": "module"`, `exports` → `./dist/index.js` with types `./dist/index.d.ts`, scripts `build` / `typecheck` / `test`), `tsconfig.json` extending `../../tsconfig.base.json` with `rootDir: src`, `outDir: dist`, a `tsconfig.build.json` that excludes `*.test.ts`, and `src/index.ts` exporting one constant.
  - Check: `npm install` at the root, then `npm run build -w @fileforge/shared` creates `packages/shared/dist/index.js` and `index.d.ts`.
  - Learn: why other packages import the built `dist/`, so `shared` must be built first.
- [x] **1.7 API, worker and Lambda packages** `apps/api`, `apps/worker`, `apps/lambda-validate`: same shape as 1.6, each with `"dependencies": { "@fileforge/shared": "*" }` and one `src` file that imports the constant from `@fileforge/shared` and logs it. The Lambda package has no `build` script (CDK bundles it with esbuild in Phase 4).
  - Check: `npm install`, then `npx tsx apps/api/src/server.ts` prints the constant. Look in `node_modules/@fileforge/`: `shared` is a link to `packages/shared`, not a copy.
  - Commit: `chore: shared, api, worker, lambda packages`.
- [x] **1.8 Web app** `apps/web`: from `apps/`, run `npm create vite@latest web -- --template react-ts`. Rename the package to `@fileforge/web`, delete the sample CSS/assets, keep a minimal `App.tsx`. In `vite.config.ts` add a dev-server proxy: `/api` → `http://localhost:3000`. Add a `typecheck` script.
  - Check: `npm install` at the root, then `npm run dev -w @fileforge/web` and open http://localhost:5173. Then `npm run build -w @fileforge/web` creates `apps/web/dist/`.
  - Learn: why the proxy matters (same `/api` path locally as on CloudFront later, so no CORS for API calls).
  - Commit: `chore: web app`.
- [x] **1.9 CDK app** `infra/cdk`: in an **empty temporary folder** run `npx aws-cdk@latest init app --language typescript` and read what it generates. Then create `infra/cdk` by hand with only what you need: `package.json` (`@fileforge/cdk`, dependencies `aws-cdk-lib` and `constructs`, devDependency `aws-cdk`), `tsconfig.json`, `cdk.json` with `"app": "npx tsx bin/app.ts"`, and `bin/app.ts` that creates an `App`, reads `-c env=local|aws`, and calls `app.synth()`.
  - Check: from `infra/cdk`, `npx cdk --version` works, and `npx tsx bin/app.ts` exits without error. (`npx cdk synth` will say "This app contains no stacks" until Phase 4; that's expected.)
  - Commit: `chore: cdk app`.
- [x] **1.10 Root scripts** in the root `package.json`: `build` (build `shared` first, then all workspaces), `typecheck` (same order), `lint`, `format`, `test`. Add the `local:*` and `e2e:local` scripts later, in the phase that needs them.
  - Check: `npm run typecheck`, `npm run lint`, `npm test` all pass.
- [x] **1.11 `.env.example`** with the variable names from Appendix C (values for local only, no real secrets).
- [x] **1.12 Test files.** `npm i -D sharp pdf-lib` at the root, then write `scripts/generate-fixtures.ts` that creates in `test-fixtures/`:
  - `sample.png`, `sample.jpg` (made with `sharp`), `sample.pdf` (3 pages with title/author, made with `pdf-lib`)
  - `broken.pdf`: starts with `%PDF-` but the rest is random bytes (passes the Lambda, fails `pdf-lib`)
  - `fake.png`: a text file named `.png` (rejected by the Lambda)
  - Add the script `"fixtures": "tsx scripts/generate-fixtures.ts"`.
  - Check: `npm run fixtures`, then open each file. `sample.*` should open normally; `broken.pdf` and `fake.png` should fail to open.
  - Commit: `chore: test fixtures`.

**Done when:** from a clean clone, `npm install && npm run typecheck && npm run lint && npm test` all pass, and `npm run fixtures` creates the 5 files.

---

## Phase 2 — Shared package (`packages/shared`)

Everything that must behave the same in API, worker and Lambda goes here.

**Learn first**
- AWS SDK for JavaScript v3: clients and commands (`new S3Client()`, `client.send(new PutObjectCommand(...))`), and what `endpoint`, `region`, `credentials` and `forcePathStyle` mean.
- DynamoDB basics: partition key / sort key, GSI, `UpdateItem` with `ConditionExpression`, and the Document client (`@aws-sdk/lib-dynamodb`).
- `zod`: `z.object`, `.parse` vs `.safeParse`.
- `pino`: log levels, `child` loggers, `redact`.
- What "magic bytes" are, and why the file extension can't be trusted.

**Packages you'll add** (`npm i -w @fileforge/shared ...`): `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `@aws-sdk/client-dynamodb`, `@aws-sdk/lib-dynamodb`, `@aws-sdk/client-sqs`, `zod`, `pino`.

**Suggested order:** 2.3 types → 2.4 status rules (+ tests) → 2.7 file type (+ tests) → 2.1 config → 2.6 logger → 2.2 AWS clients → 2.5 repository. Pure logic first, AWS-facing code last. You can't run 2.5 against anything until Phase 3/4, so write it now and test it then.

- [x] **2.1 Config loader** (`config.ts`): read and validate env vars with `zod`; fail fast on missing values. See Appendix C.
- [x] **2.2 AWS client factory** (`aws.ts`), **the one switch**:
  ```ts
  const endpoint = process.env.AWS_ENDPOINT_URL;            // set locally, unset on AWS
  const common = endpoint ? { endpoint, region, credentials: { accessKeyId: 'test', secretAccessKey: 'test' } } : { region };
  export const s3 = new S3Client({ ...common, forcePathStyle: !!endpoint });
  export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient(common));
  export const sqs = new SQSClient(common);
  ```
  - Add a **second S3 client used only for presigning** with `AWS_PUBLIC_ENDPOINT_URL` (falls back to `AWS_ENDPOINT_URL`). See Appendix E, gotcha #1.
- [x] **2.3 Types** (`types.ts`): `JobStatus`, `FileKind` (`image` | `pdf`), `Job`, `JobMessage` (`{ jobId, bucket, key, kind, attempt }`).
- [x] **2.4 Status rules** (`status.ts`):
  ```ts
  const allowedPrevious: Record<JobStatus, JobStatus[]> = {
    pending:    ['failed'],                 // only via retry (create uses attribute_not_exists)
    processing: ['pending', 'processing'],  // 'processing' allows SQS redelivery after a crash
    completed:  ['processing'],
    failed:     ['pending', 'processing'],
  };
  ```
- [x] **2.5 Job repository** (tested with mocks; run against a real table in Phase 4) (`jobs-repo.ts`): `createJob`, `getJob`, `listRecentJobs`, `transition(jobId, to, extra, expectedAttempt?)`. Each `transition` uses `ConditionExpression: #status IN (...)`. On `ConditionalCheckFailedException` it returns `false` instead of throwing.
- [x] **2.6 Logger** (`logger.ts`): `pino` with `base: { service }`, ISO timestamps, redaction for `authorization`, `*.secret*` and presigned URLs. Export `jobLogger(jobId) => logger.child({ jobId })`.
- [x] **2.7 File type detection** (`filetype.ts`): magic bytes. PNG `89 50 4E 47`, JPG `FF D8 FF`, PDF `25 50 44 46 2D`. Also the allowed MIME types, extensions and max size (for example 20 MB).
- [x] **2.8 Unit tests** for status rules, file type detection and config.

**Check it yourself**
- `npm test -w @fileforge/shared`: read each test name aloud; each should describe one rule (for example "completed cannot go back to processing").
- `npm run build -w @fileforge/shared`, then open `packages/shared/dist/index.d.ts` and check that everything you export is there.
- Quick experiment: `npx tsx -e "import('@fileforge/shared').then(m => console.log(Object.keys(m)))"`.

**Done when:** `npm test -w @fileforge/shared` passes, and the package builds to `dist/` with type declarations.

---

## Phase 3 — Local emulator (Floci)

**Learn first**
- Docker Compose basics: `services`, `image`, `ports`, `volumes`, `docker compose up -d / logs / down`.
- Why the Docker socket is mounted: Floci starts real containers to run Lambda functions.
- What an "endpoint" is: the same AWS API, served from `localhost:4566` instead of `amazonaws.com`.

- [x] **3.1** Create `infra/local/docker-compose.yml` with the `aws` service from the brief (`floci/floci:2.7.0`, port `127.0.0.1:4566`, Docker socket mounted).
  - On Windows/Docker Desktop the `/var/run/docker.sock` mount works; check that Lambda containers can start.
- [x] **3.2** First, by hand: run `docker compose -f infra/local/docker-compose.yml up -d`, then `docker compose ... logs -f aws` and watch it start. Only then write `scripts/wait-for-aws.ts`, which polls `http://localhost:4566` until it answers.
- [x] **3.3** Smoke test by hand: `aws s3 mb s3://smoke --profile local`, `aws s3 cp test-fixtures/sample.png s3://smoke/ --profile local`, `aws s3 ls s3://smoke --profile local`. Then stop and start the container: is the bucket still there? (Write the answer in `docs/compatibility.md`.)
- [x] **3.4** Start `docs/compatibility.md`: record the Floci version, Docker Desktop version and OS.

**Done when:** `npm run local:up` starts Floci and the smoke test passes.

---

## Phase 4 — CDK core stack (runs locally and on AWS)

`CoreStack` holds only resources that exist in both environments. Deploy it to Floci with `cdklocal` and to AWS with `cdk`.

**Learn first**
- CDK concepts: App → Stack → Construct; `cdk synth` produces CloudFormation; `cdk deploy` / `cdk destroy`; L2 constructs (`s3.Bucket`, `sqs.Queue`); `grant*` methods.
- SQS: visibility timeout, `maxReceiveCount`, dead-letter queue.
- EventBridge: event pattern matching (what the S3 "Object Created" event looks like).

- [x] **4.0 Build the pipeline by hand first (learning step, not kept).** Before writing CDK, create each piece on the emulator with the CLI and push one file through, so you see every hop:
  1. Buckets: `aws s3 mb s3://uploads-manual --profile local`, then turn on EventBridge notifications with `aws s3api put-bucket-notification-configuration --bucket uploads-manual --notification-configuration '{\"EventBridgeConfiguration\":{}}' --profile local`.
  2. Queues: create `jobs-dlq-manual`, get its ARN (`aws sqs get-queue-attributes --attribute-names QueueArn`), then create `jobs-manual` with a `RedrivePolicy` of `maxReceiveCount: 3` pointing at the DLQ.
  3. Table: `aws dynamodb create-table` with `pk`/`sk` and on-demand billing.
  4. Rule: `aws events put-rule` with the `Object Created` pattern, and `aws events put-targets` pointing at the `jobs-manual` queue (skip the Lambda for now, so you can read the raw event).
  5. Upload `sample.png` to `uploads/test/sample.png`, then `aws sqs receive-message` on `jobs-manual`: read the event JSON. Find the bucket name and key in it.
  6. Receive the same message 3 more times without deleting it (wait for the visibility timeout each time). Watch it move to `jobs-dlq-manual`.
  7. Delete everything you created by hand. Write in `docs/learning-notes.md` what each piece does.
  This shows you exactly what CDK will create in 4.2–4.6.

- [ ] **4.1 CDK app entry** (`infra/cdk/bin/app.ts`): read context `env=local|aws`, `imageTag`, `webOrigin`, `alarmEmail`. For `local`, instantiate only `CoreStack`.
- [ ] **4.2 S3 buckets:**
  - `uploads`: `blockPublicAccess: BLOCK_ALL`, `enforceSSL`, `eventBridgeEnabled: true`, SSE-S3. CORS: `PUT` from `webOrigin` (local: `http://localhost:5173`), allowed header `content-type`, expose `ETag`. Lifecycle: expire `uploads/` after 7 days and abort incomplete multipart uploads after 1 day.
  - `outputs`: block public access, lifecycle expiry 7 days.
  - Both: `removalPolicy: DESTROY`, `autoDeleteObjects: true`.
- [ ] **4.3 DynamoDB table** `Jobs`: PK `pk` (string), SK `sk` (string), on-demand billing, `removalPolicy: DESTROY`, TTL attribute `expiresAt`. GSI `gsi1` on (`gsi1pk`, `gsi1sk`). See Appendix A.
- [ ] **4.4 SQS:**
  - `jobs-dlq`: retention 14 days.
  - `jobs`: visibility timeout **180 s** (processing budget about 60 s, so 3× headroom), receive wait 20 s, `deadLetterQueue: { queue: dlq, maxReceiveCount: 3 }`, `enforceSSL`.
- [ ] **4.5 Lambda `validate`** (`NodejsFunction`, `Runtime.NODEJS_22_X`, esbuild bundle, `memorySize: 256`, `timeout: 30s`, ARM64). Env: table name, queue URL, max size. Log group with 1-week retention and `DESTROY`.
  - Locally, set `AWS_ENDPOINT_URL` on the function to the emulator's address **as seen from the Lambda container** (Appendix E, gotcha #2).
- [ ] **4.6 EventBridge rule:** source `aws.s3`, detail-type `Object Created`, `detail.bucket.name = [uploads]`, `detail.object.key = [{ prefix: 'uploads/' }]` → target Lambda with `retryAttempts: 2` and its own **target DLQ** (a small SQS queue), so failed invocations are not lost.
- [ ] **4.7 Grants** with `grant*` methods only: Lambda gets `uploads.grantRead`, `table.grantReadWriteData`, `queue.grantSendMessages`. ECS roles are added in Phase 12.
- [ ] **4.8 Outputs:** bucket names, table name, queue URLs. Locally, a script writes them to `.env.local` for Compose.
- [ ] **4.9** First run by hand from `infra/cdk`: `npx cdk synth CoreStack -c env=local` (open the generated template in `cdk.out/` and find your queue and bucket), then `cdklocal bootstrap` and `cdklocal deploy CoreStack -c env=local`. Copy the outputs into `.env.local` yourself once. Only then write the script `npm run local:deploy` that does the same and writes the outputs automatically.
- [ ] **4.10** CDK unit tests (`aws-cdk-lib/assertions`): check the DLQ is wired with maxReceiveCount 3, buckets block public access, and no IAM policy has `*` in Action or Resource.

**Check it yourself:** upload `sample.png` to the CDK-created uploads bucket under `uploads/<any-id>/` and check the Lambda log (`aws logs tail /aws/lambda/<function-name> --profile local`, or the Floci container logs). Compare what CDK created with what you made by hand in 4.0.

**Done when:** `cdklocal deploy` works against Floci, `aws s3 ls --profile local` / `aws sqs list-queues --profile local` / `aws dynamodb list-tables --profile local` show the resources, and `cdk synth -c env=aws` succeeds.

---

## Phase 5 — API service (`apps/api`)

**Learn first**
- Express 5: `Router`, middleware order, error middleware with 4 arguments.
- Presigned URLs: what is signed (method, bucket, key, Content-Type, expiry) and why the browser can upload without AWS credentials.
- `getSignedUrl` from `@aws-sdk/s3-request-presigner`.

**Packages you'll add:** `express`, `helmet`, `pino-http` (+ `@types/express`); dev: `supertest`, `@types/supertest`, `aws-sdk-client-mock`.

- [ ] **5.1** Express 5 app on `PORT` (default 3000):
  - Split `app.ts` (builds and exports the app, for tests) from `server.ts` (calls `listen`).
  - `express.json({ limit: '10kb' })`: the API only receives small JSON bodies, never file bytes.
  - `helmet()` for security headers; `app.disable('x-powered-by')`.
  - All routes in an `express.Router()` mounted at `/api`, plus `GET /health` (and `/api/health`) returning `200 {status:"ok"}` **without** touching AWS, so the ALB health check stays cheap.
  - `app.set('trust proxy', true)`, because requests arrive through CloudFront and the ALB.
- [ ] **5.2** Request logging with `pino-http` (uses the shared `pino` logger). Generate a `requestId` with `genReqId`, and add `jobId` to `req.log` as soon as it's known (`req.log = req.log.child({ jobId })`).
- [ ] **5.2a Validation middleware:** `validate(schema)` runs `zod` on `req.body` / `req.params` / `req.query` and returns `400 { error: { code: 'VALIDATION_ERROR', message } }` on failure.
- [ ] **5.2b Error handling:** a 404 handler for unknown routes, and a final error middleware `(err, req, res, next)` that logs the error and maps it to the error shape in Appendix B (`HttpError` class for 404/409; anything else → 500 with no internal details). Express 5 sends rejected promises from async handlers here, so no `express-async-handler` wrapper is needed.
- [ ] **5.3** `POST /api/jobs`: body `{ fileName, contentType, size }`.
  - Validate the content type (`application/pdf`, `image/png`, `image/jpeg`), the size limit and the extension.
  - Generate `jobId`, sanitize the file name, build `key = uploads/<jobId>/<name>`.
  - `createJob` with `status=pending` and `ConditionExpression: attribute_not_exists(pk)`.
  - Presign `PutObjectCommand({ Bucket, Key, ContentType })` with `expiresIn: 300`.
  - Return `{ jobId, uploadUrl, key, expiresIn: 300 }`.
- [ ] **5.4** `GET /api/jobs?limit=20&cursor=…`: query GSI `gsi1` newest first, with pagination.
- [ ] **5.5** `GET /api/jobs/:jobId`: one job, or 404.
- [ ] **5.6** `GET /api/jobs/:jobId/download`: only when `completed`. Presign `GetObject` on the output key (5 min) with `ResponseContentDisposition: attachment`, and return `{ url }`.
- [ ] **5.7** `POST /api/jobs/:jobId/retry`: `transition(failed → pending)`, increment `attempt`, clear `error`, `SendMessage` with the job message. Return 409 if the job is not `failed`.
- [ ] **5.8** Secrets: read the secret from env (in ECS it is injected by `ecs.Secret`; locally from `.env`). Example use: an `API_KEY` header check for mutating routes, or a signing key. Never log it.
- [ ] **5.9** Graceful shutdown on `SIGTERM`: `server.close()` stops new connections and waits for in-flight requests, with a 10 s force-exit timer. Set `server.keepAliveTimeout` (for example 65 s) above the ALB idle timeout (60 s) to avoid random 502s.
- [ ] **5.10** Dockerfile: multi-stage (`node:22-slim` build → runtime), `npm ci --omit=dev`, non-root user, `HEALTHCHECK` optional, `EXPOSE 3000`.
- [ ] **5.11** Tests: route tests with `supertest` against the exported `app` (no open port), with mocked repo/S3/SQS (`aws-sdk-client-mock`).

**Check it yourself** (API running with `npm run dev -w @fileforge/api` and `.env.local` loaded):
```powershell
curl.exe -s http://localhost:3000/health
curl.exe -s -X POST http://localhost:3000/api/jobs -H "Content-Type: application/json" -d '{\"fileName\":\"sample.png\",\"contentType\":\"image/png\",\"size\":107695}'
curl.exe -s -X PUT --upload-file test-fixtures/sample.png -H "Content-Type: image/png" "<uploadUrl from the previous response>"
aws s3 ls s3://<uploads-bucket>/uploads/ --recursive --profile local
aws dynamodb scan --table-name <table> --profile local
```
Then try to break it: wrong Content-Type on the PUT (expect `SignatureDoesNotMatch`), wait 5 minutes and reuse the URL (expect expired), send an invalid body (expect 400).

**Done when:** the API runs locally against Floci, `curl POST /api/jobs` returns a URL, `curl -X PUT --upload-file` to that URL succeeds, and the object appears in the uploads bucket.

---

## Phase 6 — Lambda: validate and enqueue (`apps/lambda-validate`)

**Learn first**
- Lambda handler shape: `export const handler = async (event) => {}`; what a throw means (retry) vs a normal return (success).
- The S3 "Object Created" EventBridge event: use the raw event you captured in step 4.0 as your test fixture.
- `@types/aws-lambda` for the event types.

- [ ] **6.1** Handler typed as `EventBridgeEvent<'Object Created', S3ObjectCreatedDetail>`.
- [ ] **6.2** Parse `bucket` and `key` from the event detail, URL-decode the key, and get `jobId` from `uploads/<jobId>/…`. If the key doesn't match, log a warning and return. Don't throw; a throw would only cause pointless retries.
- [ ] **6.3** `HeadObject` → check `ContentLength` ≤ max, and that it's non-zero.
- [ ] **6.4** `GetObject` with `Range: bytes=0-15` → check magic bytes, and that they match the extension and declared type.
- [ ] **6.5** Invalid → `transition(pending → failed, { error: 'INVALID_FILE_TYPE' | 'FILE_TOO_LARGE' })`. **Not enqueued.**
- [ ] **6.6** Valid → `SendMessage` with `{ jobId, bucket, key, kind, attempt }`. Use `MessageAttributes.jobId`; record `queuedAt` on the job (status stays `pending`).
- [ ] **6.7** Idempotency: if the job is already past `pending` (duplicate S3 event), log it and skip.
- [ ] **6.8** Real AWS errors (throttling, network) → **throw**, so EventBridge retries and finally sends the event to the target DLQ, and the Lambda `Errors` metric goes up.
- [ ] **6.9** Logs: `jobLogger(jobId)` on every line. Log `validated`, `rejected`, `enqueued`.
- [ ] **6.10** Unit tests with fixture events and mocked SDK clients.

**Check it yourself:** first call the handler directly with a saved event (`npx tsx` + a small file that imports the handler and passes the JSON), against the emulator. Then redeploy CoreStack and upload through the API: check the Lambda logs, `aws sqs receive-message` on the jobs queue (look, but don't delete), and the job row in DynamoDB.

**Done when:** uploading `sample.png` locally sends a message to `jobs`, and uploading `fake.png` marks the job `failed` with `INVALID_FILE_TYPE`.

---

## Phase 7 — Worker service (`apps/worker`)

**Learn first**
- SQS consumer loop: long polling, `ReceiveMessage` → process → `DeleteMessage`; what happens if you never delete.
- `ApproximateReceiveCount` and how it links to `maxReceiveCount` and the DLQ.
- Idempotency: why processing the same message twice must give the same result.
- `sharp` (`resize`, `metadata`) and `pdf-lib` (`PDFDocument.load`, `getPageCount`, `getTitle`...).

**Packages you'll add:** `sharp`, `pdf-lib`.

**Suggested order:** write the two processors (image, PDF) as pure functions with tests against `test-fixtures/` first. Then the message handler. Then the poll loop last.

- [ ] **7.1 Poll loop:** `ReceiveMessage` with `WaitTimeSeconds: 20`, `MaxNumberOfMessages: 1–5`, `MessageSystemAttributeNames: ['ApproximateReceiveCount']`. Bounded concurrency (for example 2 jobs at a time on 0.25 vCPU).
- [ ] **7.2 Per message:**
  1. Parse and validate the message; log with `jobLogger(jobId)`.
  2. Load the job. If `completed`, **delete the message and skip** (idempotent on redelivery).
  3. `transition(→ processing, { startedAt, receiveCount })`. If the condition fails because the status is terminal, delete the message and skip.
  4. Download the object (stream to a buffer; the 20 MB limit keeps memory bounded).
  5. Process:
     - **Image** → `sharp(buf).rotate().resize({ width: 256, withoutEnlargement: true }).png()` → `outputs/<jobId>/thumbnail.png`. Also keep width, height and format from `sharp().metadata()`.
     - **PDF** → `PDFDocument.load(buf, { updateMetadata: false })` → `getPageCount()`, title, author, subject, creator, producer, creation/modification dates → `outputs/<jobId>/metadata.json`.
  6. `PutObject` the output. Deterministic key, so re-running overwrites the same object.
  7. `transition(processing → completed, { outputKey, result, completedAt })`.
  8. `DeleteMessage`.
- [ ] **7.3 On error:**
  - Log `error` with `jobId`, `receiveCount` and the error message.
  - If `receiveCount >= 3` → `transition(→ failed, { error })`, so the dashboard shows the failure. **Don't delete the message**: SQS moves it to the DLQ on the next receive attempt.
  - Otherwise leave it; it becomes visible again after the visibility timeout. Optionally `ChangeMessageVisibility` to a shorter backoff (for example 10 s × receiveCount) to speed up retries.
- [ ] **7.4 Long jobs:** a visibility "heartbeat" (`ChangeMessageVisibility` every 60 s) while processing. Optional; it guards against large PDFs.
- [ ] **7.5 Graceful shutdown:** on `SIGTERM` stop polling, finish in-flight jobs (ECS gives 30 s by default; set `stopTimeout` to 60 s), then exit.
- [ ] **7.6 Dockerfile:** `node:22-slim` (glibc; `sharp` prebuilt binaries work). Build for the target arch (`--platform linux/arm64` or `amd64`) so the right `sharp` binary is installed. Non-root user.
- [ ] **7.7 Tests:** processors with the fixtures (`sample.png` → thumbnail ≤ 256 px; `sample.pdf` → page count; `broken.pdf` → throws); the handler with mocked clients covering redelivery and `receiveCount >= 3`.

**Check it yourself:** run the worker with `npm run dev -w @fileforge/worker` and watch its logs while you upload through the API. For `broken.pdf`, count the 3 attempts in the logs, then `aws sqs get-queue-attributes --queue-url <dlq-url> --attribute-names ApproximateNumberOfMessages --profile local`. Kill the worker in the middle of a job (Ctrl+C) and restart it: does the job still finish?

**Done when:** locally `sample.png` and `sample.pdf` reach `completed` with outputs in S3, and `broken.pdf` is received 3 times, ends `failed`, and sits in `jobs-dlq`.

---

## Phase 8 — React dashboard (`apps/web`)

**Learn first**
- React basics: components, `useState`, `useEffect`, polling with `setInterval` and cleanup.
- Browser CORS: why the PUT to S3 needs CORS on the bucket but the `/api` calls don't (same origin through the Vite proxy / CloudFront).

- [ ] **8.1** API base URL is the **relative** `/api`. Vite dev server proxies `/api` → `http://localhost:3000`, so locally it matches CloudFront on AWS. No CORS for API calls in either environment.
- [ ] **8.2 Upload component:** file input plus drag and drop; client-side type and size check; `POST /api/jobs` → `fetch(uploadUrl, { method: 'PUT', body: file, headers: { 'Content-Type': file.type } })`. Show progress (use `XMLHttpRequest` for upload progress events).
- [ ] **8.3 Jobs table:** file name, kind, status badge, created time, attempts, error. Poll `GET /api/jobs` every 3 s while any job is `pending`/`processing`, and every 15 s otherwise.
- [ ] **8.4 Actions:** **Download** (when `completed`: calls `/download`, then `window.location = url`); **Retry** (when `failed`).
- [ ] **8.5 Job detail:** image width/height, or PDF page count and metadata.
- [ ] **8.6** Empty, loading and error states; errors from the API shown as toasts.
- [ ] **8.7** `npm run build` → `dist/`, deployed to the web bucket in Phase 13.

**Check it yourself:** keep the browser DevTools **Network** tab open while uploading: find the `POST /api/jobs`, the `PUT` to `localhost:4566`, and the polling requests. If the PUT fails, the Console tab shows whether it's CORS or the signature.

**Done when:** the full flow works in the browser at `http://localhost:5173` against the local stack.

---

## Phase 9 — Local end-to-end with Docker Compose

**Learn first:** Dockerfiles (multi-stage builds), Compose networking (why the API reaches the emulator at `aws:4566` but your browser uses `localhost:4566`).

**Order:** do the five checks in 9.3 **by hand** in the browser and with the CLI first. Write `scripts/e2e.ts` only after all five work manually.

- [ ] **9.1** Extend `infra/local/docker-compose.yml`:
  - `aws` (Floci), as in Phase 3.
  - `api`: build `apps/api`, `env_file: .env.local`, `AWS_ENDPOINT_URL=http://aws:4566`, `AWS_PUBLIC_ENDPOINT_URL=http://localhost:4566`, port `3000:3000`, `depends_on: aws`.
  - `worker`: build `apps/worker`, same env, no ports.
  - `web`: Vite dev server (or run `npm run dev -w apps/web` on the host).
- [ ] **9.2** `npm run local:up` = compose up `aws` → wait → `local:deploy` (CDK CoreStack) → compose up `api worker web`.
- [ ] **9.3 E2E script** `scripts/e2e.ts` (works against local **and** AWS by changing `BASE_URL`):
  1. Upload `sample.png` → poll until `completed` → download → check it's a PNG ≤ 256 px wide.
  2. Upload `sample.pdf` → `completed` → metadata JSON has `pageCount`.
  3. Upload `fake.png` → `failed` with `INVALID_FILE_TYPE`.
  4. Upload `broken.pdf` → `failed` after 3 attempts → DLQ has 1 message (`aws sqs get-queue-attributes --profile local`, or MiniStack `GET /_ministack/sqs/messages`).
  5. Retry the failed `broken.pdf` job → back to `pending`, then `failed` again (shows retry works).
- [ ] **9.4** `npm run local:down` = compose down `-v`.
- [ ] **9.5** Write any emulator differences in `docs/compatibility.md` (event shape, presigned URL host, Lambda networking, missing alarm evaluation, etc.).
- [ ] **9.6** Optional: run the same suite against MiniStack (same port) as a cross-check.

**Done when:** `npm run local:up && npm run e2e:local` passes from a clean machine state. ✅ **Local half of the definition of done.**

---

## Phase 10 — CDK: network stack (AWS only)

**Learn first:** VPC, subnets (public vs private isolated), route tables, internet gateway, security groups, and gateway vs interface VPC endpoints. Draw the second diagram from the brief from memory before you start.

**Check it yourself:** after deploying, open the VPC console and find each subnet, route table, endpoint and security group you defined. Then `cdk destroy NetworkStack` if you're stopping for the day (interface endpoints cost money per hour).

- [ ] **10.1** `NetworkStack`: `new ec2.Vpc` with `maxAzs: 2`, `natGateways: 0`, `subnetConfiguration`:
  - `{ name: 'public', subnetType: PUBLIC, cidrMask: 24 }`
  - `{ name: 'private', subnetType: PRIVATE_ISOLATED, cidrMask: 24 }`
- [ ] **10.2 Gateway endpoints (free):** `s3`, `dynamodb`, attached to the private subnets. The S3 endpoint is also needed for ECR image layers.
- [ ] **10.3 Interface endpoints** (private subnets, `privateDnsEnabled: true`): `ECR`, `ECR_DOCKER`, `CLOUDWATCH_LOGS`, `SQS`, `SECRETS_MANAGER`.
  - Cost tip: put interface endpoints in **one AZ** (`subnets: { subnetType: PRIVATE_ISOLATED, availabilityZones: [az0] }`) to halve the hourly cost in a sandbox. Write the trade-off down.
- [ ] **10.4 Security groups:**
  - `albSg`: inbound TCP 80 from the managed prefix list `com.amazonaws.global.cloudfront.origin-facing` (look up the ID with the `ec2.PrefixList` lookup or `AwsCustomResource`).
  - `apiSg`: inbound 3000 from `albSg` only.
  - `workerSg`: **no inbound rules**.
  - `endpointSg`: inbound 443 from `apiSg` and `workerSg`.
  - All with `allowAllOutbound` restricted where practical (egress 443 to the endpoint SG and the S3/DDB prefix lists).
- [ ] **10.5** Export the VPC and SGs as stack props (pass objects between stacks in the same app; don't use manual exports).

**Done when:** `cdk deploy NetworkStack` succeeds and the VPC console shows 4 subnets, 2 gateway endpoints and 5 interface endpoints, with no NAT Gateway.

---

## Phase 11 — CDK: ECR and container images

**Learn first:** what a container registry is; image tags; `docker login` with `aws ecr get-login-password`.

**Order:** log in, build, tag and push one image **by hand** first. Write `scripts/push-images.ts` only after that works.

- [ ] **11.1** `EcrStack`: two repositories, `fileforge-api` and `fileforge-worker`, with `imageScanOnPush: true`, `imageTagMutability: IMMUTABLE`, a lifecycle rule (keep the last 10), `removalPolicy: DESTROY`, `emptyOnDelete: true`.
- [ ] **11.2** Deploy `EcrStack` **first**: the repos must exist before the push.
- [ ] **11.3** Script `scripts/push-images.ts`:
  - `TAG=$(git rev-parse --short HEAD)` (refuse to run with uncommitted changes, so the tag matches the code).
  - `aws ecr get-login-password | docker login …`
  - `docker buildx build --platform linux/arm64 -t <repo>:<TAG> --push apps/api` (same for the worker).
- [ ] **11.4** Pass the tag to CDK: `cdk deploy -c imageTag=<TAG>`; services use `ContainerImage.fromEcrRepository(repo, imageTag)`.

**Done when:** both repos hold an image tagged with the current commit SHA.

---

## Phase 12 — CDK: ECS services, ALB, Secrets

**Learn first:** ECS cluster / task definition / service; task role vs execution role; ALB, listener, target group and health check; how `ecs.Secret` puts a Secrets Manager value into an environment variable.

**Check it yourself:** in the ECS console, open a running task and read its logs; in EC2 → Target Groups, check the target is healthy; in IAM, open each task role and read the policy CDK generated.

- [ ] **12.1 Secret:** `secretsmanager.Secret` (`removalPolicy: DESTROY`) with a generated value (for example `API_KEY`). Never put the value in Git, images or logs.
- [ ] **12.2 Cluster:** `ecs.Cluster` in the VPC, Container Insights off (cost) or on (if you want metrics).
- [ ] **12.3 Log groups:** `/fileforge/api` and `/fileforge/worker`, 1-week retention, `DESTROY`. `LogDrivers.awsLogs({ streamPrefix, logGroup })`.
- [ ] **12.4 API service:**
  - `FargateTaskDefinition` with `cpu: 256`, `memoryLimitMiB: 512`, `runtimePlatform: { cpuArchitecture: ARM64, operatingSystemFamily: LINUX }`.
  - Container: port 3000; env vars from Appendix C (**no** `AWS_ENDPOINT_URL`); `secrets: { API_KEY: ecs.Secret.fromSecretsManager(secret) }`.
  - `FargateService` with `desiredCount: 1`, `assignPublicIp: false`, `vpcSubnets: PRIVATE_ISOLATED`, `securityGroups: [apiSg]`, `circuitBreaker: { rollback: true }`, `minHealthyPercent: 100`.
  - **Task role** grants: `uploads.grantPut` (presign PUT), `outputs.grantRead` (presign GET), `table.grantReadWriteData`, `queue.grantSendMessages`.
- [ ] **12.5 ALB:** internet-facing, public subnets, `securityGroup: albSg`. HTTP listener :80 → target group (IP targets, port 3000), health check `GET /health`, healthy threshold 2, interval 15 s. Short deregistration delay (10 s) for faster deploys.
- [ ] **12.6 Worker service:** same size (raise to 512/1024 if `sharp` needs it), `securityGroups: [workerSg]`, no load balancer, `stopTimeout: 60s`.
  - **Task role** grants: `uploads.grantRead`, `outputs.grantPut`, `table.grantReadWriteData`, `queue.grantConsumeMessages`.
- [ ] **12.7** The execution role gets ECR pull, logs and secret read automatically from CDK. Check that it contains no wildcards beyond what AWS requires (`ecr:GetAuthorizationToken` must be `*`; write that down as the one allowed exception).
- [ ] **12.8** Optional: worker auto scaling on `ApproximateNumberOfMessagesVisible` (0–2 tasks).

**Done when:** both services are steady with 1 running task, the ALB target is healthy, and the worker logs show the poll loop (seen in CloudWatch, not by calling the ALB directly, because the ALB SG only allows CloudFront).

---

## Phase 13 — CDK: CloudFront and web hosting

**Learn first:** CloudFront distribution, origins and behaviours; Origin Access Control (why the web bucket stays private); cache policies.

- [ ] **13.1** `web` bucket: private, block public access, `DESTROY` + `autoDeleteObjects`.
- [ ] **13.2** `cloudfront.Distribution`:
  - Default behaviour → `S3BucketOrigin.withOriginAccessControl(webBucket)`, `CACHING_OPTIMIZED`, `REDIRECT_TO_HTTPS`, `defaultRootObject: 'index.html'`.
  - SPA fallback: error responses 403/404 → `/index.html` with 200.
  - Behaviour `/api/*` → `HttpOrigin(alb.loadBalancerDnsName, { protocolPolicy: HTTP_ONLY })`, `CACHING_DISABLED`, `ALL_VIEWER_EXCEPT_HOST_HEADER` origin request policy, `allowedMethods: ALLOW_ALL`.
  - Optional hardening: CloudFront adds a secret custom header (`X-Origin-Verify`), and an ALB listener rule rejects requests without it.
- [ ] **13.3** `s3deploy.BucketDeployment` from `apps/web/dist` with `distribution` + `distributionPaths: ['/*']` for invalidation.
- [ ] **13.4** CORS on the uploads bucket: set `webOrigin` to `https://<distribution-domain>`. Because the uploads bucket is in CoreStack and the distribution in EdgeStack, avoid a cross-stack cycle: pass `-c webOrigin=…` on the second deploy, or use `*` for PUT until the domain is known. Write down the choice.
- [ ] **13.5** Output the `https://dxxxx.cloudfront.net` URL.

**Done when:** opening the CloudFront URL loads the dashboard over HTTPS, `/api/health` returns 200 through CloudFront, and a direct request to the ALB DNS name times out (SG blocks it).

---

## Phase 14 — Observability: logs, alarms, tracing

**Learn first:** CloudWatch metrics vs logs; alarm states (`OK`, `ALARM`, `INSUFFICIENT_DATA`); SNS topics and email subscriptions; Logs Insights query syntax.

**Check it yourself:** before saving the query in CDK, write and run it by hand in the Logs Insights console for one jobId.

- [ ] **14.1** `ObservabilityStack` (or a construct in Services): SNS topic `fileforge-alarms` with an email subscription from `-c alarmEmail=…` (confirm the email).
- [ ] **14.2 Alarms** (all with the SNS action):
  - DLQ `ApproximateNumberOfMessagesVisible > 0`, 1 datapoint of 1 minute, `treatMissingData: NOT_BREACHING`.
  - Lambda `Errors > 0` over 5 minutes.
  - EventBridge target DLQ messages > 0.
  - Nice to have: ALB `HTTPCode_Target_5XX_Count > 5`, ECS running task count < 1.
- [ ] **14.3 Log retention:** 1 week on every log group (Lambda, API, worker). All `DESTROY`.
- [ ] **14.4 Tracing by jobId:** a saved Logs Insights query (`logs.QueryDefinition`) over the API, worker and Lambda log groups:
  ```
  fields @timestamp, @log, level, msg, status, receiveCount, err.message
  | filter jobId = "<JOB_ID>"
  | sort @timestamp asc
  ```
- [ ] **14.5 Optional dashboard:** queue depth, DLQ depth, Lambda invocations/errors, jobs completed/failed (metric filter on `msg = "job completed"`).
- [ ] **14.6** Make sure no log line contains file bytes, presigned URLs (they're credentials) or secrets.

**Done when:** the saved query returns lines from all three log groups for one jobId, in order.

---

## Phase 15 — AWS end-to-end verification and teardown

Run each command below by hand the first time and read its output. Write the runbook from what you actually did.

Deploy order (`docs/runbook.md`):

```bash
cdk deploy EcrStack
npx tsx scripts/push-images.ts                       # tags = git SHA
npm run build -w apps/web
cdk deploy --all -c env=aws -c imageTag=<SHA> -c alarmEmail=<you>
# after the first deploy, tighten CORS:
cdk deploy CoreStack -c env=aws -c webOrigin=https://<dist>.cloudfront.net
```

- [ ] **15.1** Run `scripts/e2e.ts` with `BASE_URL=https://<dist>.cloudfront.net`.
- [ ] **15.2** Manual browser check: upload PNG, JPG, PDF → completed → download works.
- [ ] **15.3 DLQ + alarm:** upload `broken.pdf` → job `failed` after 3 receives → DLQ shows 1 message → alarm goes to `ALARM` → email arrives. Screenshot it for the submission.
- [ ] **15.4 Trace:** take the jobId of one successful job, run the saved query, screenshot it.
- [ ] **15.5 IAM check:** confirm no wildcard actions/resources (`cdk synth` + grep, or the cdk-nag `AwsSolutions` pack). Try one negative test, for example the worker task cannot write to the uploads bucket.
- [ ] **15.6 Network check:** tasks have no public IP; the ALB is the only public resource; `ecs exec` is not needed.
- [ ] **15.7 Teardown:** `cdk destroy --all`. Then check in the console (or with the CLI) that no VPC endpoints, ALB, ECS tasks, buckets, ECR repos or log groups are left. Write any leftovers in the runbook and fix their removal policies.
- [ ] **15.8** Check Cost Explorer the next day.

**Done when:** every item in [Definition of done](#definition-of-done) is ticked. ✅

---

## Phase 16 — CI (optional but recommended)

GitHub Actions workflow `ci.yml`:

- [ ] **16.1** On every PR: `npm ci` → lint → typecheck → unit tests → `cdk synth` + CDK assertion tests.
- [ ] **16.2** Integration job: start Floci as a service container → `cdklocal deploy CoreStack` → start API + worker → `scripts/e2e.ts`.
- [ ] **16.3 Second check with AWS Emulator** (`127.0.0.1:9297`, HTTPS self-signed): set `NODE_EXTRA_CA_CERTS` to its cert, and `AWS_ENDPOINT_URL=https://127.0.0.1:9297` (use `127.0.0.1`, not `localhost`). Run only the S3/SQS/DynamoDB/Lambda parts; **skip ECS** and anything IAM-related. Write differences in `docs/compatibility.md`.
- [ ] **16.4** Optional deploy job on `main` (OIDC role to the sandbox account): build and push images tagged with `${{ github.sha }}`, then `cdk deploy`.

---

## Phase 17 — Documentation

- [ ] **17.1 `README.md`:** what it is, the architecture diagram, quick start (local), deploy (AWS), teardown.
- [ ] **17.2 `docs/architecture.md`:** the two diagrams from the brief plus the decisions table from section 2.
- [ ] **17.3 `docs/compatibility.md`:** template:

  | Emulator | Version | Feature | Behaviour vs AWS | Workaround |
  |---|---|---|---|---|
  | Floci | 2.7.0 | Presigned URL host | Signed for `aws:4566` inside Compose, browser needs `localhost:4566` | `AWS_PUBLIC_ENDPOINT_URL` for presigning |
  | Floci | 2.7.0 | IAM | Not enforced | Permissions tested on AWS sandbox |
  | Floci | 2.7.0 | CloudWatch alarms | … | … |
  | AWS Emulator | … | ECS | Not supported | Tested on AWS only |

- [ ] **17.4 `docs/runbook.md`:** deploy order, how to trace a job, how to redrive the DLQ (`aws sqs start-message-move-task`), and teardown checks.

---

## Appendix A — Data model

**Table `Jobs`**

| Attribute | Example | Notes |
|---|---|---|
| `pk` | `FILE#3f2a…` | Partition key |
| `sk` | `META` | Sort key (room for `EVENT#<ts>` history items later) |
| `gsi1pk` | `JOBS` | One partition for "recent jobs". Fine at this scale; for multi-user use `USER#<id>` |
| `gsi1sk` | `2026-12-15T10:00:00.000Z#3f2a…` | Sort by created time, newest first with `ScanIndexForward: false` |
| `jobId` | `3f2a…` | |
| `fileName`, `contentType`, `size`, `kind` | | |
| `uploadKey` | `uploads/3f2a…/photo.png` | |
| `outputKey` | `outputs/3f2a…/thumbnail.png` | Set on completion |
| `status` | `pending` | `pending` \| `processing` \| `completed` \| `failed` |
| `attempt` | `1` | Increments on user retry |
| `receiveCount` | `2` | From SQS, for diagnosis |
| `result` | `{ width, height }` or `{ pageCount, title, … }` | |
| `error` | `INVALID_FILE_TYPE` / `PROCESSING_FAILED: …` | |
| `createdAt`, `queuedAt`, `startedAt`, `completedAt`, `updatedAt` | ISO strings | |
| `expiresAt` | epoch seconds | TTL, matches the S3 lifecycle |

**Allowed status changes**

```
          create (attribute_not_exists)
                    │
                    ▼
   ┌──────────► pending ──────────► failed  (Lambda rejects)
   │               │                  ▲
   │ retry         ▼                  │
   │ (user)    processing ────────────┘     (3rd receive fails)
   │               │  ▲
   │               │  └── processing (SQS redelivery after a crash)
   │               ▼
   │           completed  (terminal)
   │
   └─────────── failed
```

Conditional update example:

```ts
UpdateExpression: 'SET #status = :to, updatedAt = :now, ...',
ConditionExpression: 'attribute_exists(pk) AND #status IN (:p1, :p2)',
```

---

## Appendix B — API contract

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/health` | — | `200 { status: "ok" }` |
| POST | `/api/jobs` | `{ fileName, contentType, size }` | `201 { jobId, uploadUrl, key, expiresIn }` |
| GET | `/api/jobs` | `?limit=20&cursor=` | `200 { items: Job[], nextCursor? }` |
| GET | `/api/jobs/:jobId` | — | `200 Job` / `404` |
| GET | `/api/jobs/:jobId/download` | — | `200 { url }` / `409` if not completed |
| POST | `/api/jobs/:jobId/retry` | — | `202 Job` / `409` if not failed |

Errors use one shape: `{ error: { code, message } }`.

---

## Appendix C — Environment variables

| Variable | api | worker | lambda | Local | AWS |
|---|:-:|:-:|:-:|---|---|
| `AWS_REGION` | ✓ | ✓ | ✓ | `us-east-1` | set by the runtime |
| `AWS_ENDPOINT_URL` | ✓ | ✓ | ✓ | `http://aws:4566` (Compose) | **unset** |
| `AWS_PUBLIC_ENDPOINT_URL` | ✓ | | | `http://localhost:4566` | **unset** |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | ✓ | ✓ | | `test` / `test` | **unset** (task role) |
| `UPLOADS_BUCKET` | ✓ | ✓ | ✓ | from CDK outputs | from CDK |
| `OUTPUTS_BUCKET` | ✓ | ✓ | | | |
| `JOBS_TABLE` | ✓ | ✓ | ✓ | | |
| `JOBS_QUEUE_URL` | ✓ | ✓ | ✓ | | |
| `MAX_UPLOAD_BYTES` | ✓ | | ✓ | `20971520` | same |
| `PORT` | ✓ | | | `3000` | `3000` |
| `LOG_LEVEL` | ✓ | ✓ | ✓ | `debug` | `info` |
| `API_KEY` (secret) | ✓ | | | `.env` (gitignored) | `ecs.Secret` from Secrets Manager |
| `WORKER_CONCURRENCY` | | ✓ | | `2` | `2` |

---

## Appendix D — IAM permission matrix

Every row is created with a CDK `grant*` call. No wildcard actions or resources (except `ecr:GetAuthorizationToken`, which AWS only supports on `*`).

| Principal | uploads bucket | outputs bucket | Jobs table | jobs queue | Secret |
|---|---|---|---|---|---|
| API task role | `grantPut` | `grantRead` | `grantReadWriteData` | `grantSendMessages` | — |
| API execution role | — | — | — | — | `grantRead` (via `ecs.Secret`) |
| Worker task role | `grantRead` | `grantPut` | `grantReadWriteData` | `grantConsumeMessages` | — |
| Lambda role | `grantRead` | — | `grantReadWriteData` | `grantSendMessages` | — |
| CloudFront (OAC) | — | — | — | — | — (web bucket read only) |

---

## Appendix E — Known gotchas

1. **Presigned URL host locally.** Inside Compose the API reaches Floci at `http://aws:4566`, but the browser can only reach `http://localhost:4566`. The host is part of the signature, so presign with a separate S3 client built from `AWS_PUBLIC_ENDPOINT_URL`. Still "only env vars change".
2. **Lambda networking locally.** Floci runs the Lambda in its own Docker container. `localhost` there is the Lambda container itself. Set the function's `AWS_ENDPOINT_URL` to the address Floci documents for Lambda→emulator calls (often injected automatically; check and write it in `compatibility.md`).
3. **Path-style addressing** only when an endpoint is set (`forcePathStyle: !!endpoint`). Virtual-hosted style on AWS.
4. **Content-Type is signed** in the presigned PUT. The browser must send exactly the same `Content-Type`, or S3 returns `SignatureDoesNotMatch`. The SDK does **not** do this by default (it signs only `host`): pass `signableHeaders: new Set(['content-type'])` to `getSignedUrl` (done in `packages/shared/src/aws.ts`).
4a. **Checksums in presigned PUT URLs.** Recent SDK v3 versions add a CRC32 checksum to uploads by default; in a presigned URL the browser would have to send it, so uploads fail. Create the S3 client with `requestChecksumCalculation: 'WHEN_REQUIRED'` and `responseChecksumValidation: 'WHEN_REQUIRED'` (done in `aws.ts`).
5. **A presigned PUT can't enforce size.** The Lambda checks `ContentLength`. (A presigned POST with `content-length-range` would, but the brief asks for PUT.)
6. **S3 keys in EventBridge events are URL-encoded** (spaces become `+`). Decode before use; sanitize file names in the API to avoid this as much as possible.
7. **At-least-once delivery.** Duplicate S3 events and duplicate SQS messages both happen. The Lambda checks status before enqueueing; the worker checks for `completed` and writes deterministic output keys.
8. **Visibility timeout > processing time**, or the same message is processed twice at once. 180 s against about 60 s worst case.
9. **`sharp` native binaries** must match the container's OS and CPU. Install inside the Dockerfile for the target `--platform`; don't copy `node_modules` from Windows.
10. **ECR pull needs the S3 gateway endpoint** (image layers are in S3) plus `ecr.api`, `ecr.dkr` and `logs` interface endpoints, or tasks get stuck in `PENDING` with `CannotPullContainerError`.
11. **CloudFront → ALB over HTTP** is fine here (ALB is locked to the CloudFront prefix list). HTTPS to the origin needs your own domain and an ACM certificate.
12. **The CloudFront prefix list** counts as many rules in the SG quota. If you hit the limit, request a quota increase or use a dedicated SG.
13. **Cross-stack cycles:** uploads bucket CORS ↔ CloudFront domain. See step 13.4.
14. **`cdk destroy` leftovers:** buckets need `autoDeleteObjects`, ECR needs `emptyOnDelete`, and log groups created implicitly by Lambda are **not** deleted unless the log group is created explicitly in CDK.
15. **Emulators don't enforce IAM.** Do the first AWS deploy early (after Phase 12) so permission errors show up before polishing.

---

## Appendix F — Cost estimate

Rough, `us-east-1`, while deployed:

| Item | Approx. cost |
|---|---|
| 5 interface endpoints × 2 AZs × ~$0.01/h | ~$0.10/h (~$2.40/day). Half that in 1 AZ |
| ALB | ~$0.0225/h + LCU |
| 2 Fargate tasks, 0.25 vCPU / 0.5 GB ARM | ~$0.02/h total |
| DynamoDB on-demand, SQS, Lambda, S3, EventBridge | cents at test volume |
| CloudFront | free tier |
| Secrets Manager | $0.40/month per secret (pro-rated) |
| **Total** | **~$0.15/h → run `cdk destroy` after every session** |

---

## Suggested order of work (milestones)

| Milestone | Phases | Result |
|---|---|---|
| M1 — Foundations | 0, 1, 2, 3 | Repo, shared lib, emulator running |
| M2 — Local pipeline | 4, 6, 7 | Upload to S3 → Lambda → SQS → worker → outputs (tested by script) |
| M3 — Local product | 5, 8, 9 | Full dashboard flow locally, E2E green ✅ |
| M4 — AWS infrastructure | 10, 11, 12 | Services running privately on Fargate |
| M5 — AWS product | 13, 14, 15 | CloudFront URL works, DLQ alarm fires, jobId trace ✅ |
| M6 — Polish | 16, 17 | CI, emulator cross-check, docs |
