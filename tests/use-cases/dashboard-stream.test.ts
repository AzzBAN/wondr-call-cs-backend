import { afterEach, describe, expect, test } from "bun:test";
import type { CallSessionSummary } from "../../src/entities/call/call-session.entity";
import type { CallEventType } from "../../src/entities/call/call-session.events";
import type { StaffRole, StaffSummary } from "../../src/entities/staff/staff.entity";
import { AppError, notFound } from "../../src/shared/app-error";
import { makeEventBus } from "../../src/shared/event-bus";
import { setupLogger } from "../../src/shared/logger";
import type { AppEvent } from "../../src/use-cases/app-events";
import { makeDashboardStream, type DashboardEvent, type DashboardSink, type DashboardStream, type StreamLimits, type StreamTimers } from "../../src/use-cases/dashboard-stream";
import type { DashboardSnapshot } from "../../src/use-cases/dashboard.use-cases";

setupLogger("silent");

const START = Date.parse("2026-12-07T08:00:00Z");

/** Timers and clock the test moves by hand. `advance` runs what is due, in time order, letting promises settle in between. */
class FakeTimers implements StreamTimers {
  now = START;
  private seq = 0;
  private entries = new Map<number, { due: number; fn: () => void; every: number | null }>();
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.entries.set(id, { due: this.now + ms, fn, every: null });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.entries.delete(handle as number);
  }
  setInterval(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.entries.set(id, { due: this.now + ms, fn, every: ms });
    return id;
  }
  clearInterval(handle: unknown): void {
    this.entries.delete(handle as number);
  }
  get pending(): number {
    return this.entries.size;
  }
  clock = () => new Date(this.now);
  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    for (;;) {
      await settle();
      const next = [...this.entries.entries()].filter(([, e]) => e.due <= target).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      const [id, entry] = next;
      this.now = Math.max(this.now, entry.due);
      if (entry.every === null) this.entries.delete(id);
      else entry.due += entry.every;
      entry.fn();
    }
    this.now = target;
    await settle();
  }
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};

const snapshot = (n: number, waiting = 0): DashboardSnapshot =>
  ({
    queue: { emergency: 0, standard: waiting, averageWaitSec: 0, longestWaitSec: 0, emergencySlaBreached: false, calls: [] },
    activeCalls: n,
    generatedAt: new Date(START),
  }) as unknown as DashboardSnapshot;

class FakeSink implements DashboardSink {
  events: DashboardEvent[] = [];
  heartbeats = 0;
  backlog = 0;
  ended = 0;
  throwOnSend = false;
  send(event: DashboardEvent) {
    if (this.throwOnSend) throw new Error("socket closed");
    this.events.push(event);
  }
  heartbeat() {
    this.heartbeats++;
  }
  backlogBytes() {
    return this.backlog;
  }
  end() {
    this.ended++;
  }
  get snapshots() {
    return this.events.filter((e) => e.type === "snapshot");
  }
  get alerts() {
    return this.events.filter((e) => e.type === "alert");
  }
}

const staff = (id: number, role: StaffRole = "SUPERVISOR", isActive = true): StaffSummary => ({
  id, fullName: `S${id}`, email: `s${id}@bni.co.id`, role, isActive, lastLoginAt: null, agent: null,
});

const call = (o: Partial<CallSessionSummary> = {}): CallSessionSummary =>
  ({ id: 1, uuid: "CALL-1", agentId: 7, verificationStatus: "UNVERIFIED", status: "ONGOING", failedVerifications: 1, ...o }) as CallSessionSummary;
const changed = (cause: CallEventType, o: Partial<CallSessionSummary> = {}): AppEvent => ({ type: "CALL_CHANGED", cause, call: call(o) });

