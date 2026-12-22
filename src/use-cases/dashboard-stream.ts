import type { StaffRole, StaffSummary } from "../entities/staff/staff.entity";
import { AppError } from "../shared/app-error";
import { logger } from "../shared/logger";
import type { AppEvent, AppEventBus } from "./app-events";
import type { DashboardSnapshot } from "./dashboard.use-cases";

// The supervisor wallboard stream (PRD §5.3), without any HTTP: viewers hand in a sink, the hub decides what to
// put in it and when. One computation serves every viewer; with nobody connected the hub does nothing at all.

export type DashboardAlert = {
  kind: "VERIFICATION_FAILED" | "FRAUD_REPORTED";
  callUuid: string;
  agentId: number | null;
  at: Date;
};

/** One thing to show a viewer. `id` grows with every event the hub creates (SSE `id:`). */
export type DashboardEvent =
  | { id: number; type: "snapshot"; snapshot: DashboardSnapshot }
  | { id: number; type: "alert"; alert: DashboardAlert };

/** Where one viewer's events go (the HTTP layer wraps a response around it). `send` and `heartbeat` may throw when the connection is gone. */
export type DashboardSink = {
  send(event: DashboardEvent): void;
  /** A frame that carries no data, to keep proxies from closing an idle connection. */
  heartbeat(): void;
  /** Bytes accepted but not yet written to the socket. */
  backlogBytes(): number;
  /** The hub ends this stream (token expired, access revoked, slow client, shutdown). */
  end(): void;
};

export type StreamViewer = { staffId: number; tokenExpiresAt: Date; sink: DashboardSink };

export type StreamHandle = {
  /** The viewer is gone (the client disconnected): releases everything held for it. Idempotent. Does not call `sink.end()`. */
  close(): void;
};

export interface DashboardStream {
  /**
   * Registers a viewer and resolves once it has its first snapshot. Rejects when that snapshot cannot be computed
   * (nothing is left registered) or when the hub is closed (503).
   */
  open(viewer: StreamViewer): Promise<StreamHandle>;
  /** Ends every stream and stops all timers (shutdown). Later `open` calls are refused. */
  close(): void;
}

export type StreamTimers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

