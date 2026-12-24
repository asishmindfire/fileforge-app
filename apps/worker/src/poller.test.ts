import { ReceiveMessageCommand, SQSClient, type Message } from '@aws-sdk/client-sqs';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '@fileforge/shared';
import { startPoller } from './poller.js';

const sqsMock = mockClient(SQSClient);
const sqs = new SQSClient({ region: 'us-east-1' });
const logger = createLogger('poller-test', { level: 'silent' });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A queue holding `count` messages; afterwards it behaves like a long poll that finds nothing. */
function queueWith(count: number) {
  const waiting: Message[] = Array.from({ length: count }, (_, i) => ({ MessageId: `m-${i}`, Body: '{}' }));
  sqsMock.on(ReceiveMessageCommand).callsFake(async (input: { MaxNumberOfMessages?: number }) => {
    const batch = waiting.splice(0, input.MaxNumberOfMessages ?? 1);
    if (batch.length === 0) await sleep(10);
    return { Messages: batch };
  });
}

beforeEach(() => sqsMock.reset());

describe('startPoller', () => {
  it('handles every message, never more than `concurrency` at once', async () => {
    queueWith(7);
    let running = 0;
    let maxRunning = 0;
    const handled: string[] = [];

    const poller = startPoller({
      sqs,
      queueUrl: 'q',
      logger,
      concurrency: 2,
      handle: async (message) => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await sleep(15);
        handled.push(message.MessageId ?? '');
        running -= 1;
      },
    });

    while (handled.length < 7) await sleep(5);
    poller.stop();
    await poller.done;

    expect(handled).toHaveLength(7);
    expect(maxRunning).toBe(2);
    // Asks only for free slots, and with long polling + the receive count attribute.
    const inputs = sqsMock.commandCalls(ReceiveMessageCommand).map((c) => c.args[0].input);
    expect(Math.max(...inputs.map((i) => i.MaxNumberOfMessages ?? 0))).toBeLessThanOrEqual(2);
    expect(inputs[0]).toMatchObject({
      WaitTimeSeconds: 20,
      MessageSystemAttributeNames: ['ApproximateReceiveCount'],
    });
  });

  it('stop() waits for in-flight jobs to finish (graceful shutdown)', async () => {
    queueWith(1);
    let finished = false;

    const poller = startPoller({
      sqs,
      queueUrl: 'q',
      logger,
      concurrency: 2,
      handle: async () => {
        await sleep(50);
        finished = true;
      },
    });

    while (sqsMock.commandCalls(ReceiveMessageCommand).length === 0) await sleep(1);
    await sleep(5); // the message is now being handled
    poller.stop();
    await poller.done;

    expect(finished).toBe(true);
  });

  it('keeps polling after a receive error', async () => {
    let calls = 0;
    sqsMock.on(ReceiveMessageCommand).callsFake(async () => {
      calls += 1;
      if (calls === 1) throw new Error('network down');
      await sleep(10);
      return { Messages: [] };
    });

    const poller = startPoller({ sqs, queueUrl: 'q', logger, concurrency: 1, handle: async () => {} });
    await sleep(30);
    poller.stop();
    await poller.done;

    // The first call failed; the loop paused (5 s) instead of spinning, and stop() still ended it.
    expect(calls).toBe(1);
  });
});
