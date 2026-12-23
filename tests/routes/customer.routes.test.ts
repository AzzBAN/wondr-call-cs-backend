import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router } from "express";
import type { Server } from "node:http";
import { makeCustomerController, type CustomerController } from "../../src/controllers/customer.controller";
import type { CustomerSummary } from "../../src/entities/customer/customer.entity";
import type { StaffCallSummary } from "../../src/use-cases/call.use-cases";
import { CustomerHasCalls, DuplicateCustomer } from "../../src/entities/customer/customer.errors";
import { makeCustomerRoutes } from "../../src/routes/customer.routes";
import { notFound } from "../../src/shared/app-error";
import { setupLogger } from "../../src/shared/logger";
import type { CustomerUseCases } from "../../src/use-cases/customer.use-cases";
import { makeAuthKit } from "../policies/auth-fakes";
import { listen, send } from "./test-server";

const T0 = new Date("2026-12-02T08:00:00Z");
const CUSTOMERS: CustomerSummary[] = [
  { id: 1, cif: "SIM-CIF-01", wondrUserId: "SIM-USER-01", fullName: "Nadia Putri", phone: "080000000001" },
  { id: 2, cif: "SIM-CIF-02", wondrUserId: null, fullName: "Andi Pratama", phone: "080000000002" },
];

const SAMPLE_CALL: StaffCallSummary = {
  id: 9,
  uuid: "SIM-CALL-01",
  callerType: "AUTHENTICATED",
  customerId: 1,
  customer: CUSTOMERS[0]!,
  deviceId: "dev-1",
  guestName: null,
  guestPhone: null,
  callReason: "GENERAL",
  verificationStatus: "LOGGED_IN",
  failedVerifications: 0,
  transactionCheckPassed: false,
  verifiedBy: null,
  verifiedAt: null,
  agentId: null,
  status: "QUEUED",
  queuedAt: T0,
  answeredAt: null,
  endedAt: null,
  durationSec: null,
  endedBy: null,
  agentNotes: null,
  candidateType: null,
  heldAt: null,
};


const seen: unknown[][] = [];
const fakeUseCases: Pick<CustomerUseCases, keyof CustomerController> = {
  async createCustomer(input) {
    seen.push(["createCustomer", input]);
    if (CUSTOMERS.some((c) => c.cif === input.cif)) throw new DuplicateCustomer(input.cif);
    return { id: 3, cif: input.cif, wondrUserId: input.wondrUserId ?? null, fullName: input.fullName, phone: input.phone ?? null };
  },
  async listCustomers({ q, page, pageSize }) {
    const s = q?.toLowerCase();
    const hits = CUSTOMERS.filter((c) => !s || c.fullName.toLowerCase().includes(s));
    return { items: hits.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: hits.length };
  },
  async getCustomer({ cif }) {
    const c = CUSTOMERS.find((x) => x.cif === cif);
    if (!c) throw notFound("Customer not found");
    return c;
  },
  async updateCustomer({ cif, ...patch }) {
    seen.push(["updateCustomer", { cif, ...patch }]);
    const c = CUSTOMERS.find((x) => x.cif === cif);
    if (!c) throw notFound("Customer not found");
    return {
      ...c,
      ...(patch.fullName !== undefined ? { fullName: patch.fullName } : {}),
      ...(patch.phone !== undefined ? { phone: patch.phone } : {}),
      ...(patch.wondrUserId !== undefined ? { wondrUserId: patch.wondrUserId } : {}),
    };
  },
  async deleteCustomer({ cif }) {
    seen.push(["deleteCustomer", { cif }]);
    const c = CUSTOMERS.find((x) => x.cif === cif);
    if (!c) throw notFound("Customer not found");
    if (cif === "SIM-CIF-01") throw new CustomerHasCalls(cif);
    return { cif, deleted: true };
  },
  async listCustomerCalls(input) {
    seen.push(["listCustomerCalls", input]);
    const c = CUSTOMERS.find((x) => x.cif === input.cif);
    if (!c) throw notFound("Customer not found");
    return { items: [SAMPLE_CALL], page: input.page, pageSize: input.pageSize, total: 1 };
  },
};

const kit = makeAuthKit();
let server: Server;
let base = "";
let tokens = { admin: "", agent: "" };
/** Standard response envelope, loosely typed for assertions. */
type Body = { data: { items?: Record<string, unknown>[] } & Record<string, unknown>; error: { code: string } };
const request = async (method: string, path: string, opts: { staff?: boolean; admin?: boolean; body?: unknown } = {}): Promise<{ status: number; body: Body }> => {
  const token = opts.staff === false ? undefined : opts.admin === false ? tokens.agent : tokens.admin;
  const res = await send(base, method, path, { token, body: opts.body });
  return { status: res.status, body: res.body as Body };
};
// Reads are open to every staff role; the write tests below run as ADMIN.
const get = (path: string, staff = true) => request("GET", path, { staff });

