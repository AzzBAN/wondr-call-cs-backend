/** A clock and timers the test moves by hand, so no signaling test waits for real time. */
export function makeFakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout(fn: () => void, ms: number): unknown {
      const id = nextId++;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(handle: unknown): void {
      pending.delete(handle as number);
    },
    /** Runs every timer that falls due within `ms`, in time order (timers they start inside the window run too). */
    advance(ms: number): void {
      const end = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        pending.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].fn();
      }
      now = end;
    },
    get pending(): number {
      return pending.size;
    },
    get now(): number {
      return now;
    },
  };
}

export type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(err: unknown): void };
export function deferred<T = void>(): Deferred<T> {
  const d = Promise.withResolvers<T>();
  return { promise: d.promise, resolve: d.resolve as (v: T) => void, reject: d.reject };
}

/** Waits (real, tiny) until `check` holds: for Socket.IO tests where delivery is asynchronous. */
export async function until(check: () => boolean, what = "condition", timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}
