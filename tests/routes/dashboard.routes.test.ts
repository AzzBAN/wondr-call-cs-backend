import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Router } from "express";
import net from "node:net";
import type { Server } from "node:http";
import { makeDashboardController } from "../../src/controllers/dashboard.controller";
import type { CallSessionSummary } from "../../src/entities/call/call-session.entity";
import type { CallEventType } from "../../src/entities/call/call-session.events";
import { makeDashboardRoutes } from "../../src/routes/dashboard.routes";
import { notFound } from "../../src/shared/app-error";
import { makeEventBus } from "../../src/shared/event-bus";
import { setupLogger } from "../../src/shared/logger";
import type { AppEvent } from "../../src/use-cases/app-events";
import type { StreamLimits } from "../../src/use-cases/dashboard-stream";
import { makeDashboardUseCases, type DashboardUseCases } from "../../src/use-cases/dashboard.use-cases";
import { FakeDashboardRepository, queueGroup } from "../fakes/dashboard-repository.fake";
import { makeAuthKit } from "../policies/auth-fakes";
import { listen, send } from "./test-server";

setupLogger("silent");

// Task 7: the real policies, controller, use case and hub behind a real HTTP server. Only the repository is a fake.

type Frame = { id?: number; event?: string; data?: unknown; comment?: string };

/** Reads server-sent events off a fetch response, one frame at a time. */
function frames(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const parse = (block: string): Frame => {
    const frame: Frame = {};
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) frame.comment = line.slice(1).trim();
      else if (line.startsWith("id: ")) frame.id = Number(line.slice(4));
      else if (line.startsWith("event: ")) frame.event = line.slice(7);
      else if (line.startsWith("data: ")) frame.data = JSON.parse(line.slice(6));
    }
    return frame;
  };
  return {
    /** The next frame, or null when the stream ended. Fails the test instead of hanging. */
    async next(timeoutMs = 1000): Promise<Frame | null> {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          return parse(block);
        }
        const read = await Promise.race([reader.read(), new Promise<"timeout">((r) => setTimeout(() => r("timeout"), timeoutMs))]);
        if (read === "timeout") throw new Error(`No frame within ${timeoutMs} ms (buffer: ${JSON.stringify(buffer)})`);
        if (read.done) return null;
        buffer += decoder.decode(read.value, { stream: true });
      }
    },
    /** Next frame that is not a heartbeat. */
    async nextEvent(timeoutMs = 1000): Promise<Frame | null> {
      for (;;) {
        const frame = await this.next(timeoutMs);
        if (frame === null || frame.comment === undefined) return frame;
      }
    },
    cancel: () => reader.cancel(),
  };
}

const call = (o: Partial<CallSessionSummary> = {}): CallSessionSummary =>
  ({ id: 1, uuid: "CALL-1", agentId: 7, verificationStatus: "UNVERIFIED", status: "ONGOING", failedVerifications: 1, ...o }) as CallSessionSummary;
const changed = (cause: CallEventType, o: Partial<CallSessionSummary> = {}): AppEvent => ({ type: "CALL_CHANGED", cause, call: call(o) });

