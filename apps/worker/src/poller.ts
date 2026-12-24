import { ReceiveMessageCommand, type Message } from '@aws-sdk/client-sqs';
import type { AwsClients, Logger } from '@fileforge/shared';

/** SQS returns at most 10; the plan uses up to 5. */
const MAX_BATCH = 5;
/** Long polling: one request waits up to 20 s for a message, instead of hammering SQS. */
const WAIT_TIME_SECONDS = 20;
/** Pause after a failed receive (network, throttling), so a broken queue doesn't cause a tight loop. */
const RECEIVE_ERROR_PAUSE_MS = 5_000;

export interface PollerOptions {
  sqs: AwsClients['sqs'];
  queueUrl: string;
  logger: Logger;
  /** How many messages are processed at the same time (WORKER_CONCURRENCY). */
  concurrency: number;
  /** Called for every message. Must not throw (handleMessage doesn't). */
  handle: (message: Message) => Promise<unknown>;
}

export interface Poller {
  /** Resolves when the loop has stopped and every in-flight message is finished. */
  readonly done: Promise<void>;
  /** 7.5 Stop polling (also cancels a waiting long poll). In-flight messages still finish. */
  stop(): void;
}

const isAbort = (err: unknown) => (err as { name?: string } | null)?.name === 'AbortError';

/** setTimeout that ends early when `signal` aborts, so stop() never waits for a pause to run out. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/**
 * 7.1 The poll loop: ReceiveMessage -> handle each message -> repeat, with at most `concurrency`
 * messages in progress. It only asks SQS for as many messages as there are free slots, so a
 * message is never received and then left waiting in memory (its visibility timeout would run out).
 */
export function startPoller(options: PollerOptions): Poller {
  const { sqs, queueUrl, logger, concurrency, handle } = options;
  const inFlight = new Set<Promise<void>>();
  const abort = new AbortController();
  let stopping = false;

  async function loop(): Promise<void> {
    logger.info({ concurrency }, 'polling');
    while (!stopping) {
      // All slots busy: wait for one to free up.
      if (inFlight.size >= concurrency) {
        await Promise.race(inFlight);
        continue;
      }

      let messages: Message[];
      try {
        const result = await sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: queueUrl,
            MaxNumberOfMessages: Math.min(MAX_BATCH, concurrency - inFlight.size),
            WaitTimeSeconds: WAIT_TIME_SECONDS,
            MessageSystemAttributeNames: ['ApproximateReceiveCount'],
          }),
          { abortSignal: abort.signal },
        );
        messages = result.Messages ?? [];
      } catch (err) {
        if (stopping && isAbort(err)) break;
        logger.error({ err }, 'receive failed, pausing');
        await pause(RECEIVE_ERROR_PAUSE_MS, abort.signal);
        continue;
      }

      for (const message of messages) {
        const task: Promise<void> = handle(message)
          .then(() => undefined)
          .catch((err: unknown) => logger.error({ err, messageId: message.MessageId }, 'handler threw'))
          .finally(() => inFlight.delete(task));
        inFlight.add(task);
      }
    }

    if (inFlight.size > 0) logger.info({ inFlight: inFlight.size }, 'waiting for in-flight jobs');
    await Promise.allSettled(inFlight);
    logger.info('poller stopped');
  }

  const done = loop();
  return {
    done,
    stop() {
      if (stopping) return;
      stopping = true;
      abort.abort(); // don't wait up to 20 s for the current long poll
    },
  };
}
