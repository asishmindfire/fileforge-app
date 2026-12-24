/**
 * Deploys CoreStack to the local emulator (Floci) and writes the stack outputs to .env.local.
 * Same steps as plan 4.9 by hand: wait -> cdklocal bootstrap -> cdklocal deploy -> copy outputs.
 *
 * Run after every Floci restart (Floci keeps nothing): npm run local:deploy
 * Needs: Floci running (npm run local:up), cdklocal installed globally (npm i -g aws-cdk-local).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CDK_DIR = fileURLToPath(new URL('../infra/cdk/', import.meta.url));
const ENV_LOCAL = fileURLToPath(new URL('../.env.local', import.meta.url));
const ENV_EXAMPLE = fileURLToPath(new URL('../.env.example', import.meta.url));
/** Inside cdk.out/, which is git-ignored. Relative to infra/cdk (cdk's working directory). */
const OUTPUTS_FILE = 'cdk.out/outputs.json';

const STACK = 'CoreStack';
const ENDPOINT = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';

/** Stack output name -> .env.local variable. */
const OUTPUT_TO_ENV: Record<string, string> = {
  UploadsBucketName: 'UPLOADS_BUCKET',
  OutputsBucketName: 'OUTPUTS_BUCKET',
  JobsTableName: 'JOBS_TABLE',
  JobsQueueUrl: 'JOBS_QUEUE_URL',
  // Not read by the services; handy for inspecting failures with the CLI.
  JobsDlqUrl: 'JOBS_DLQ_URL',
  ValidateDlqUrl: 'VALIDATE_DLQ_URL',
};

function step(text: string): void {
  console.log(`\n=== ${text} ===`);
}

function fail(message: string): never {
  console.error(`\n${message}`);
  process.exit(1);
}

/** Same idea as scripts/wait-for-aws.ts: any HTTP reply means the emulator is up. */
async function waitForEmulator(timeoutMs = 60_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      await fetch(ENDPOINT, { signal: AbortSignal.timeout(2_000) });
      console.log(`Emulator ready at ${ENDPOINT}`);
      return;
    } catch {
      await sleep(1_000);
    }
  }
  fail(`Emulator did not answer at ${ENDPOINT}. Start it with: npm run local:up`);
}

/** Runs cdklocal in infra/cdk, showing its output live. Stops the script if it fails. */
function cdklocal(args: string[]): void {
  // One command string: cdklocal is a .cmd shim on Windows, so it needs a shell. The arguments are
  // fixed values from this script (no user input), so joining them is safe.
  const command = `cdklocal ${args.join(' ')}`;
  console.log(`> ${command}`);
  const result = spawnSync(command, {
    cwd: CDK_DIR,
    stdio: 'inherit',
    shell: true,
    env: {
      ...process.env,
      // Emulator defaults; real values from the environment win.
      AWS_REGION: process.env.AWS_REGION ?? 'us-east-1',
      AWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
      AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID ?? 'test',
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  });
  if (result.error) fail(`Could not run cdklocal (${result.error.message}). Install: npm i -g aws-cdk-local`);
  if (result.status !== 0) fail(`cdklocal ${args[0]} failed (exit ${result.status}).`);
}

function readOutputs(): Record<string, string> {
  const file = `${CDK_DIR}${OUTPUTS_FILE}`;
  const all = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Record<string, string>>;
  const outputs = all[STACK];
  if (!outputs) fail(`${STACK} not found in ${file}`);
  return outputs;
}

/**
 * Sets KEY=value lines in .env.local. Each key is replaced where it first appears, later duplicates
 * are removed, and missing keys are appended. All other lines (comments, API_KEY, ...) are kept.
 * Starts from .env.example when .env.local doesn't exist yet.
 */
function updateEnvFile(values: Record<string, string>): void {
  const source = existsSync(ENV_LOCAL) ? ENV_LOCAL : ENV_EXAMPLE;
  const lines = readFileSync(source, 'utf8').split(/\r?\n/);
  const written = new Set<string>();

  const updated = lines.flatMap((line) => {
    const key = /^([A-Z0-9_]+)=/.exec(line)?.[1];
    if (!key || !(key in values)) return [line];
    if (written.has(key)) return []; // duplicate: drop
    written.add(key);
    return [`${key}=${values[key]}`];
  });

  const missing = Object.keys(values).filter((key) => !written.has(key));
  if (missing.length > 0) {
    updated.push('', '# Written by npm run local:deploy', ...missing.map((key) => `${key}=${values[key]}`));
  }

  // Collapse runs of blank lines left behind by removed duplicates.
  const text = `${updated
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()}\n`;
  writeFileSync(ENV_LOCAL, text);
}

// --- main ------------------------------------------------------------------------------------
step('0. Build @fileforge/shared (the Lambda bundle uses its compiled dist/)');
console.log('> npm run build -w @fileforge/shared');
const build = spawnSync('npm run build -w @fileforge/shared', { cwd: ROOT, stdio: 'inherit', shell: true });
if (build.status !== 0) fail('Building @fileforge/shared failed.');

step('1. Wait for the emulator');
await waitForEmulator();

step('2. Bootstrap (CDK helper stack; needed after every Floci restart)');
cdklocal(['bootstrap']);

step(`3. Deploy ${STACK}`);
cdklocal([
  'deploy',
  STACK,
  '-c',
  'env=local',
  '--require-approval',
  'never', // no y/n question for IAM changes (local only)
  '--outputs-file',
  OUTPUTS_FILE,
]);

step('4. Write outputs to .env.local');
const outputs = readOutputs();
const values: Record<string, string> = {};
for (const [outputName, envName] of Object.entries(OUTPUT_TO_ENV)) {
  const value = outputs[outputName];
  if (!value) fail(`Output ${outputName} missing from ${STACK}. Was it removed from core-stack.ts?`);
  values[envName] = value;
  console.log(`  ${envName}=${value}`);
}
updateEnvFile(values);
console.log(`\nUpdated ${ENV_LOCAL.replace(ROOT, '')}. Local stack is ready.`);
