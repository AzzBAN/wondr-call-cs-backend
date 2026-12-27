import { describe, expect, test } from "bun:test";
import { makeEventBus } from "../../src/shared/event-bus";
import { setupLogger } from "../../src/shared/logger";
import type { AppEvent } from "../../src/use-cases/app-events";
import { makeDashboardUseCases } from "../../src/use-cases/dashboard.use-cases";
import { FakeDashboardRepository, queueGroup } from "../fakes/dashboard-repository.fake";

setupLogger("silent");

const NOW = new Date("2026-12-07T08:00:00Z"); // 15:00 in Jakarta
const ago = (sec: number) => new Date(NOW.getTime() - sec * 1000);

function setup(now: Date = NOW) {
  const repo = new FakeDashboardRepository();
  const useCases = makeDashboardUseCases({
    dashboardRepository: repo,
    bus: makeEventBus<AppEvent>(),
    getStaff: async () => {
      throw new Error("not used");
    },
    clock: () => now,
  });
  return { repo, useCases };
}

describe("getSnapshot: queue", () => {
  test("splits emergency and standard and works out waits from the clock", async () => {
    const { repo, useCases } = setup();
    repo.queue = { emergency: queueGroup([ago(10), ago(20)]), standard: queueGroup([ago(100)]), ongoing: 0, onHold: 0 };
    const { queue } = await useCases.getSnapshot();
    expect(queue.emergency).toBe(2);
    expect(queue.standard).toBe(1);
    expect(queue.longestWaitSec).toBe(100);
    expect(queue.averageWaitSec).toBe(43.3); // (10 + 20 + 100) / 3, one decimal
  });

  test("an empty queue is zeros, not NaN", async () => {
    const { useCases } = setup();
    const { queue } = await useCases.getSnapshot();
    expect(queue).toMatchObject({ emergency: 0, standard: 0, averageWaitSec: 0, longestWaitSec: 0, emergencySlaBreached: false, calls: [] });
  });

  test("the emergency SLA is breached only when an emergency call waited MORE than 30 seconds", async () => {
    const { repo, useCases } = setup();
    repo.queue = { emergency: queueGroup([ago(30)]), standard: queueGroup([ago(500)]), ongoing: 0, onHold: 0 };
    expect((await useCases.getSnapshot()).queue.emergencySlaBreached).toBe(false);
    repo.queue = { emergency: queueGroup([ago(31), ago(5)]), standard: queueGroup([]), ongoing: 0, onHold: 0 };
    expect((await useCases.getSnapshot()).queue.emergencySlaBreached).toBe(true);
  });

  test("a long standard wait alone never breaches the emergency SLA", async () => {
    const { repo, useCases } = setup();
    repo.queue = { emergency: queueGroup([]), standard: queueGroup([ago(900)]), ongoing: 0, onHold: 0 };
    expect((await useCases.getSnapshot()).queue.emergencySlaBreached).toBe(false);
  });

  test("lists the head of the queue with position, priority and wait, asking for 50", async () => {
    const { repo, useCases } = setup();
    repo.head = [
      { uuid: "A", position: 1, callReason: "BLOCK_CARD", callerType: "GUEST", queuedAt: ago(42.6) },
      { uuid: "B", position: 2, callReason: "FRAUD_REPORT", callerType: "AUTHENTICATED", queuedAt: ago(7) },
      { uuid: "C", position: 3, callReason: "GENERAL", callerType: "AUTHENTICATED", queuedAt: ago(90) },
      { uuid: "D", position: 4, callReason: "LOGIN_ISSUE", callerType: "GUEST", queuedAt: new Date(NOW.getTime() + 2000) },
      { uuid: "E", position: 5, callReason: "FAILED_TRANSACTION", callerType: "GUEST", queuedAt: ago(3) },
    ];
    const { queue } = await useCases.getSnapshot();
    expect(repo.asked.queueHeadLimit).toEqual([50]);
    expect(queue.calls).toEqual([
      { uuid: "A", position: 1, callReason: "BLOCK_CARD", priority: "EMERGENCY", callerType: "GUEST", waitSec: 42, status: "QUEUED" },
      { uuid: "B", position: 2, callReason: "FRAUD_REPORT", priority: "EMERGENCY", callerType: "AUTHENTICATED", waitSec: 7, status: "QUEUED" },
      { uuid: "C", position: 3, callReason: "GENERAL", priority: "STANDARD", callerType: "AUTHENTICATED", waitSec: 90, status: "QUEUED" },
      { uuid: "D", position: 4, callReason: "LOGIN_ISSUE", priority: "STANDARD", callerType: "GUEST", waitSec: 0, status: "QUEUED" }, // clock skew never shows a negative wait
      { uuid: "E", position: 5, callReason: "FAILED_TRANSACTION", priority: "EMERGENCY", callerType: "GUEST", waitSec: 3, status: "QUEUED" },
    ]);
  });

  test("activeCalls counts ONGOING calls and onHold counts held calls separately", async () => {
    const { repo, useCases } = setup();
    repo.queue = { emergency: queueGroup([]), standard: queueGroup([]), ongoing: 6, onHold: 2 };
    const snap = await useCases.getSnapshot();
    expect(snap.activeCalls).toBe(6);
    expect(snap.onHold).toBe(2);
  });
});

