import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router, type RequestHandler } from "express";
import type { Server } from "node:http";
import { createApp } from "../../src/app";
import { makeCustomerController, type CustomerController } from "../../src/controllers/customer.controller";
import type { CustomerSummary } from "../../src/entities/customer.entity";
import { makeCustomerRoutes } from "../../src/routes/customer.routes";
import { notFound, unauthorized } from "../../src/shared/app-error";
import { setupLogger } from "../../src/shared/logger";
import type { CustomerUseCases } from "../../src/use-cases/customer.use-cases";

const CUSTOMERS: CustomerSummary[] = [
  { id: 1, cif: "SIM-CIF-01", wondrUserId: "SIM-USER-01", fullName: "Nadia Putri", phone: "080000000001" },
  { id: 2, cif: "SIM-CIF-02", wondrUserId: null, fullName: "Andi Pratama", phone: "080000000002" },
];

const fakeUseCases: Pick<CustomerUseCases, keyof CustomerController> = {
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
};

// Stand-in for the real staff auth policy.
const fakeGuard: RequestHandler = (req, _res, next) => (req.header("x-test-staff") ? next() : next(unauthorized()));

let server: Server;
let base = "";
/** Standard response envelope, loosely typed for assertions. */
type Body = { data: { items: Record<string, unknown>[] } & Record<string, unknown>; error: { code: string } };
const get = async (path: string, staff = true): Promise<{ status: number; body: Body }> => {
  const res = await fetch(base + path, { headers: staff ? { "x-test-staff": "1" } : {} });
  return { status: res.status, body: (await res.json()) as Body };
};

beforeAll(async () => {
  setupLogger("silent");
  const routes = Router().use("/api/customers", makeCustomerRoutes({ controller: makeCustomerController(fakeUseCases), guard: fakeGuard }));
  const app = createApp({ corsOrigins: [], nodeEnv: "test", routes });
  const listening = Promise.withResolvers<void>();
  server = app.listen(0, () => listening.resolve());
  await listening.promise;
  const addr = server.address();
  base = `http://localhost:${typeof addr === "object" && addr ? addr.port : 0}`;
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
    expect(body.data.items.map((c) => c.cif)).toEqual(["SIM-CIF-02"]);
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