beforeAll(async () => {
  setupLogger("silent");
  tokens = { admin: (await kit.addStaff("ADMIN")).token, agent: (await kit.addStaff("AGENT")).token };
  const routes = Router().use("/api/customers", makeCustomerRoutes({ controller: makeCustomerController(fakeUseCases), policies: kit.policies }));
  ({ base, server } = await listen(routes));
});
afterAll(() => server?.close());

describe("GET /api/customers", () => {
  test("lists with paging and the response DTO shape (no wondrUserId leak)", async () => {
    const { status, body } = await get("/api/customers?pageSize=1");
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ page: 1, pageSize: 1, total: 2 });
    expect(body.data.items).toEqual([
      { id: 1, cif: "SIM-CIF-01", fullName: "Nadia Putri", phone: "080000000001", hasWondrAccount: true },
    ]);
  });
  test("searches by name", async () => {
    const { body } = await get("/api/customers?q=andi");
    expect(body.data.items?.map((c) => c.cif)).toEqual(["SIM-CIF-02"]);
  });
  test("bad paging is 400", async () => {
    const { status, body } = await get("/api/customers?pageSize=500");
    expect(status).toBe(400);
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });
  test("requires staff", async () => {
    expect((await get("/api/customers", false)).status).toBe(401);
  });
});

describe("GET /api/customers/:cif", () => {
  test("returns one customer", async () => {
    const { status, body } = await get("/api/customers/SIM-CIF-02");
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ cif: "SIM-CIF-02", hasWondrAccount: false });
  });
  test("unknown CIF is 404", async () => {
    const { status, body } = await get("/api/customers/NOPE");
    expect(status).toBe(404);
    expect(body.error.code).toBe("NOT_FOUND");
  });
});

describe("POST / PATCH / DELETE /api/customers & GET /api/customers/:cif/calls", () => {
  test("POST /api/customers returns 201 and maps duplicate CIF to 409", async () => {
    const { status, body } = await request("POST", "/api/customers", {
      body: { cif: " SIM-CIF-03 ", fullName: " Budi Santoso ", phone: " 0813 ", wondrUserId: " U-3 " },
    });
    expect(status).toBe(201);
    expect(seen.at(-1)).toEqual(["createCustomer", { cif: "SIM-CIF-03", fullName: "Budi Santoso", phone: "0813", wondrUserId: "U-3" }]);
    expect(body.data).toEqual({ id: 3, cif: "SIM-CIF-03", fullName: "Budi Santoso", phone: "0813", hasWondrAccount: true });

    const dup = await request("POST", "/api/customers", { body: { cif: "SIM-CIF-01", fullName: "Dup" } });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("DUPLICATE_CUSTOMER");
  });

  test("PATCH /api/customers/:cif validates non-empty body, allows null to clear fields, and returns 404 when unknown", async () => {
    expect((await request("PATCH", "/api/customers/SIM-CIF-01", { body: {} })).status).toBe(400);

    const { status, body } = await request("PATCH", "/api/customers/SIM-CIF-01", {
      body: { fullName: " Nadia P. ", phone: null, wondrUserId: null },
    });
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ cif: "SIM-CIF-01", fullName: "Nadia P.", phone: null, hasWondrAccount: false });
    expect((await request("PATCH", "/api/customers/NOPE", { body: { fullName: "X" } })).status).toBe(404);
  });

  test("DELETE /api/customers/:cif returns 200 when unreferenced and 409 CUSTOMER_HAS_CALLS when calls exist", async () => {
    const conflictRes = await request("DELETE", "/api/customers/SIM-CIF-01");
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error.code).toBe("CUSTOMER_HAS_CALLS");

    const okRes = await request("DELETE", "/api/customers/SIM-CIF-02");
    expect(okRes.status).toBe(200);
    expect(okRes.body.data).toEqual({ cif: "SIM-CIF-02", deleted: true });
  });

  test("GET /api/customers/:cif/calls validates ISO date range and maps items with toCallResponse (no internal id)", async () => {
    expect((await get("/api/customers/SIM-CIF-01/calls?from=not-a-date")).status).toBe(400);
    expect((await get("/api/customers/SIM-CIF-01/calls?from=2026-04-01&to=2026-03-01")).status).toBe(400);

    const { status, body } = await get("/api/customers/SIM-CIF-01/calls?from=2026-03-01&to=2026-04-01&page=1&pageSize=10");
    expect(status).toBe(200);
    expect(seen.at(-1)).toEqual([
      "listCustomerCalls",
      {
        cif: "SIM-CIF-01",
        from: new Date("2026-03-01"),
        to: new Date("2026-04-01"),
        page: 1,
        pageSize: 10,
      },
    ]);
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items?.[0]).toMatchObject({
      uuid: "SIM-CALL-01",
      status: "QUEUED",
      customer: { id: 1, cif: "SIM-CIF-01", fullName: "Nadia Putri", phone: "080000000001", hasWondrAccount: true },
    });
    expect(body.data.items?.[0]).not.toHaveProperty("id");
  });
});
