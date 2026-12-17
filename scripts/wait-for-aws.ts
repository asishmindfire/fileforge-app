/**
 * Waits until the local AWS emulator (Floci) answers on its endpoint.
 *
 * `docker compose up -d` returns as soon as the container starts, but Floci needs a few more
 * seconds before it accepts requests. Run this between `local:up` and anything that talks to
 * the emulator (deploy, e2e tests), so they never start too early.
 *
 * Usage: npm run local:wait
 * Exit code 0 = ready, 1 = gave up.
 */
import { setTimeout as sleep } from 'node:timers/promises';

const endpoint = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
const TIMEOUT_MS = 60_000; // give up after this long
const RETRY_EVERY_MS = 1_000; // pause between attempts
const REQUEST_TIMEOUT_MS = 2_000; // one stuck request must not block the loop

/** True if the emulator sent back any HTTP response. A 404 still means the server is up. */
async function isUp(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    return true;
  } catch {
    // Connection refused / reset / timed out: not ready yet.
    return false;
  }
}

const started = Date.now();
let attempt = 0;
console.log(`Waiting for AWS emulator at ${endpoint} ...`);

while (Date.now() - started < TIMEOUT_MS) {
  attempt += 1;
  if (await isUp(endpoint)) {
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`AWS emulator ready after ${seconds}s (${attempt} attempt${attempt === 1 ? '' : 's'}).`);
    process.exit(0);
  }
  await sleep(RETRY_EVERY_MS);
}

console.error(
  `AWS emulator did not answer at ${endpoint} within ${TIMEOUT_MS / 1000}s.\n` +
    'Is Docker Desktop running? Try: npm run local:up, then docker compose -f infra/local/docker-compose.yml logs aws',
);
process.exit(1);