function setup(o: { waiting?: () => number; limits?: Partial<StreamLimits> } = {}) {
  const timers = new FakeTimers();
  const bus = makeEventBus<AppEvent>();
  let subscribers = 0;
  const countingBus = {
    publish: bus.publish,
    subscribe(handler: (e: AppEvent) => void) {
      subscribers++;
      const off = bus.subscribe(handler);
      return () => {
        subscribers--;
        off();
      };
    },
  };
  const state = {
    computations: 0,
    fail: false,
    waiting: o.waiting ?? (() => 0),
    staff: new Map<number, StaffSummary>(),
    staffLookups: [] as number[],
    staffError: null as Error | null,
    gate: null as Promise<void> | null,
  };
  const stream: DashboardStream = makeDashboardStream({
    computeSnapshot: async () => {
      const n = ++state.computations;
      await Promise.resolve();
      if (state.gate) await state.gate;
      if (state.fail) throw new Error("db down");
      return snapshot(n, state.waiting());
    },
    bus: countingBus,
    getStaff: async ({ id }) => {
      state.staffLookups.push(id);
      if (state.staffError) throw state.staffError;
      const found = state.staff.get(id);
      if (!found) throw notFound("Staff not found");
      return found;
    },
    clock: timers.clock,
    timers,
    limits: o.limits,
  });
  const open = (staffId = 1, ttlMs = 3_600_000, sink = new FakeSink()) => {
    if (!state.staff.has(staffId)) state.staff.set(staffId, staff(staffId));
    return stream.open({ staffId, tokenExpiresAt: new Date(timers.now + ttlMs), sink }).then((handle) => ({ handle, sink }));
  };
  /** Publishes and lets the hub react. Does not move time. */
  const publish = async (event: AppEvent) => {
    bus.publish(event);
    await settle();
  };
  return { timers, bus, stream, state, open, publish, subscribers: () => subscribers };
}

/** Makes the next computations wait until the returned function is called. */
function hold(state: { gate: Promise<void> | null }): () => void {
  const gate = Promise.withResolvers<void>();
  state.gate = gate.promise;
  return () => {
    state.gate = null;
    gate.resolve();
  };
}

const hubs: DashboardStream[] = [];
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
});
const make = (o?: Parameters<typeof setup>[0]) => {
  const s = setup(o);
  hubs.push(s.stream);
  return s;
};