const eventually = async (check: () => boolean, ms = 1000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** Has its own suite (performance.routes.test.ts). */
const notUsed = async () => ({ statusCode: 500, body: null });

let server: Server | undefined;
let useCases: DashboardUseCases | undefined;
afterEach(() => {
  useCases?.close();
  server?.closeAllConnections();
  server?.close();
});

type Options = { limits?: Partial<StreamLimits>; clockSkewMs?: number };

async function setup(o: Options = {}) {
  const kit = makeAuthKit();
  kit.clock.now = new Date(); // tokens are issued and verified against this clock: real time, so they expire in an hour
  const repo = new FakeDashboardRepository();
  const bus = makeEventBus<AppEvent>();
  let subscribers = 0;
  useCases = makeDashboardUseCases({
    dashboardRepository: repo,
    bus: {
      subscribe(handler) {
        subscribers++;
        const off = bus.subscribe(handler);
        return () => {
          subscribers--;
          off();
        };
      },
    },
    getStaff: async ({ id }) => {
      const found = await kit.staffRepository.findSummaryById(id);
      if (!found) throw notFound("Staff not found");
      return found;
    },
    clock: () => new Date(Date.now() + (o.clockSkewMs ?? 0)),
    streamLimits: o.limits,
  });
  const routes = Router().use("/api/dashboard", makeDashboardRoutes({ controller: makeDashboardController(useCases), performanceController: { getTeamPerformance: notUsed }, policies: kit.policies }));
  const listening = await listen(routes);
  server = listening.server;
  const supervisor = await kit.addStaff("SUPERVISOR");
  return { kit, repo, bus, base: listening.base, supervisor, subscribers: () => subscribers, useCases };
}

const stream = (base: string, token: string) => fetch(`${base}/api/dashboard/stream`, { headers: { authorization: `Bearer ${token}` } });

describe("access (PRD §3.2: Supervisor and Admin only)", () => {
  const paths = ["/api/dashboard/stream", "/api/dashboard/snapshot", "/api/dashboard/callbacks"];

  for (const path of paths) {
    test(`${path}: no token, a bad token and a token in the URL are 401`, async () => {
      const { base, supervisor } = await setup();
      expect((await send(base, "GET", path)).status).toBe(401);
      expect((await send(base, "GET", path, { token: "garbage" })).status).toBe(401);
      // The token must come in the Authorization header: the same valid token in the URL is not read.
      expect((await send(base, "GET", `${path}?token=${supervisor.token}&access_token=${supervisor.token}`)).status).toBe(401);
    });

    test(`${path}: an agent is 403, a deactivated supervisor is 401`, async () => {
      const { base, kit } = await setup();
      const agent = await kit.addStaff("AGENT");
      const gone = await kit.addStaff("SUPERVISOR", { active: false });
      const denied = await send(base, "GET", path, { token: agent.token });
      expect(denied.status).toBe(403);
      expect(denied.body.error?.code).toBe("FORBIDDEN");
      expect((await send(base, "GET", path, { token: gone.token })).status).toBe(401);
    });
  }

  test("a supervisor and an admin may read the snapshot and the callbacks", async () => {
    const { base, kit, supervisor } = await setup();
    const admin = await kit.addStaff("ADMIN");
    for (const who of [supervisor, admin]) {
      for (const path of ["/api/dashboard/snapshot", "/api/dashboard/callbacks"]) expect((await send(base, "GET", path, { token: who.token })).status).toBe(200);
    }
  });

  test("a supervisor and an admin may open the stream", async () => {
    const { base, kit, supervisor } = await setup();
    const admin = await kit.addStaff("ADMIN");
    for (const who of [supervisor, admin]) {
      const res = await stream(base, who.token);
      expect(res.status).toBe(200);
      await res.body!.cancel();
    }
  });
});

describe("GET /api/dashboard/stream", () => {
  test("is a server-sent event stream with the headers proxies need", async () => {
    const { base, supervisor } = await setup();
    const res = await stream(base, supervisor.token);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toContain("no-cache");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    await res.body!.cancel();
  });

  test("the first frame is a snapshot with an id, in the REST snapshot's shape", async () => {
    const { base, repo, supervisor } = await setup();
    repo.queue = { emergency: queueGroup([new Date(Date.now() - 45_000)]), standard: queueGroup([]), ongoing: 2, onHold: 1 };
    const res = await stream(base, supervisor.token);
    const sse = frames(res);
    const first = await sse.next();
    expect(first).toMatchObject({ event: "snapshot", id: expect.any(Number) });
    const data = first!.data as { queue: { emergency: number; emergencySlaBreached: boolean }; activeCalls: number; generatedAt: string };
    expect(data.queue.emergency).toBe(1);
    expect(data.queue.emergencySlaBreached).toBe(true);
    expect(data.activeCalls).toBe(2);
    expect(new Date(data.generatedAt).toString()).not.toBe("Invalid Date");
    const rest = await send(base, "GET", "/api/dashboard/snapshot", { token: supervisor.token });
    expect(Object.keys(rest.body.data!).sort()).toEqual(Object.keys(data).sort());
    await sse.cancel();
  });

  test("the third failed verification and a fraud report arrive as alert frames; the first strikes do not", async () => {
    const { base, bus, supervisor } = await setup();
    const sse = frames(await stream(base, supervisor.token));
    await sse.next(); // snapshot
    bus.publish(changed("VERIFICATION_FAILED", { verificationStatus: "UNVERIFIED", failedVerifications: 2 }));
    bus.publish(changed("VERIFICATION_FAILED", { verificationStatus: "FAILED", failedVerifications: 3, uuid: "CALL-77", agentId: 9 }));
    bus.publish(changed("FRAUD_REPORTED", { uuid: "CALL-78", agentId: 9 }));
    const alerts: Frame[] = [];
    while (alerts.length < 2) {
      const frame = await sse.nextEvent();
      if (frame?.event === "alert") alerts.push(frame!);
    }
    expect(alerts.map((a) => (a.data as { kind: string; callUuid: string; agentId: number }).kind)).toEqual(["VERIFICATION_FAILED", "FRAUD_REPORTED"]);
    expect(alerts[0]!.data).toMatchObject({ callUuid: "CALL-77", agentId: 9, at: expect.any(String) });
    expect(alerts[1]!.id).toBeGreaterThan(alerts[0]!.id!);
    await sse.cancel();
  });

  test("a change is followed by a fresh snapshot", async () => {
    const { base, bus, repo, supervisor } = await setup({ limits: { coalesceMs: 20 } });
    const sse = frames(await stream(base, supervisor.token));
    await sse.next();
    await new Promise((r) => setTimeout(r, 30));
    repo.queue = { emergency: queueGroup([]), standard: queueGroup([]), ongoing: 9, onHold: 2 };
    bus.publish(changed("HOLD_STARTED"));
    const next = await sse.nextEvent();
    expect(next).toMatchObject({ event: "snapshot", data: { activeCalls: 9, onHold: 2 } });
    await sse.cancel();
  });

  test("a heartbeat comment keeps an idle stream alive", async () => {
    const { base, supervisor } = await setup({ limits: { heartbeatMs: 25 } });
    const sse = frames(await stream(base, supervisor.token));
    await sse.next();
    expect(await sse.next()).toEqual({ comment: "heartbeat" });
    expect(await sse.next()).toEqual({ comment: "heartbeat" });
    await sse.cancel();
  });

  test("viewers share one computation", async () => {
    const { base, repo, supervisor, kit } = await setup();
    const second = await kit.addStaff("ADMIN");
    const a = frames(await stream(base, supervisor.token));
    const b = frames(await stream(base, second.token));
    const c = frames(await stream(base, supervisor.token));
    for (const sse of [a, b, c]) expect((await sse.next())?.event).toBe("snapshot");
    expect(repo.asked.dayRanges.length).toBeLessThanOrEqual(2); // the first alone, or the first and one more for a late joiner
    await Promise.all([a.cancel(), b.cancel(), c.cancel()]);
  });

  test("a client that disconnects releases everything: no subscription, no more work", async () => {
    const { base, repo, bus, supervisor, subscribers } = await setup({ limits: { coalesceMs: 5 } });
    const sse = frames(await stream(base, supervisor.token));
    await sse.next();
    expect(subscribers()).toBe(1);
    await sse.cancel();
    await eventually(() => subscribers() === 0);
    const before = repo.asked.dayRanges.length;
    bus.publish(changed("ANSWERED"));
    await new Promise((r) => setTimeout(r, 50));
    expect(repo.asked.dayRanges.length).toBe(before);
  });

  test("a client that disconnects while the first snapshot is computed releases everything too", async () => {
    const { base, repo, supervisor, subscribers } = await setup();
    const slow = Promise.withResolvers<void>();
    const original = repo.dayStats.bind(repo);
    repo.dayStats = async (range) => {
      await slow.promise;
      return original(range);
    };
    const ctrl = new AbortController();
    const pending = fetch(`${base}/api/dashboard/stream`, { headers: { authorization: `Bearer ${supervisor.token}` }, signal: ctrl.signal }).catch(() => null);
    await eventually(() => subscribers() === 1);
    ctrl.abort();
    await pending;
    await new Promise((r) => setTimeout(r, 20));
    slow.resolve();
    await eventually(() => subscribers() === 0);
  });

  test("the stream ends when the token expires", async () => {
    // The hub's clock runs 59 min 59.9 s ahead of the token clock, so the hour-long token has 100 ms left.
    const { base, supervisor } = await setup({ clockSkewMs: 3_600_000 - 100 });
    const sse = frames(await stream(base, supervisor.token));
    await sse.next();
    expect(await sse.next(1000)).toBeNull();
  });

  test("the stream ends when the account is deactivated or loses the role", async () => {
    const { base, kit, supervisor } = await setup({ limits: { recheckMs: 20 } });
    const demoted = await kit.addStaff("SUPERVISOR");
    const a = frames(await stream(base, supervisor.token));
    const b = frames(await stream(base, demoted.token));
    await a.next();
    await b.next();
    const row = kit.staffRepository.rows.get(supervisor.id)!;
    kit.staffRepository.rows.set(supervisor.id, (await import("../../src/entities/staff/staff.entity")).Staff.restore({ ...row.snapshot(), isActive: false }));
    expect(await a.nextEvent(1000)).toBeNull();
    const row2 = kit.staffRepository.rows.get(demoted.id)!;
    kit.staffRepository.rows.set(demoted.id, (await import("../../src/entities/staff/staff.entity")).Staff.restore({ ...row2.snapshot(), role: "AGENT", agent: { employeeCode: "E1", availability: "OFFLINE", statusChangedAt: new Date(), createdAt: new Date() } }));
    expect(await b.nextEvent(1000)).toBeNull();
  });

  test("a snapshot that cannot be computed on connect is a normal JSON error, before any event", async () => {
    const { base, repo, supervisor, subscribers } = await setup();
    repo.failWith = new Error("ORA-12541 connection refused");
    const res = await stream(base, supervisor.token);
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as { success: boolean; error: { code: string; message: string } };
    expect(body).toMatchObject({ success: false, error: { code: "INTERNAL_ERROR" } });
    expect(JSON.stringify(body)).not.toContain("ORA-");
    expect(subscribers()).toBe(0);
  });

  test("a failure after the stream started does not end it", async () => {
    const { base, bus, repo, supervisor } = await setup({ limits: { coalesceMs: 5, refreshMs: 30 } });
    const sse = frames(await stream(base, supervisor.token));
    await sse.next();
    await new Promise((r) => setTimeout(r, 10));
    repo.failWith = new Error("db down");
    bus.publish(changed("ANSWERED"));
    await new Promise((r) => setTimeout(r, 20));
    repo.failWith = null;
    expect((await sse.nextEvent(1000))?.event).toBe("snapshot");
    await sse.cancel();
  });

  test("shutdown ends open streams and refuses new ones with 503", async () => {
    const { base, supervisor, useCases } = await setup();
    const sse = frames(await stream(base, supervisor.token));
    await sse.next();
    useCases.close();
    expect(await sse.next()).toBeNull();
    const refused = await send(base, "GET", "/api/dashboard/stream", { token: supervisor.token });
    expect(refused.status).toBe(503);
  });

  test("a client that stops reading is cut off and its memory is released", async () => {
    const { base, bus, supervisor, subscribers } = await setup({ limits: { maxBacklogBytes: 16 * 1024, coalesceMs: 100_000 } });
    const port = Number(new URL(base).port);
    const socket = net.connect(port, "localhost");
    await new Promise<void>((r) => socket.once("connect", () => r()));
    socket.pause();
    socket.write(`GET /api/dashboard/stream HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${supervisor.token}\r\n\r\n`);
    await eventually(() => subscribers() === 1);
    // Alerts are never coalesced, so a client that never reads makes the server's buffer for it grow until it is cut off.
    for (let i = 0; i < 200_000 && subscribers() === 1; i++) {
      bus.publish(changed("FRAUD_REPORTED", { uuid: `CALL-${i}` }));
      if (i % 500 === 0) await new Promise((r) => setTimeout(r, 1));
    }
    await eventually(() => subscribers() === 0, 3000);
    socket.destroy();
  });
});

describe("GET /api/dashboard/snapshot", () => {
  test("answers in the standard envelope with the wallboard numbers", async () => {
    const { base, repo, supervisor } = await setup();
    repo.queue = { emergency: queueGroup([]), standard: queueGroup([new Date(Date.now() - 10_000)]), ongoing: 3, onHold: 1 };
    repo.day = { ...repo.day, total: 10, ended: 6, missed: 2, cancelled: 1, failed: 1 };
    repo.tickets = { open: 4, overdue: 1, unassigned: 2 };
    repo.agents = [{ id: 1, fullName: "A", employeeCode: "E1", availability: "BUSY", statusChangedAt: new Date("2026-12-07T01:00:00Z"), currentCallUuid: "CALL-1", onHoldSince: new Date("2026-12-07T01:05:00Z") }];
    const res = await send(base, "GET", "/api/dashboard/snapshot", { token: supervisor.token });
    expect(res.status).toBe(200);
    const body = res.body as unknown as { success: boolean; server_time: string; data: Record<string, any> };
    expect(body.success).toBe(true);
    expect(new Date(body.server_time).toString()).not.toBe("Invalid Date");
    expect(body.data.queue).toMatchObject({ emergency: 0, standard: 1, emergencySlaBreached: false });
    expect(body.data.activeCalls).toBe(3);
    expect(body.data.onHold).toBe(1);
    expect(body.data.today).toMatchObject({ total: 10, abandonedRatePct: 30 });
    expect(body.data.agents.counts).toEqual({ OFFLINE: 0, AVAILABLE: 0, BUSY: 1, WRAP_UP: 0, AWAY: 0 });
    expect(body.data.agents.roster[0]).toEqual({ id: 1, fullName: "A", employeeCode: "E1", availability: "BUSY", statusChangedAt: "2026-12-07T01:00:00.000Z", currentCallUuid: "CALL-1", onHoldSince: "2026-12-07T01:05:00.000Z" });

    expect(body.data.tickets).toEqual({ open: 4, overdue: 1, unassigned: 2 });
  });

  test("a database failure is a 500 without internals", async () => {
    const { base, repo, supervisor } = await setup();
    repo.failWith = new Error("ORA-00942: table or view does not exist");
    const res = await send(base, "GET", "/api/dashboard/snapshot", { token: supervisor.token });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain("ORA-");
  });
});

describe("GET /api/dashboard/callbacks", () => {
  test("defaults: today, all calls, page 1 of 20; items use ISO dates", async () => {
    const { base, repo, supervisor } = await setup();
    repo.callbacks = {
      items: [
        { uuid: "C1", status: "MISSED", callReason: "GENERAL", callerName: "Nadia", callbackPhone: "0811", cif: "CIF-1", endedAt: new Date("2026-12-07T01:02:03Z"), ticketNumber: null },
        { uuid: "C2", status: "FAILED", callReason: "BLOCK_CARD", callerName: "Tamu", callbackPhone: null, cif: null, endedAt: new Date("2026-12-07T02:00:00Z"), ticketNumber: "TKT-1" },
      ],
      page: 1,
      pageSize: 20,
      total: 2,
    };
    const res = await send(base, "GET", "/api/dashboard/callbacks", { token: supervisor.token });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      items: [
        { uuid: "C1", status: "MISSED", callReason: "GENERAL", callerName: "Nadia", callbackPhone: "0811", cif: "CIF-1", endedAt: "2026-12-07T01:02:03.000Z", ticketNumber: null },
        { uuid: "C2", status: "FAILED", callReason: "BLOCK_CARD", callerName: "Tamu", callbackPhone: null, cif: null, endedAt: "2026-12-07T02:00:00.000Z", ticketNumber: "TKT-1" },
      ],
      page: 1,
      pageSize: 20,
      total: 2,
    });
    expect(repo.asked.callbacks[0]).toMatchObject({ handled: null, page: 1, pageSize: 20 });
  });

  test("date, handled, page and pageSize reach the query as a Jakarta day", async () => {
    const { base, repo, supervisor } = await setup();
    const res = await send(base, "GET", "/api/dashboard/callbacks?date=2026-03-31&handled=false&page=2&pageSize=5", { token: supervisor.token });
    expect(res.status).toBe(200);
    const asked = repo.asked.callbacks[0]!;
    expect(asked.from.toISOString()).toBe("2026-03-30T17:00:00.000Z");
    expect(asked.to.toISOString()).toBe("2026-03-31T17:00:00.000Z");
    expect(asked).toMatchObject({ handled: false, page: 2, pageSize: 5 });
    await send(base, "GET", "/api/dashboard/callbacks?handled=true", { token: supervisor.token });
    expect(repo.asked.callbacks[1]!.handled).toBe(true);
  });

  for (const [name, query, field] of [
    ["an impossible date", "date=2027-02-29", "date"],
    ["a date in another format", "date=31-03-2026", "date"],
    ["a timestamp", "date=2026-03-31T00:00:00Z", "date"],
    ["handled that is not a boolean", "handled=maybe", "handled"],
    ["page 0", "page=0", "page"],
    ["a page size over 100", "pageSize=101", "pageSize"],
    ["a non-numeric page", "page=abc", "page"],
  ] as const) {
    test(`${name} is a 400 VALIDATION_ERROR naming the field`, async () => {
      const { base, repo, supervisor } = await setup();
      const res = await send(base, "GET", `/api/dashboard/callbacks?${query}`, { token: supervisor.token });
      expect(res.status).toBe(400);
      expect(res.body.error?.code).toBe("VALIDATION_ERROR");
      expect(res.body.error?.details?.some((d) => d.in === "query" && d.path === field)).toBe(true);
      expect(repo.asked.callbacks).toHaveLength(0);
    });
  }
});
