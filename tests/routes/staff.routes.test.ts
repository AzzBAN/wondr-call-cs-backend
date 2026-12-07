import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router } from "express";
import type { Server } from "node:http";
import { createApp } from "../../src/app";
import { makeStaffController } from "../../src/controllers/staff.controller";
import type { StaffSummary } from "../../src/entities/staff/staff.entity";
import { devStaffAuth } from "../../src/policies/dev-auth";
import { makeStaffRoutes } from "../../src/routes/staff.routes";
import { notFound } from "../../src/shared/app-error";
import { setupLogger } from "../../src/shared/logger";
import type { StaffUseCases } from "../../src/use-cases/staff.use-cases";

const RINA: StaffSummary = {
  id: 7,
  fullName: "Rina",
  email: "rina@bni.co.id",
  role: "AGENT",
  isActive: true,
  lastLoginAt: null,
  agent: { employeeCode: "EMP-01", availability: "OFFLINE" },
};

/** Records what the controller passed to each use case. */
const seen: unknown[][] = [];
const fakeUseCases: StaffUseCases = {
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
    return { ...RINA, id: input.staffId, agent: { employeeCode: "EMP-01", availability: input.availability } };
  },
};

let server: Server;
let base = "";
type ErrorDetail = { in: string; path: string; message: string };
type Body = { data?: Record<string, unknown>; error?: { code: string; details?: ErrorDetail[] } };

async function call(method: string, path: string, opts: { staff?: boolean; body?: unknown } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.staff !== false) headers["x-dev-staff-id"] = "1";
  const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  return { status: res.status, body: (await res.json()) as Body };
}

beforeAll(async () => {
  setupLogger("silent");
  const routes = Router().use("/api/staff", makeStaffRoutes({ controller: makeStaffController(fakeUseCases), guard: devStaffAuth }));
  const app = createApp({ corsOrigins: [], nodeEnv: "test", routes });
  const listening = Promise.withResolvers<void>();
  server = app.listen(0, () => listening.resolve());
  await listening.promise;
  const addr = server.address();
  base = `http://localhost:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(() => server?.close());

describe("POST /api/staff", () => {
  test("201 with the parsed body: trimmed, email lowercased, unknown keys stripped", async () => {
    const { status, body } = await call("POST", "/api/staff", {
      body: { id: 99, fullName: " Rina ", email: " Rina@BNI.co.id ", password: "s3cret-pass", role: "AGENT", employeeCode: " EMP-01 ", isActive: false },
    });
    expect(status).toBe(201);
    expect(seen.at(-1)).toEqual(["createStaff", { fullName: "Rina", email: "rina@bni.co.id", password: "s3cret-pass", role: "AGENT", employeeCode: "EMP-01" }]);
    expect(body.data).toEqual({ ...RINA });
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
      body: { availability: "AVAILABLE" },
    });
    expect(status).toBe(200);
    expect(seen.at(-1)).toEqual(["setMyAvailability", { staffId: 1, availability: "AVAILABLE" }]);
    expect(body.data).toMatchObject({ id: 1, agent: { availability: "AVAILABLE" } });

    expect((await call("PUT", "/api/staff/me/availability", { body: { availability: "BUSY" } })).status).toBe(400);
    expect((await call("PUT", "/api/staff/me/availability", { staff: false, body: { availability: "OFFLINE" } })).status).toBe(401);
  });
});
