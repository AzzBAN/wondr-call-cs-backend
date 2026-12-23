import { describe, expect, test } from "bun:test";
import { makePerformanceUseCases } from "../../src/use-cases/performance.use-cases";
import { FakePerformanceRepository, type FakeHandledCall } from "../fakes/performance-repository.fake";

const NOW = new Date("2026-12-09T08:00:00Z"); // Wednesday 9 December, 15:00 in Jakarta

function setup(calls: FakeHandledCall[] = [], now: Date = NOW) {
  const repo = new FakePerformanceRepository();
  repo.calls = calls;
  return { repo, useCases: makePerformanceUseCases({ performanceRepository: repo, clock: () => now }) };
}

describe("totals", () => {
  test("a call without a ticket was resolved on the call; handle time is the average duration", async () => {
    const { useCases } = setup([
      { agentId: 1, at: "2026-12-07T03:00:00Z", durationSec: 100 },
      { agentId: 2, at: "2026-12-08T03:00:00Z", durationSec: 201, ticket: true },
      { agentId: 2, at: "2026-12-09T03:00:00Z", durationSec: 100 },
    ]);
    const report = await useCases.getTeamPerformance({ period: "week" });
    expect(report.totals).toEqual({ calls: 3, resolved: 2, withTicket: 1, averageHandleSec: 133.7 });
    expect(report.from).toEqual(new Date("2026-12-06T17:00:00Z"));
    expect(report.to).toEqual(NOW);
  });

  test("a call without a stored duration does not pull the handle time down", async () => {
    const { useCases } = setup([
      { agentId: 1, at: "2026-12-09T03:00:00Z", durationSec: 100 },
      { agentId: 1, at: "2026-12-09T03:00:00Z", durationSec: null },
    ]);
    expect((await useCases.getTeamPerformance({ period: "today" })).totals).toMatchObject({ calls: 2, averageHandleSec: 100 });
  });

  test("no calls is zeros and a null handle time, not NaN", async () => {
    const report = await setup().useCases.getTeamPerformance({ period: "today" });
    expect(report.totals).toEqual({ calls: 0, resolved: 0, withTicket: 0, averageHandleSec: null });
    expect(report.categories).toEqual([]);
    expect(report.agents).toEqual([]);
  });
});

describe("previous", () => {
  test("covers only the same elapsed span of the period before", async () => {
    const { useCases } = setup([
      { agentId: 1, at: "2026-12-08T07:59:59Z", durationSec: 30 }, // yesterday, before 15:00
      { agentId: 1, at: "2026-12-08T08:00:00Z" }, // yesterday at 15:00: not reached yet today
    ]);
    const { previous } = await useCases.getTeamPerformance({ period: "today" });
    expect(previous).toEqual({
      from: new Date("2026-12-07T17:00:00Z"),
      to: new Date("2026-12-08T08:00:00Z"),
      calls: 1, resolved: 1, withTicket: 0, averageHandleSec: 30,
    });
  });

  test("a longer month never compares with more than the whole month before", async () => {
    // 31 March against February (28 days): February ends where March starts.
    const { useCases } = setup([{ agentId: 1, at: "2027-02-28T16:59:59Z" }, { agentId: 1, at: "2027-02-28T17:00:00Z" }], new Date("2027-03-31T08:00:00Z"));
    const report = await useCases.getTeamPerformance({ period: "month" });
    expect(report.previous.to).toEqual(new Date("2027-02-28T17:00:00Z"));
    expect(report.previous.calls).toBe(1);
    expect(report.totals.calls).toBe(1);
  });
});

describe("volume", () => {
  test("today: one bucket per Jakarta hour up to now, empty hours included", async () => {
    const { useCases } = setup([
      { agentId: 1, at: "2026-12-08T17:30:00Z" },
      { agentId: 1, at: "2026-12-09T07:59:00Z", ticket: true },
    ]);
    const { volume } = await useCases.getTeamPerformance({ period: "today" });
    expect(volume).toHaveLength(15); // 00:00 up to 14:00; the hour of 15:00 has just begun
    expect(volume[0]).toEqual({ from: new Date("2026-12-08T17:00:00Z"), calls: 1, resolved: 1, withTicket: 0 });
    expect(volume[1]!.calls).toBe(0);
    expect(volume[14]).toEqual({ from: new Date("2026-12-09T07:00:00Z"), calls: 1, resolved: 0, withTicket: 1 });
  });

  test("week: one bucket per day from Monday", async () => {
    const { useCases } = setup([{ agentId: 1, at: "2026-12-07T18:00:00Z" }]); // Tuesday 01:00 in Jakarta
    const { volume } = await useCases.getTeamPerformance({ period: "week" });
    expect(volume.map((b) => b.calls)).toEqual([0, 1, 0]);
  });

  test("month: blocks of seven days from the 1st", async () => {
    const { useCases } = setup([{ agentId: 1, at: "2026-12-07T16:59:59Z" }, { agentId: 1, at: "2026-12-07T17:00:00Z" }, { agentId: 1, at: "2026-12-09T07:00:00Z" }]);
    const { volume } = await useCases.getTeamPerformance({ period: "month" });
    expect(volume.map((b) => b.from.toISOString())).toEqual(["2026-11-30T17:00:00.000Z", "2026-12-07T17:00:00.000Z"]);
    expect(volume.map((b) => b.calls)).toEqual([1, 2]);
  });
});

