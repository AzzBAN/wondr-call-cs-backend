import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Router } from "express";
import type { Server } from "node:http";
import { makePerformanceController } from "../../src/controllers/performance.controller";
import { makeDashboardRoutes } from "../../src/routes/dashboard.routes";
import { makeStaffRoutes } from "../../src/routes/staff.routes";
import { setupLogger } from "../../src/shared/logger";
import { makePerformanceUseCases } from "../../src/use-cases/performance.use-cases";
import { FakePerformanceRepository } from "../fakes/performance-repository.fake";
import { makeAuthKit } from "../policies/auth-fakes";
import { listen, send } from "./test-server";

// The real policies, controller and use cases behind a real HTTP server. Only the repository is a fake.

const NOW = new Date("2026-12-09T08:00:00Z");
const kit = makeAuthKit();
const repo = new FakePerformanceRepository();
let base = "";
let server: Server | undefined;
let supervisor = "";
let agent = { id: 0, token: "" };

beforeAll(async () => {
  setupLogger("silent");
  supervisor = (await kit.addStaff("SUPERVISOR")).token;
  agent = await kit.addStaff("AGENT");
  const performanceController = makePerformanceController(makePerformanceUseCases({ performanceRepository: repo, clock: () => NOW }));
  const routes = Router()
    .use("/api/dashboard", makeDashboardRoutes({ controller: stub(), performanceController, policies: kit.policies }))
    .use("/api/staff", makeStaffRoutes({ controller: stub(), callController: stub(), performanceController, policies: kit.policies }));
  ({ base, server } = await listen(routes));
});
afterAll(() => server?.close());
beforeEach(() => {
  repo.calls = [
    { agentId: agent.id, at: "2026-12-09T03:00:00Z", ticket: true },
    { agentId: agent.id + 1, at: "2026-12-08T03:00:00Z" },
  ];
});

/** Handlers this suite never calls. */
function stub(): never {
  return new Proxy({}, { get: () => async () => ({ statusCode: 500, body: null }) }) as never;
}

describe("GET /api/dashboard/performance", () => {
  test("200 with the team report, dates as ISO strings", async () => {
    const res = await send(base, "GET", "/api/dashboard/performance?period=today", { token: supervisor });
    expect(res.status).toBe(200);
    const { data } = res.body as { data: any };
    expect(Object.keys(data).sort()).toEqual(["agents", "categories", "from", "period", "previous", "to", "totals", "trend", "volume"]);
    expect(data).toMatchObject({
      period: "today",
      from: "2026-12-08T17:00:00.000Z",
      to: "2026-12-09T08:00:00.000Z",
      totals: { calls: 1, resolved: 0, withTicket: 1, averageHandleSec: 60 },
      previous: { from: "2026-12-07T17:00:00.000Z", to: "2026-12-08T08:00:00.000Z", calls: 1 },
      categories: [{ callReason: "GENERAL", calls: 1, resolved: 0, withTicket: 1 }],
    });
    expect(data.agents).toHaveLength(1);
    expect(data.agents[0].trend[3]).toEqual({ from: "2026-12-08T17:00:00.000Z", calls: 1, resolved: 0, withTicket: 1 });
  });

  test("the period defaults to this week; an unknown one is a 400", async () => {
    const res = await send(base, "GET", "/api/dashboard/performance", { token: supervisor });
    expect((res.body as any).data).toMatchObject({ period: "week", totals: { calls: 2 } });
    const bad = await send(base, "GET", "/api/dashboard/performance?period=year", { token: supervisor });
    expect(bad.status).toBe(400);
    expect((bad.body as any).error).toMatchObject({ code: "VALIDATION_ERROR", details: [{ in: "query", path: "period" }] });
  });
});

describe("GET /api/staff/me/performance", () => {
  test("200 with the signed-in agent's own calls; an agent id in the query changes nothing", async () => {
    const res = await send(base, "GET", `/api/staff/me/performance?period=week&agentId=${agent.id + 1}`, { token: agent.token });
    expect(res.status).toBe(200);
    const { data } = res.body as { data: any };
    expect(data.totals.calls).toBe(1);
    expect(data).not.toHaveProperty("agents");
    expect(repo.asked.at(-1)!.agentId).toBe(agent.id);
  });
});
