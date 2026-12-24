import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router } from "express";
import type { Server } from "node:http";
import { makeMeController } from "../../src/controllers/me.controller";
import { makeMeRoutes } from "../../src/routes/me.routes";
import { notFound } from "../../src/shared/app-error";
import { setupLogger } from "../../src/shared/logger";
import type { StaffCallSummary } from "../../src/use-cases/call.use-cases";
import type { CustomerUseCases } from "../../src/use-cases/customer.use-cases";
import { makeAuthKit, T0 } from "../policies/auth-fakes";
import { listen, send } from "./test-server";

const CALL: StaffCallSummary = {
  id: 9, uuid: "CALL-9", callerType: "AUTHENTICATED", customerId: 1,
  customer: { id: 1, cif: "CIF-OWN", wondrUserId: "u-1", fullName: "Nadia", phone: null },
  deviceId: "dev-1", guestName: null, guestPhone: null,
  callReason: "BLOCK_CARD", verificationStatus: "LOGGED_IN", failedVerifications: 1, transactionCheckPassed: false, verifiedBy: 4242, verifiedAt: T0,
  agentId: 7, status: "ENDED", queuedAt: T0, answeredAt: T0, endedAt: T0, durationSec: 60, endedBy: "AGENT",
  agentNotes: "internal note about the customer", candidateType: "RELAY", heldAt: null,
};


const seen: unknown[] = [];
let known = true;
const useCases: Pick<CustomerUseCases, "listCustomerCalls"> = {
  async listCustomerCalls(input) {
    seen.push(input);
    if (!known) throw notFound("Customer not found");
    return { items: [CALL], page: input.page, pageSize: input.pageSize, total: 1 };
  },
};

const kit = makeAuthKit();
let server: Server;
let base = "";
let customerToken = "";
beforeAll(async () => {
  setupLogger("silent");
  customerToken = kit.wondr.tokenFor({ type: "AUTHENTICATED", cif: "CIF-OWN", wondrUserId: "u-1", fullName: "Nadia", phone: null, deviceId: "dev-1" });
  ({ base, server } = await listen(Router().use("/api/me", makeMeRoutes({ controller: makeMeController(useCases), policies: kit.policies }))));
});
afterAll(() => server?.close());

describe("GET /api/me/calls", () => {
  test("lists the token's own customer, with caller-safe fields only", async () => {
    const res = await send(base, "GET", "/api/me/calls?page=2&pageSize=5", { token: customerToken });
    expect(res.status).toBe(200);
    expect(seen.at(-1)).toEqual({ cif: "CIF-OWN", from: null, to: null, page: 2, pageSize: 5 });
    expect(res.body.data).toEqual({
      items: [
        {
          uuid: "CALL-9",
          status: "ENDED",
          callReason: "BLOCK_CARD",
          verificationStatus: "LOGGED_IN",
          queuedAt: T0.toISOString(),
          answeredAt: T0.toISOString(),
          endedAt: T0.toISOString(),
          onHoldSince: null,
        },

      ],
      page: 2,
      pageSize: 5,
      total: 1,
    });
    const text = JSON.stringify(res.body);
    for (const secret of ["internal note", "4242", "agentId", "deviceId", "candidateType", "failedVerifications"]) expect(text).not.toContain(secret);
  });

  test("another CIF in the query or path is ignored: only the token decides", async () => {
    await send(base, "GET", "/api/me/calls?cif=CIF-OTHER", { token: customerToken });
    expect(seen.at(-1)).toMatchObject({ cif: "CIF-OWN" });
  });

  test("passes a date range and rejects a bad one", async () => {
    await send(base, "GET", "/api/me/calls?from=2026-12-01&to=2026-12-31", { token: customerToken });
    expect(seen.at(-1)).toMatchObject({ from: new Date("2026-12-01"), to: new Date("2026-12-31") });
    expect((await send(base, "GET", "/api/me/calls?from=nope", { token: customerToken })).status).toBe(400);
    expect((await send(base, "GET", "/api/me/calls?pageSize=500", { token: customerToken })).status).toBe(400);
  });

  test("a customer who never called has an empty history, not a 404", async () => {
    known = false;
    try {
      const res = await send(base, "GET", "/api/me/calls", { token: customerToken });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ items: [], page: 1, pageSize: 20, total: 0 });
    } finally {
      known = true;
    }
  });

  test("a guest or a call token is refused (403), anything else 401", async () => {
    const guest = await kit.authUseCases.startGuestSession({ deviceId: "d", guestName: "B", guestPhone: null });
    expect((await send(base, "GET", "/api/me/calls", { token: guest.token })).status).toBe(403);
    expect((await send(base, "GET", "/api/me/calls")).status).toBe(401);
    const staff = await kit.addStaff("ADMIN");
    expect((await send(base, "GET", "/api/me/calls", { token: staff.token })).status).toBe(401);
  });
});