/** Real timers that never keep the process alive on their own. */
export const realTimers: StreamTimers = {
  setTimeout: (fn, ms) => unref(setTimeout(fn, ms)),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => unref(setInterval(fn, ms)),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

function unref<T>(timer: T): T {
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

export type DashboardStreamDeps = {
  /** One full snapshot (the repository queries). Runs at most once at a time. */
  computeSnapshot: () => Promise<DashboardSnapshot>;
  bus: Pick<AppEventBus, "subscribe">;
  /** Throws NOT_FOUND for an unknown account. */
  getStaff: (input: { id: number }) => Promise<StaffSummary>;
  clock: () => Date;
  timers?: StreamTimers;
  /** For tests; the defaults are the PRD numbers. */
  limits?: Partial<StreamLimits>;
};

export type StreamLimits = {
  /** Changes are sent at most this often (ms). */
  coalesceMs: number;
  /** While calls wait, a snapshot goes out this often even without changes (ms). */
  refreshMs: number;
  heartbeatMs: number;
  /** Staff accounts are checked again this often (ms). */
  recheckMs: number;
  /** A client with more than this many bytes waiting in its socket is cut off. */
  maxBacklogBytes: number;
};

export const DEFAULT_STREAM_LIMITS: StreamLimits = {
  coalesceMs: 1000,
  refreshMs: 5000,
  heartbeatMs: 15_000,
  recheckMs: 60_000,
  maxBacklogBytes: 256 * 1024,
};

/** Who may watch (RBAC matrix: Supervisor full control, Admin). Checked again on every re-check, not only when connecting. */
const ALLOWED_ROLES: readonly StaffRole[] = ["SUPERVISOR", "ADMIN"];

/** setTimeout cannot wait longer than this (2^31-1 ms); a longer wait is made of several. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Events that cannot change anything the wallboard shows (media and signaling are chatty). */
const QUIET_CAUSES: ReadonlySet<string> = new Set([
  "MEDIA_CONNECTED",
  "MEDIA_DISCONNECTED",
  "MEDIA_RECONNECTED",
  "SIGNALING_DISCONNECTED",
  "SIGNALING_RECONNECTED",
  "LOCATION_SHARED",
  "RECORDING_CONSENT_GIVEN",
  "RECORDING_CONSENT_DECLINED",
  "RECORDING_STARTED",
  "RECORDING_STOPPED",
]);

type Viewer = StreamViewer & { expiry: unknown };

export function makeDashboardStream(deps: DashboardStreamDeps): DashboardStream {
  const { computeSnapshot, bus, getStaff, clock } = deps;
  const timers = deps.timers ?? realTimers;
  const limits = { ...DEFAULT_STREAM_LIMITS, ...deps.limits };
  const nowMs = () => clock().getTime();

  const viewers = new Set<Viewer>();
  let closed = false;
  let nextId = 1;

  // Shared by all viewers.
  let inflight: Promise<void> | null = null;
  let latest: { snapshot: DashboardSnapshot; at: number } | null = null;
  let lastStart = Number.NEGATIVE_INFINITY;
  let dirty = false; // something changed while a computation was running
  let throttleTimer: unknown = null; // the trailing computation of a burst of changes
  let refreshTimer: unknown = null; // refresh while calls wait, or the retry after a failure
  let unsubscribe: (() => void) | null = null;
  let heartbeatTimer: unknown = null;
  let recheckTimer: unknown = null;
  let rechecking = false;

  const disarm = (timer: unknown) => {
    if (timer !== null) timers.clearTimeout(timer);
  };

  const running = () => viewers.size > 0 && !closed;

  // ---- delivering

  /** Gives one viewer an event, or cuts it off when its socket is not keeping up or is gone. */
  function deliver(viewer: Viewer, write: (sink: DashboardSink) => void): void {
    try {
      if (viewer.sink.backlogBytes() > limits.maxBacklogBytes) {
        logger.warn(`Dashboard viewer ${viewer.staffId} is too slow, disconnecting`);
        return void drop(viewer);
      }
      write(viewer.sink);
    } catch {
      drop(viewer);
    }
  }

  const sendAll = (event: DashboardEvent) => {
    for (const viewer of [...viewers]) deliver(viewer, (sink) => sink.send(event));
  };

  /** Forgets a viewer and ends its stream. */
  function drop(viewer: Viewer): void {
    if (!release(viewer)) return;
    try {
      viewer.sink.end();
    } catch {
      // already gone
    }
  }

  /** Forgets a viewer. false if it was not registered. The last one leaving stops the hub's work. */
  function release(viewer: Viewer): boolean {
    if (!viewers.delete(viewer)) return false;
    timers.clearTimeout(viewer.expiry);
    if (viewers.size === 0) stop();
    return true;
  }

  // ---- snapshots

  /** Computes one snapshot and sends it to everybody now connected. Joins a computation already running. */
  function compute(): Promise<void> {
    if (inflight) return inflight;
    disarm(throttleTimer);
    disarm(refreshTimer);
    throttleTimer = refreshTimer = null;
    dirty = false;
    lastStart = nowMs();
    const run = (async () => {
      let snapshot: DashboardSnapshot;
      try {
        snapshot = await computeSnapshot();
      } catch (err) {
        inflight = null;
        logger.error("Dashboard snapshot failed", err);
        // Viewers keep their stream and their last snapshot; try again later.
        if (running()) refreshTimer = timers.setTimeout(refreshNow, limits.refreshMs);
        throw err;
      }
      inflight = null;
      if (!running()) return;
      latest = { snapshot, at: nowMs() };
      sendAll({ id: nextId++, type: "snapshot", snapshot });
      if (!running()) return;
      if (dirty) {
        dirty = false;
        changed();
      } else if (snapshot.queue.emergency + snapshot.queue.standard > 0) {
        refreshTimer = timers.setTimeout(refreshNow, limits.refreshMs);
      }
    })();
    inflight = run;
    return run;
  }

  function refreshNow(): void {
    refreshTimer = null;
    if (running()) compute().catch(() => undefined);
  }

  /** Something that is on the wallboard changed: send a snapshot, but at most one per `coalesceMs`. */
  function changed(): void {
    if (!running()) return;
    if (inflight) {
      dirty = true;
      return;
    }
    if (throttleTimer !== null) return;
    const wait = lastStart + limits.coalesceMs - nowMs();
    if (wait <= 0) {
      compute().catch(() => undefined);
      return;
    }
    throttleTimer = timers.setTimeout(() => {
      throttleTimer = null;
      if (running()) compute().catch(() => undefined);
    }, wait);
  }

  async function firstSnapshot(viewer: Viewer): Promise<void> {
    if (latest && nowMs() - latest.at < limits.coalesceMs) {
      const { snapshot } = latest;
      deliver(viewer, (sink) => sink.send({ id: nextId++, type: "snapshot", snapshot }));
      return;
    }
    await compute();
  }

  // ---- what happened

  function onEvent(event: AppEvent): void {
    switch (event.type) {
      case "CALL_CHANGED": {
        const alert = toAlert(event);
        if (alert) sendAll({ id: nextId++, type: "alert", alert: { ...alert, at: clock() } });
        if (!QUIET_CAUSES.has(event.cause)) changed();
        return;
      }
      case "AGENT_CHANGED":
      case "TICKET_CREATED":
      case "TICKET_CHANGED":
        return changed();
      case "CARD_BLOCKED":
      case "HOLD_REMINDER":
      case "LOCATION_UPDATED":
        return; // nothing here the wallboard shows beyond its CALL_CHANGED
    }
  }


  // ---- keeping the right people

  function armExpiry(viewer: Viewer): void {
    const remaining = viewer.tokenExpiresAt.getTime() - nowMs();
    viewer.expiry = timers.setTimeout(() => {
      if (viewer.tokenExpiresAt.getTime() - nowMs() > 0) armExpiry(viewer);
      else drop(viewer);
    }, Math.min(Math.max(remaining, 0), MAX_TIMER_MS));
  }

  /** Role and `is_active` are read from the database (plan decision 3), once per account however many tabs it has open. */
  async function recheck(): Promise<void> {
    if (rechecking) return;
    rechecking = true;
    try {
      const ids = [...new Set([...viewers].map((v) => v.staffId))];
      await Promise.all(
        ids.map(async (id) => {
          let allowed: boolean;
          try {
            const staff = await getStaff({ id });
            allowed = staff.isActive && ALLOWED_ROLES.includes(staff.role);
          } catch (err) {
            if (!(err instanceof AppError && err.code === "NOT_FOUND")) {
              // A database hiccup must not cut every supervisor off; the next check asks again.
              logger.error("Dashboard viewer re-check failed", err);
              return;
            }
            allowed = false;
          }
          if (!allowed) for (const viewer of [...viewers]) if (viewer.staffId === id) drop(viewer);
        }),
      );
    } finally {
      rechecking = false;
    }
  }

  // ---- hub lifecycle

  function start(): void {
    unsubscribe = bus.subscribe(onEvent);
    heartbeatTimer = timers.setInterval(() => {
      for (const viewer of [...viewers]) deliver(viewer, (sink) => sink.heartbeat());
    }, limits.heartbeatMs);
    recheckTimer = timers.setInterval(() => void recheck().catch((err) => logger.error("Dashboard re-check failed", err)), limits.recheckMs);
  }

  function stop(): void {
    unsubscribe?.();
    unsubscribe = null;
    if (heartbeatTimer !== null) timers.clearInterval(heartbeatTimer);
    if (recheckTimer !== null) timers.clearInterval(recheckTimer);
    heartbeatTimer = recheckTimer = null;
    disarm(throttleTimer);
    disarm(refreshTimer);
    throttleTimer = refreshTimer = null;
    dirty = false;
    latest = null;
  }

  const stream: DashboardStream = {
    async open({ staffId, tokenExpiresAt, sink }) {
      if (closed) throw new AppError("SERVICE_UNAVAILABLE", "The dashboard is shutting down");
      const viewer: Viewer = { staffId, tokenExpiresAt, sink, expiry: null };
      viewers.add(viewer);
      if (viewers.size === 1) start(); // subscribe before computing, so nothing that happens meanwhile is missed
      armExpiry(viewer);
      try {
        await firstSnapshot(viewer);
      } catch (err) {
        release(viewer);
        throw err;
      }
      return { close: () => void release(viewer) };
    },

    close() {
      closed = true;
      for (const viewer of [...viewers]) drop(viewer);
      stop();
    },
  };
  return Object.freeze(stream);
}

/** Only the third failed verification (the call is now FAILED) and a fraud report are alerts. */
function toAlert(event: Extract<AppEvent, { type: "CALL_CHANGED" }>): Omit<DashboardAlert, "at"> | null {
  const { cause, call } = event;
  if (cause === "VERIFICATION_FAILED" && call.verificationStatus === "FAILED") {
    return { kind: "VERIFICATION_FAILED", callUuid: call.uuid, agentId: call.agentId };
  }
  if (cause === "FRAUD_REPORTED") return { kind: "FRAUD_REPORTED", callUuid: call.uuid, agentId: call.agentId };
  return null;
}
