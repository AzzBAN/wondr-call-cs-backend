import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router } from "express";
import type { Server } from "node:http";
import { makeCallController } from "../../src/controllers/call.controller";
import { makeStaffController } from "../../src/controllers/staff.controller";
import type { StaffSummary } from "../../src/entities/staff/staff.entity";
import { makeStaffRoutes } from "../../src/routes/staff.routes";
import { notFound } from "../../src/shared/app-error";
import { setupLogger } from "../../src/shared/logger";
import type { CallUseCases } from "../../src/use-cases/call.use-cases";
import type { StaffUseCases } from "../../src/use-cases/staff.use-cases";
import { makeAuthKit } from "../policies/auth-fakes";
import { FAKE_SESSION } from "./fake-realtime";
import { listen, send } from "./test-server";

const RINA: StaffSummary = {
  id: 7,
  fullName: "Rina",
  email: "rina@bni.co.id",
  role: "AGENT",
  isActive: true,
  lastLoginAt: null,
  agent: { employeeCode: "EMP-01", availability: "OFFLINE", statusChangedAt: new Date("2026-12-02T08:00:00Z") },
};

/** Records what the controller passed to each use case. */
const seen: unknown[][] = [];
const fakeUseCases: Pick<StaffUseCases, "createStaff" | "listStaff" | "getStaff" | "updateStaff" | "deactivateStaff" | "setMyAvailability"> = {
  async createStaff(input) {
    seen.push(["createStaff", input]);
    return RINA;
  },
  async listStaff(params) {
    seen.push(["listStaff", params]);
    return { items: [RINA], page: params.page, pageSize: params.pageSize, total: 1 };
  },
  async getStaff({ id }) {
    if (id !== RINA.id) throw notFound("Staff not found");
    return RINA;
  },
  async updateStaff(input) {
    seen.push(["updateStaff", input]);
    if (input.id !== RINA.id) throw notFound("Staff not found");
    return { ...RINA, ...(input.fullName ? { fullName: input.fullName } : {}), ...(input.isActive !== undefined ? { isActive: input.isActive } : {}) };
  },
  async deactivateStaff({ id }) {
    seen.push(["deactivateStaff", { id }]);
    if (id !== RINA.id) throw notFound("Staff not found");
    return { ...RINA, isActive: false };
  },
  async setMyAvailability(input) {
    seen.push(["setMyAvailability", input]);
    return { ...RINA, id: input.staffId, agent: { employeeCode: "EMP-01", availability: input.availability, statusChangedAt: new Date("2026-12-02T09:00:00Z") } };
  },
};

/** The one call use case under /api/staff. */
const fakeCallUseCases: Pick<CallUseCases, "forceAgentOffline"> = {
  async forceAgentOffline(input) {
    seen.push(["forceAgentOffline", input]);
    if (input.agentId !== RINA.id) throw notFound("Staff not found");
    return { ...RINA, agent: { ...RINA.agent!, availability: "OFFLINE" } };
  },
};

const kit = makeAuthKit();
let server: Server;
let base = "";
let tokens = { admin: "", agent: "", supervisor: "" };
let agentId = 0;
let adminId = 0;
let supervisorId = 0;
type ErrorDetail = { in: string; path: string; message: string };
type Body = { data?: Record<string, unknown>; error?: { code: string; details?: ErrorDetail[] } };

// `staff: false` = no credentials; `as` picks the role (default ADMIN, who may do everything under /api/staff except the agent-only availability).
async function call(method: string, path: string, opts: { staff?: boolean; as?: "admin" | "agent" | "supervisor"; body?: unknown } = {}) {
  const token = opts.staff === false ? undefined : tokens[opts.as ?? "admin"];
  const res = await send(base, method, path, { token, body: opts.body });
  return { status: res.status, body: res.body as Body };
}

beforeAll(async () => {
  setupLogger("silent");
  const admin = await kit.addStaff("ADMIN");
  const agent = await kit.addStaff("AGENT");
  const supervisor = await kit.addStaff("SUPERVISOR");
  tokens = { admin: admin.token, agent: agent.token, supervisor: supervisor.token };
  ({ id: adminId } = admin);
  ({ id: agentId } = agent);
  ({ id: supervisorId } = supervisor);
  const routes = Router().use(
    "/api/staff",
    makeStaffRoutes({
      controller: makeStaffController(fakeUseCases),
      callController: makeCallController({ ...({} as CallUseCases), ...fakeCallUseCases }, { issueSession: async () => FAKE_SESSION }),
      performanceController: { getMyPerformance: async () => ({ statusCode: 500, body: null }) }, // own suite: performance.routes.test.ts
      policies: kit.policies,
    }),
  );
  ({ base, server } = await listen(routes));
});
afterAll(() => server?.close());

describe("POST /api/staff", () => {
  test("201 with the parsed body: trimmed, email lowercased, unknown keys stripped", async () => {
    const { status, body } = await call("POST", "/api/staff", {
      body: { id: 99, fullName: " Rina ", email: " Rina@BNI.co.id ", password: "s3cret-pass", role: "AGENT", employeeCode: " EMP-01 ", isActive: false },
    });
    expect(status).toBe(201);
    expect(seen.at(-1)).toEqual(["createStaff", { fullName: "Rina", email: "rina@bni.co.id", password: "s3cret-pass", role: "AGENT" }]);
    expect(body.data).toEqual(JSON.parse(JSON.stringify(RINA)));
    expect(JSON.stringify(body)).not.toContain("s3cret-pass");
  });

  test("reports every invalid field as 400 VALIDATION_ERROR", async () => {
    const { status, body } = await call("POST", "/api/staff", { body: { fullName: "", email: "not-an-email", password: "short", role: "BOSS" } });
    expect(status).toBe(400);
    expect(body.error?.code).toBe("VALIDATION_ERROR");
    expect(body.error?.details?.map((d) => d.path).sort()).toEqual(["email", "fullName", "password", "role"]);
  });

  test("checks identity before validation", async () => {
    expect((await call("POST", "/api/staff", { staff: false, body: {} })).status).toBe(401);
  });
});

