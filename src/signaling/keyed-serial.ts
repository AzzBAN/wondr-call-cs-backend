import { logger } from "../shared/logger";

/**
 * Runs async work for one key (a call, a call side, an agent) strictly one after the other, in the order it
 * was handed in. Work for different keys runs side by side. A task that throws never stops the ones behind it.
 */
export interface KeyedSerial {
  /** Resolves with the task's result, or rejects with its error (the chain continues either way). */
  run<T>(key: string, task: () => Promise<T> | T): Promise<T>;
  /** Fire and forget: the error is logged under `what` instead of being returned. */
  runDetached(key: string, what: string, task: () => Promise<unknown> | unknown): void;
  /** Resolves when everything queued so far has finished (for tests and shutdown). */
  idle(): Promise<void>;
}

export function makeKeyedSerial(): KeyedSerial {
  const tails = new Map<string, Promise<unknown>>();

  const serial: KeyedSerial = {
    run(key, task) {
      const previous = tails.get(key) ?? Promise.resolve();
      const result = previous.then(task);
      // The tail must never reject, or every later task of this key would be skipped.
      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return result;
    },
    runDetached(key, what, task) {
      serial.run(key, task).catch((err) => logger.error(`${what} failed`, err));
    },
    async idle() {
      while (tails.size > 0) await Promise.all([...tails.values()]);
    },
  };
  return Object.freeze(serial);
}
