import { logger } from "./logger";

/**
 * In-process publish/subscribe (PRD §10 decision #3, stage 1; Kafka later). Use cases publish AFTER their
 * transaction commits, so a subscriber never hears about a change that was rolled back.
 */
export interface EventBus<E> {
  /** Never throws and never waits: a failing subscriber is logged and does not affect the publisher. */
  publish(event: E): void;
  /** Returns the unsubscribe function. */
  subscribe(handler: (event: E) => void | Promise<void>): () => void;
}

export function makeEventBus<E>(): EventBus<E> {
  const handlers = new Set<(event: E) => void | Promise<void>>();
  const bus: EventBus<E> = {
    publish(event) {
      for (const handler of [...handlers]) {
        // The async wrapper turns synchronous throws into rejections too.
        void (async () => handler(event))().catch((err) => logger.error("Event subscriber failed", err));
      }
    },
    subscribe(handler) {
      handlers.add(handler);
      return () => void handlers.delete(handler);
    },
  };
  return Object.freeze(bus);
}