describe("getSnapshot: today", () => {
  test("asks for the Jakarta day that contains now", async () => {
    const { repo, useCases } = setup(new Date("2026-12-06T17:30:00Z")); // 00:30 on the 7th in Jakarta
    await useCases.getSnapshot();
    expect(repo.asked.dayRanges[0]!.from.toISOString()).toBe("2026-12-06T17:00:00.000Z");
    expect(repo.asked.dayRanges[0]!.to.toISOString()).toBe("2026-12-07T17:00:00.000Z");
  });

  test("the day before 17:00 UTC is still the previous Jakarta day", async () => {
    const { repo, useCases } = setup(new Date("2026-12-06T16:59:59Z"));
    await useCases.getSnapshot();
    expect(repo.asked.dayRanges[0]!.from.toISOString()).toBe("2026-12-05T17:00:00.000Z");
  });

  test("abandoned rate is (missed + cancelled) / all calls of the day, one decimal", async () => {
    const { repo, useCases } = setup();
    repo.day = { ...repo.day, total: 30, ended: 20, missed: 5, cancelled: 3, failed: 2 };
    const { today } = await useCases.getSnapshot();
    expect(today).toMatchObject({ total: 30, ended: 20, missed: 5, cancelled: 3, failed: 2, abandonedRatePct: 26.7 });
  });

  test("a day without calls has rate 0 and no averages", async () => {
    const { useCases } = setup();
    const { today } = await useCases.getSnapshot();
    expect(today).toMatchObject({ total: 0, abandonedRatePct: 0, averageHandleSec: null, averageAnswerSec: { emergency: null, standard: null } });
  });

  test("averages are rounded to one decimal", async () => {
    const { repo, useCases } = setup();
    repo.day = { ...repo.day, total: 3, ended: 3, averageHandleSec: 301.2345, averageAnswerEmergencySec: 12.349, averageAnswerStandardSec: 80 };
    const { today } = await useCases.getSnapshot();
    expect(today.averageHandleSec).toBe(301.2);
    expect(today.averageAnswerSec).toEqual({ emergency: 12.3, standard: 80 });
  });
});

describe("getSnapshot: agents and tickets", () => {
  test("counts every availability, including zero, and keeps the roster", async () => {
    const { repo, useCases } = setup();
    const at = ago(60);
    const heldAt = ago(25);
    repo.agents = [
      { id: 1, fullName: "A", employeeCode: "E1", availability: "AVAILABLE", statusChangedAt: at, currentCallUuid: null, onHoldSince: null },
      { id: 2, fullName: "B", employeeCode: "E2", availability: "BUSY", statusChangedAt: at, currentCallUuid: "CALL-1", onHoldSince: heldAt },
      { id: 3, fullName: "C", employeeCode: "E3", availability: "AVAILABLE", statusChangedAt: at, currentCallUuid: null, onHoldSince: null },
    ];
    const { agents } = await useCases.getSnapshot();
    expect(agents.counts).toEqual({ OFFLINE: 0, AVAILABLE: 2, BUSY: 1, WRAP_UP: 0, AWAY: 0 });
    expect(agents.roster).toHaveLength(3);
    expect(agents.roster[1]).toEqual({ id: 2, fullName: "B", employeeCode: "E2", availability: "BUSY", statusChangedAt: at, currentCallUuid: "CALL-1", onHoldSince: heldAt });
  });

  test("tickets come from the repository, with the clock deciding what is overdue", async () => {
    const { repo, useCases } = setup();
    repo.tickets = { open: 9, overdue: 2, unassigned: 4 };
    const { tickets } = await useCases.getSnapshot();
    expect(tickets).toEqual({ open: 9, overdue: 2, unassigned: 4 });
    expect(repo.asked.ticketNow).toEqual([NOW]);
  });

  test("stamps generatedAt", async () => {
    const { useCases } = setup();
    expect((await useCases.getSnapshot()).generatedAt).toEqual(NOW);
  });

  test("a failing query fails the snapshot", async () => {
    const { repo, useCases } = setup();
    repo.failWith = new Error("ORA-03113");
    await expect(useCases.getSnapshot()).rejects.toThrow("ORA-03113");
  });
});

describe("listCallbacks", () => {
  test("defaults to today in Jakarta, newest first from page 1", async () => {
    const { repo, useCases } = setup(new Date("2026-12-06T17:30:00Z"));
    await useCases.listCallbacks({ date: null, handled: null, page: 1, pageSize: 20 });
    const asked = repo.asked.callbacks[0]!;
    expect(asked.from.toISOString()).toBe("2026-12-06T17:00:00.000Z");
    expect(asked.to.toISOString()).toBe("2026-12-07T17:00:00.000Z");
    expect(asked).toMatchObject({ handled: null, page: 1, pageSize: 20 });
  });

  test("a given date is that Jakarta day", async () => {
    const { repo, useCases } = setup();
    await useCases.listCallbacks({ date: "2026-03-31", handled: false, page: 3, pageSize: 10 });
    const asked = repo.asked.callbacks[0]!;
    expect(asked.from.toISOString()).toBe("2026-03-30T17:00:00.000Z");
    expect(asked.to.toISOString()).toBe("2026-03-31T17:00:00.000Z");
    expect(asked).toMatchObject({ handled: false, page: 3, pageSize: 10 });
  });

  test("returns the repository page unchanged", async () => {
    const { repo, useCases } = setup();
    repo.callbacks = {
      items: [{ uuid: "C1", status: "MISSED", callReason: "GENERAL", callerName: "Nadia", callbackPhone: "0811", cif: "CIF-1", endedAt: ago(10), ticketNumber: null }],
      page: 1,
      pageSize: 20,
      total: 1,
    };
    expect(await useCases.listCallbacks({ date: null, handled: null, page: 1, pageSize: 20 })).toEqual(repo.callbacks);
  });

  test("an impossible date is a 400, not a query", async () => {
    const { repo, useCases } = setup();
    await expect(useCases.listCallbacks({ date: "2027-02-29", handled: null, page: 1, pageSize: 20 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(repo.asked.callbacks).toHaveLength(0);
  });
});