describe("GET /api/staff", () => {
  test("list passes filters; bad role is 400", async () => {
    const { status } = await call("GET", "/api/staff?role=ADMIN&q=rina&page=2");
    expect(status).toBe(200);
    expect(seen.at(-1)).toEqual(["listStaff", { q: "rina", role: "ADMIN", page: 2, pageSize: 20 }]);
    expect((await call("GET", "/api/staff?role=BOSS")).status).toBe(400);
  });

  test("detail coerces the id; unknown is 404, non-numeric is 400", async () => {
    expect((await call("GET", "/api/staff/7")).body.data).toMatchObject({ id: 7, agent: { employeeCode: "EMP-01" } });
    expect((await call("GET", "/api/staff/8")).status).toBe(404);
    expect((await call("GET", "/api/staff/abc")).status).toBe(400);
  });
});

describe("PATCH / DELETE /api/staff/:id and PUT /api/staff/me/availability", () => {
  test("PATCH /api/staff/:id validates non-empty body and updates fields", async () => {
    expect((await call("PATCH", "/api/staff/7", { body: {} })).status).toBe(400);

    const { status, body } = await call("PATCH", "/api/staff/7", {
      body: { fullName: " Rina Putri ", email: " RINA2@bni.co.id ", isActive: false },
    });
    expect(status).toBe(200);
    expect(seen.at(-1)).toEqual(["updateStaff", { id: 7, fullName: "Rina Putri", email: "rina2@bni.co.id", isActive: false }]);
    expect(body.data).toMatchObject({ id: 7, fullName: "Rina Putri", isActive: false });
    expect((await call("PATCH", "/api/staff/99", { body: { fullName: "Ghost" } })).status).toBe(404);
  });

  test("DELETE /api/staff/:id soft-deactivates staff", async () => {
    const { status, body } = await call("DELETE", "/api/staff/7");
    expect(status).toBe(200);
    expect(seen.at(-1)).toEqual(["deactivateStaff", { id: 7 }]);
    expect(body.data).toMatchObject({ id: 7, isActive: false });
    expect((await call("DELETE", "/api/staff/99")).status).toBe(404);
  });

  test("PUT /api/staff/me/availability routes ahead of /:id and rejects BUSY", async () => {
    const { status, body } = await call("PUT", "/api/staff/me/availability", {
      as: "agent",
      body: { availability: "AVAILABLE" },
    });
    expect(status).toBe(200);
    expect(seen.at(-1)).toEqual(["setMyAvailability", { staffId: agentId, availability: "AVAILABLE" }]);
    expect(body.data).toMatchObject({ id: agentId, agent: { availability: "AVAILABLE" } });

    expect((await call("PUT", "/api/staff/me/availability", { as: "agent", body: { availability: "BUSY" } })).status).toBe(400);
    expect((await call("PUT", "/api/staff/me/availability", { staff: false, body: { availability: "OFFLINE" } })).status).toBe(401);
  });
});

describe("POST /api/staff/:id/force-offline", () => {
  test("passes the actor from the token (id and role), the agent id from the path and the flag from the body", async () => {
    const supervisor = await call("POST", "/api/staff/7/force-offline", { as: "supervisor", body: { endActiveCall: true } });
    expect(supervisor.status).toBe(200);
    expect(seen.at(-1)).toEqual(["forceAgentOffline", { actor: { staffId: supervisorId, role: "SUPERVISOR" }, agentId: 7, endActiveCall: true }]);
    expect(supervisor.body.data).toMatchObject({ id: 7, agent: { availability: "OFFLINE" } });

    await call("POST", "/api/staff/7/force-offline", { as: "admin" }); // no body at all
    expect(seen.at(-1)).toEqual(["forceAgentOffline", { actor: { staffId: adminId, role: "ADMIN" }, agentId: 7, endActiveCall: false }]);
  });

  test("an actor in the body is ignored, a bad flag or id is 400, an unknown agent 404", async () => {
    await call("POST", "/api/staff/7/force-offline", { as: "supervisor", body: { actor: { staffId: 1, role: "ADMIN" }, endActiveCall: false } });
    expect(seen.at(-1)).toEqual(["forceAgentOffline", { actor: { staffId: supervisorId, role: "SUPERVISOR" }, agentId: 7, endActiveCall: false }]);
    expect((await call("POST", "/api/staff/7/force-offline", { body: { endActiveCall: "yes" } })).status).toBe(400);
    expect((await call("POST", "/api/staff/abc/force-offline", {})).status).toBe(400);
    expect((await call("POST", "/api/staff/99/force-offline", {})).status).toBe(404);
  });

  test("an agent cannot force anyone offline", async () => {
    const before = seen.length;
    expect((await call("POST", "/api/staff/7/force-offline", { as: "agent" })).status).toBe(403);
    expect(seen.length).toBe(before);
  });
});

describe("staff response", () => {
  test("agents carry statusChangedAt and nothing secret", async () => {
    const { body } = await call("GET", "/api/staff/7");
    expect(body.data).toEqual({
      id: 7,
      fullName: "Rina",
      email: "rina@bni.co.id",
      role: "AGENT",
      isActive: true,
      lastLoginAt: null,
      agent: { employeeCode: "EMP-01", availability: "OFFLINE", statusChangedAt: "2026-12-02T08:00:00.000Z" },
    });
  });
});