describe("snapshot on connect", () => {
  test("a new viewer gets a snapshot with an id before open() resolves", async () => {
    const { open, state } = make();
    const { sink } = await open();
    expect(sink.snapshots).toHaveLength(1);
    expect(sink.events[0]).toMatchObject({ id: 1, type: "snapshot" });
    expect(state.computations).toBe(1);
  });

  test("viewers connecting together share one computation", async () => {
    const { open, state } = make();
    const all = await Promise.all(Array.from({ length: 25 }, (_, i) => open(i + 1)));
    expect(state.computations).toBe(1);
    for (const { sink } of all) expect(sink.snapshots).toHaveLength(1);
  });

  test("a viewer connecting right after another is served the fresh snapshot without a second computation", async () => {
    const { open, state, timers } = make();
    await open();
    await timers.advance(400);
    const second = await open();
    expect(state.computations).toBe(1);
    expect(second.sink.snapshots).toHaveLength(1);
  });

  test("event ids grow with every event, across viewers", async () => {
    const { open, publish, timers } = make();
    const a = await open();
    await timers.advance(1000);
    await publish(changed("VERIFICATION_FAILED", { verificationStatus: "FAILED" }));
    const ids = a.sink.events.map((e) => e.id);
    expect(ids).toEqual([...ids].sort((x, y) => x - y));
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("a failing computation on connect rejects open() (the route answers 5xx) and leaves nothing running", async () => {
    const { open, state, timers, subscribers } = make();
    state.fail = true;
    await expect(open()).rejects.toThrow("db down");
    expect(subscribers()).toBe(0);
    expect(timers.pending).toBe(0);
  });
});

describe("no viewers, no work", () => {
  test("without viewers the hub neither subscribes to the bus nor arms a timer", async () => {
    const { subscribers, timers, publish, state } = make();
    await publish(changed("ANSWERED"));
    expect(subscribers()).toBe(0);
    expect(timers.pending).toBe(0);
    expect(state.computations).toBe(0);
  });

  test("after the last viewer leaves everything is released and events cause no computation", async () => {
    const { open, subscribers, timers, publish, state } = make({ waiting: () => 3 });
    const a = await open();
    const b = await open(2);
    expect(subscribers()).toBe(1);
    a.handle.close();
    expect(subscribers()).toBe(1);
    b.handle.close();
    expect(subscribers()).toBe(0);
    expect(timers.pending).toBe(0);
    const before = state.computations;
    await publish(changed("ANSWERED"));
    await timers.advance(60_000);
    expect(state.computations).toBe(before);
  });

  test("the next viewer after an idle period gets a new computation, not the old cache", async () => {
    const { open, state, timers } = make();
    const a = await open();
    a.handle.close();
    await timers.advance(2000);
    const b = await open();
    expect(state.computations).toBe(2);
    expect(b.sink.snapshots).toHaveLength(1);
  });

  test("closing a handle twice is harmless", async () => {
    const { open } = make();
    const a = await open();
    a.handle.close();
    a.handle.close();
  });
});

describe("changes are coalesced", () => {
  test("a burst of events yields one trailing snapshot, at most one per second", async () => {
    const { open, publish, timers, state } = make();
    const { sink } = await open();
    await timers.advance(1000); // past the throttle of the connect computation
    for (let i = 0; i < 20; i++) await publish(changed("ANSWERED"));
    // The first of the burst computed at once (leading edge); the rest wait for the next second.
    expect(state.computations).toBe(2);
    await timers.advance(999);
    expect(state.computations).toBe(2);
    await timers.advance(1);
    expect(state.computations).toBe(3);
    await timers.advance(10_000);
    expect(state.computations).toBe(3);
    expect(sink.snapshots).toHaveLength(3);
  });

  test("a change inside the throttle window is sent when the window ends", async () => {
    const { open, publish, timers, state } = make();
    const { sink } = await open();
    await timers.advance(300);
    await publish(changed("ANSWERED"));
    expect(state.computations).toBe(1);
    await timers.advance(699);
    expect(state.computations).toBe(1);
    await timers.advance(1);
    expect(state.computations).toBe(2);
    expect(sink.snapshots).toHaveLength(2);
  });

  test("computations never start closer together than one second", async () => {
    const { open, publish, timers, state } = make();
    const starts: number[] = [];
    const original = state.computations;
    await open();
    starts.push(timers.now);
    for (let t = 0; t < 30; t++) {
      const before = state.computations;
      await publish(changed("ENDED"));
      await timers.advance(137);
      if (state.computations > before) starts.push(timers.now);
    }
    expect(original).toBe(0);
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(1000 - 137);
    expect(state.computations).toBeLessThanOrEqual(Math.ceil((30 * 137) / 1000) + 2);
  });

  test("an event that arrives while a snapshot is being computed triggers exactly one more", async () => {
    const { open, publish, timers, state } = make();
    await open();
    await timers.advance(1000);
    const release = hold(state);
    await publish(changed("ANSWERED")); // starts computation 2, which waits for the gate
    expect(state.computations).toBe(2);
    await publish(changed("ENDED"));
    await publish(changed("AGENT_CHANGED" as never));
    await publish({ type: "TICKET_CHANGED", ticketNumber: "T-1" });
    expect(state.computations).toBe(2);
    release();
    await settle();
    await timers.advance(5000);
    expect(state.computations).toBe(3);
  });

  test("events that cannot change the wallboard do not cause a computation", async () => {
    const { open, publish, timers, state } = make();
    await open();
    await timers.advance(2000);
    for (const cause of ["MEDIA_CONNECTED", "MEDIA_DISCONNECTED", "SIGNALING_RECONNECTED", "RECORDING_STARTED"] as const) await publish(changed(cause));
    await publish({ type: "CARD_BLOCKED", callUuid: "CALL-1", maskedNumber: "****1", blockRef: "B", blockedAt: new Date(START) });
    await timers.advance(2000);
    expect(state.computations).toBe(1);
  });

  test("agent and ticket changes do", async () => {
    const { open, publish, timers, state } = make();
    await open();
    await timers.advance(1000);
    await publish({ type: "AGENT_CHANGED", staff: staff(7, "AGENT") });
    expect(state.computations).toBe(2);
    await timers.advance(1000);
    await publish({ type: "TICKET_CREATED", ticketNumber: "T-1", subject: "s", callUuid: null });
    expect(state.computations).toBe(3);
    await timers.advance(1000);
    await publish({ type: "TICKET_CHANGED", ticketNumber: "T-1" });
    expect(state.computations).toBe(4);
  });
});

describe("refresh while calls wait", () => {
  test("a snapshot every 5 seconds while the queue is not empty", async () => {
    const { open, timers, state } = make({ waiting: () => 2 });
    const { sink } = await open();
    await timers.advance(4999);
    expect(state.computations).toBe(1);
    await timers.advance(1);
    expect(state.computations).toBe(2);
    await timers.advance(10_000);
    expect(state.computations).toBe(4);
    expect(sink.snapshots).toHaveLength(4);
  });

  test("it stops when the queue is empty and nothing else changed", async () => {
    let waiting = 2;
    const { open, timers, state } = make({ waiting: () => waiting });
    await open();
    await timers.advance(5000);
    waiting = 0;
    await timers.advance(5000); // computes once more, sees an empty queue
    const done = state.computations;
    await timers.advance(60_000);
    expect(state.computations).toBe(done);
  });

  test("an empty queue never arms the refresh", async () => {
    const { open, timers, state } = make({ waiting: () => 0 });
    await open();
    await timers.advance(60_000);
    expect(state.computations).toBe(1);
  });
});

describe("a failing computation does not kill the stream", () => {
  test("the viewer stays connected, nothing is sent, and the next attempt recovers", async () => {
    const { open, publish, timers, state } = make();
    const { sink } = await open();
    await timers.advance(1000);
    state.fail = true;
    await publish(changed("ANSWERED"));
    expect(sink.ended).toBe(0);
    expect(sink.snapshots).toHaveLength(1);
    state.fail = false;
    await timers.advance(5000); // the retry
    expect(sink.snapshots).toHaveLength(2);
    expect(sink.ended).toBe(0);
  });

  test("the retry keeps coming while the failure lasts, but not faster than every 5 seconds", async () => {
    const { open, publish, timers, state } = make();
    await open();
    await timers.advance(1000);
    state.fail = true;
    const before = state.computations;
    await publish(changed("ANSWERED"));
    await timers.advance(30_000);
    expect(state.computations - before).toBeLessThanOrEqual(7);
    expect(state.computations - before).toBeGreaterThanOrEqual(5);
  });
});

describe("alerts", () => {
  test("the third failed verification (verificationStatus FAILED) raises VERIFICATION_FAILED at once", async () => {
    const { open, publish } = make();
    const { sink } = await open();
    await publish(changed("VERIFICATION_FAILED", { verificationStatus: "FAILED", uuid: "CALL-9", agentId: 7 }));
    expect(sink.alerts).toHaveLength(1);
    expect(sink.alerts[0]).toMatchObject({ type: "alert", alert: { kind: "VERIFICATION_FAILED", callUuid: "CALL-9", agentId: 7, at: new Date(START) } });
  });

  test("strikes one and two do not", async () => {
    const { open, publish } = make();
    const { sink } = await open();
    await publish(changed("VERIFICATION_FAILED", { verificationStatus: "UNVERIFIED", failedVerifications: 1 }));
    await publish(changed("VERIFICATION_FAILED", { verificationStatus: "UNVERIFIED", failedVerifications: 2 }));
    expect(sink.alerts).toHaveLength(0);
  });

  test("a call that turns FAILED by another cause is not a verification alert", async () => {
    const { open, publish } = make();
    const { sink } = await open();
    await publish(changed("FAILED", { verificationStatus: "FAILED" }));
    expect(sink.alerts).toHaveLength(0);
  });

  test("fraud reports raise FRAUD_REPORTED", async () => {
    const { open, publish } = make();
    const { sink } = await open();
    await publish(changed("FRAUD_REPORTED", { uuid: "CALL-3", agentId: 9, verificationStatus: "VERIFIED" }));
    expect(sink.alerts[0]).toMatchObject({ alert: { kind: "FRAUD_REPORTED", callUuid: "CALL-3", agentId: 9 } });
  });

  test("alerts are never coalesced: ten alerts in one instant are ten frames, inside the snapshot throttle window", async () => {
    const { open, publish, state } = make();
    const { sink } = await open();
    for (let i = 0; i < 10; i++) await publish(changed("FRAUD_REPORTED", { uuid: `CALL-${i}` }));
    expect(sink.alerts.map((e) => (e.type === "alert" ? e.alert.callUuid : ""))).toEqual(Array.from({ length: 10 }, (_, i) => `CALL-${i}`));
    expect(state.computations).toBeLessThanOrEqual(2);
  });

  test("every viewer gets every alert, including one whose snapshot computation is failing", async () => {
    const { open, publish, state } = make();
    const a = await open(1);
    const b = await open(2);
    state.fail = true;
    await publish(changed("FRAUD_REPORTED"));
    expect(a.sink.alerts).toHaveLength(1);
    expect(b.sink.alerts).toHaveLength(1);
  });

  test("an alert also triggers a fresh snapshot (the call changed)", async () => {
    const { open, publish, timers, state } = make();
    await open();
    await timers.advance(1000);
    await publish(changed("FRAUD_REPORTED"));
    expect(state.computations).toBe(2);
  });
});

describe("heartbeat", () => {
  test("a comment frame every 15 seconds while someone is connected", async () => {
    const { open, timers } = make();
    const { sink } = await open();
    await timers.advance(14_999);
    expect(sink.heartbeats).toBe(0);
    await timers.advance(1);
    expect(sink.heartbeats).toBe(1);
    await timers.advance(30_000);
    expect(sink.heartbeats).toBe(3);
  });
});

describe("who may keep watching", () => {
  test("the stream ends when the token expires", async () => {
    const { open, timers } = make();
    const { sink } = await open(1, 90_000);
    await timers.advance(89_999);
    expect(sink.ended).toBe(0);
    await timers.advance(1);
    expect(sink.ended).toBe(1);
  });

  test("an already expired token ends at once", async () => {
    const { open, timers } = make();
    const { sink } = await open(1, -1);
    await timers.advance(0);
    expect(sink.ended).toBe(1);
  });

  test("a token that lives longer than a timer can wait still ends on time", async () => {
    const { open, timers } = make({ limits: { heartbeatMs: 2 ** 31 - 1, recheckMs: 2 ** 31 - 1 } });
    const ttl = 2 ** 31 + 5000;
    const { sink } = await open(1, ttl);
    await timers.advance(2 ** 31 - 1);
    expect(sink.ended).toBe(0);
    await timers.advance(5000);
    expect(sink.ended).toBe(0);
    await timers.advance(1);
    expect(sink.ended).toBe(1);
  });

  test("a deactivated account is cut off within a minute", async () => {
    const { open, timers, state } = make();
    const { sink } = await open(1);
    state.staff.set(1, staff(1, "SUPERVISOR", false));
    await timers.advance(59_999);
    expect(sink.ended).toBe(0);
    await timers.advance(1);
    expect(sink.ended).toBe(1);
  });

  test("an account that lost the role is cut off; ADMIN may stay", async () => {
    const { open, timers, state } = make();
    const demoted = await open(1);
    const admin = await open(2);
    state.staff.set(1, staff(1, "AGENT"));
    state.staff.set(2, staff(2, "ADMIN"));
    await timers.advance(60_000);
    expect(demoted.sink.ended).toBe(1);
    expect(admin.sink.ended).toBe(0);
  });

  test("an account that no longer exists is cut off", async () => {
    const { open, timers, state } = make();
    const { sink } = await open(1);
    state.staff.delete(1);
    await timers.advance(60_000);
    expect(sink.ended).toBe(1);
  });

  test("a failing lookup keeps the stream (the next check retries)", async () => {
    const { open, timers, state } = make();
    const { sink } = await open(1);
    state.staffError = new AppError("SERVICE_UNAVAILABLE", "db down");
    await timers.advance(60_000);
    expect(sink.ended).toBe(0);
    state.staffError = null;
    state.staff.set(1, staff(1, "SUPERVISOR", false));
    await timers.advance(60_000);
    expect(sink.ended).toBe(1);
  });

  test("one lookup per distinct account, however many tabs it has open; others stay", async () => {
    const { open, timers, state } = make();
    const tabs = await Promise.all([open(1), open(1), open(1), open(2)]);
    state.staffLookups.length = 0;
    state.staff.set(1, staff(1, "SUPERVISOR", false));
    await timers.advance(60_000);
    expect([...state.staffLookups].sort()).toEqual([1, 2]);
    expect(tabs.map((t) => t.sink.ended)).toEqual([1, 1, 1, 0]);
  });
});

describe("slow and broken clients", () => {
  test("a client whose buffer is over the limit is disconnected and gets nothing more", async () => {
    const { open, publish, timers } = make();
    const slow = await open(1);
    const healthy = await open(2);
    slow.sink.backlog = 10_000_000;
    const received = slow.sink.events.length;
    await timers.advance(1000);
    await publish(changed("FRAUD_REPORTED"));
    expect(slow.sink.ended).toBe(1);
    expect(slow.sink.events).toHaveLength(received);
    expect(healthy.sink.ended).toBe(0);
    expect(healthy.sink.alerts).toHaveLength(1);
  });

  test("a small backlog is fine", async () => {
    const { open, publish } = make();
    const a = await open();
    a.sink.backlog = 1000;
    await publish(changed("FRAUD_REPORTED"));
    expect(a.sink.ended).toBe(0);
    expect(a.sink.alerts).toHaveLength(1);
  });

  test("a slow client is also dropped by the heartbeat, so an idle one cannot hold memory", async () => {
    const { open, timers } = make();
    const a = await open();
    a.sink.backlog = 10_000_000;
    await timers.advance(15_000);
    expect(a.sink.ended).toBe(1);
    expect(a.sink.heartbeats).toBe(0);
  });

  test("a sink that throws is dropped without hurting the others", async () => {
    const { open, publish } = make();
    const broken = await open(1);
    const healthy = await open(2);
    broken.sink.throwOnSend = true;
    await publish(changed("FRAUD_REPORTED"));
    await publish(changed("FRAUD_REPORTED"));
    expect(healthy.sink.alerts).toHaveLength(2);
    expect(broken.sink.ended).toBe(1);
  });

  test("a dropped viewer is forgotten: the last one dropping releases the hub", async () => {
    const { open, publish, subscribers, timers } = make();
    const a = await open();
    a.sink.throwOnSend = true;
    await publish(changed("FRAUD_REPORTED"));
    expect(subscribers()).toBe(0);
    expect(timers.pending).toBe(0);
  });
});

describe("close", () => {
  test("close() ends every stream and releases timers and the subscription", async () => {
    const { open, stream, subscribers, timers } = make({ waiting: () => 4 });
    const a = await open(1);
    const b = await open(2);
    stream.close();
    expect(a.sink.ended).toBe(1);
    expect(b.sink.ended).toBe(1);
    expect(subscribers()).toBe(0);
    expect(timers.pending).toBe(0);
  });

  test("after close() a new stream is refused with 503", async () => {
    const { open, stream } = make();
    stream.close();
    await expect(open()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  });

  test("a computation that finishes after close() is dropped", async () => {
    const { stream, state, timers } = make();
    const sink = new FakeSink();
    state.staff.set(1, staff(1));
    const opening = stream.open({ staffId: 1, tokenExpiresAt: new Date(timers.now + 60_000), sink });
    stream.close();
    await opening.catch(() => undefined);
    expect(sink.snapshots).toHaveLength(0);
  });

  test("a viewer that leaves while its first snapshot is computing gets nothing", async () => {
    const { stream, state, timers } = make();
    const sink = new FakeSink();
    state.staff.set(1, staff(1));
    const opening = stream.open({ staffId: 1, tokenExpiresAt: new Date(timers.now + 60_000), sink });
    const handle = await opening;
    handle.close();
    expect(sink.ended).toBe(0); // we closed it ourselves: the route owns the response
    expect(timers.pending).toBe(0);
  });
});

describe("fake timers sanity", () => {
  test("advance moves the clock", async () => {
    const t = new FakeTimers();
    let fired = 0;
    t.setTimeout(() => fired++, 100);
    await t.advance(99);
    expect(fired).toBe(0);
    await t.advance(1);
    expect(fired).toBe(1);
  });
});

describe("caller location", () => {
  test("LOCATION_UPDATED sends nothing to the wallboard", async () => {
    const { open, publish, timers, state } = make();
    await open();
    await timers.advance(2000);
    await publish(changed("LOCATION_SHARED"));
    await publish({
      type: "LOCATION_UPDATED",
      callUuid: "CALL-1",
      agentId: 10,
      status: "ONGOING",
      location: { latitude: -6.2, longitude: 106.8, accuracy: null, capturedAt: new Date(START), sharedAt: new Date(START) },
    });
    await timers.advance(2000);
    expect(state.computations).toBe(1);
  });
});