test("trend: the last four periods, oldest first, whole earlier periods and this one so far", async () => {
  const { useCases } = setup([
    { agentId: 1, at: "2026-11-15T16:00:00Z" }, // Sunday 15 Nov: five weeks back, outside
    { agentId: 1, at: "2026-11-15T17:00:00Z", ticket: true }, // Monday 16 Nov
    { agentId: 1, at: "2026-12-06T16:00:00Z" }, // last Sunday: after last week's comparison span
    { agentId: 1, at: "2026-12-09T03:00:00Z" },
  ]);
  const { trend, previous } = await useCases.getTeamPerformance({ period: "week" });
  expect(trend).toEqual([
    { from: new Date("2026-11-15T17:00:00Z"), calls: 1, resolved: 0, withTicket: 1 },
    { from: new Date("2026-11-22T17:00:00Z"), calls: 0, resolved: 0, withTicket: 0 },
    { from: new Date("2026-11-29T17:00:00Z"), calls: 1, resolved: 1, withTicket: 0 },
    { from: new Date("2026-12-06T17:00:00Z"), calls: 1, resolved: 1, withTicket: 0 },
  ]);
  expect(previous.calls).toBe(0);
});

test("categories: current period only, highest ticket share first", async () => {
  const at = "2026-12-09T03:00:00Z";
  const { useCases } = setup([
    { agentId: 1, at, reason: "GENERAL" },
    { agentId: 2, at, reason: "GENERAL", ticket: true },
    { agentId: 1, at, reason: "BLOCK_CARD", ticket: true },
    { agentId: 1, at: "2026-12-08T03:00:00Z", reason: "LOGIN_ISSUE" },
  ]);
  expect((await useCases.getTeamPerformance({ period: "today" })).categories).toEqual([
    { callReason: "BLOCK_CARD", calls: 1, resolved: 0, withTicket: 1 },
    { callReason: "GENERAL", calls: 2, resolved: 1, withTicket: 1 },
  ]);
});

test("agents: who handled calls in the period, best resolved share first, then most calls, each with a trend", async () => {
  const at = "2026-12-09T03:00:00Z";
  const { useCases } = setup([
    { agentId: 1, at, ticket: true },
    { agentId: 2, at, durationSec: 40 },
    { agentId: 3, at },
    { agentId: 3, at },
    { agentId: 2, at: "2026-12-08T03:00:00Z", ticket: true },
    { agentId: 4, at: "2026-12-08T03:00:00Z" }, // nothing today
  ]);
  const { agents } = await useCases.getTeamPerformance({ period: "today" });
  expect(agents.map((a) => a.id)).toEqual([3, 2, 1]);
  expect(agents[1]).toMatchObject({ id: 2, fullName: "Agent 2", employeeCode: "AGT-000002", calls: 1, resolved: 1, withTicket: 0, averageHandleSec: 40 });
  expect(agents[1]!.trend.map((t) => [t.calls, t.resolved])).toEqual([[0, 0], [0, 0], [1, 0], [1, 1]]);
});

test("getMyPerformance: only the agent's own calls, and no team list", async () => {
  const at = "2026-12-09T03:00:00Z";
  const { repo, useCases } = setup([{ agentId: 1, at }, { agentId: 2, at }]);
  const report = await useCases.getMyPerformance({ agentId: 2, period: "today" });
  expect(repo.asked.map((a) => a.agentId)).toEqual([2]);
  expect(report.totals.calls).toBe(1);
  expect(report).not.toHaveProperty("agents");
});

test("exactly at the start of a period there is one empty bucket", async () => {
  const report = await setup([], new Date("2026-12-06T17:00:00Z")).useCases.getTeamPerformance({ period: "week" });
  expect(report.totals.calls).toBe(0);
  expect(report.volume).toEqual([{ from: new Date("2026-12-06T17:00:00Z"), calls: 0, resolved: 0, withTicket: 0 }]);
});
