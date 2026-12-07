import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router } from "express";
import type { Server } from "node:http";
import { createApp } from "../../src/app";
import { makeCallController, type CallController } from "../../src/controllers/call.controller";
import type { CallSessionSummary } from "../../src/entities/call/call-session.entity";
import { devCallerAuth, devStaffAuth } from "../../src/policies/dev-auth";
import { makeCallRoutes } from "../../src/routes/call.routes";
import { notFound } from "../../src/shared/app-error";
import type { CallUseCases } from "../../src/use-cases/call.use-cases";
import { setupLogger } from "../../src/shared/logger";

const T0 = new Date("2026-12-02T08:00:00Z");
const CALL: CallSessionSummary = {
  id: 42,
  uuid: "SIM-CALL-03",
  callerType: "GUEST",
  customerId: null,
  deviceId: "dev-2",
  guestName: "Budi",
  guestPhone: null,
  callReason: "GENERAL",
  verificationStatus: "UNVERIFIED",
  failedVerifications: 0,
  verifiedBy: null,
  verifiedAt: null,
  agentId: 7,
  status: "ONGOING",
  queuedAt: T0,
  answeredAt: T0,
  endedAt: null,
  durationSec: null,
  endedBy: null,
  agentNotes: "secret note",
};

/** Records what the controller passed to each use case. */
const seen: unknown[][] = [];
const record =
  <T>(name: string, result: T) =>
  async (...args: unknown[]) => {
    seen.push([name, ...args]);
    return result;
  };

const fakeUseCases: Pick<CallUseCases, keyof CallController> = {
  startCall: record("startCall", CALL),
  getQueuePosition: record("getQueuePosition", { status: "QUEUED" as const, position: 2 }),
  cancelCall: record("cancelCall", CALL),
  hangUpCall: record("hangUpCall", CALL),
  listCalls: record("listCalls", { items: [CALL], page: 1, pageSize: 20, total: 1 }),
  async getCall({ uuid }) {
    if (uuid !== CALL.uuid) throw notFound("Call not found");
    return CALL;
  },
  listCallEvents: record("listCallEvents", []),
  answerCall: record("answerCall", CALL),
  rejectCall: record("rejectCall", CALL),
  endCall: record("endCall", CALL),
  updateCallNotes: record("updateCallNotes", CALL),
  verifyCaller: record("verifyCaller", { match: true, verificationStatus: "VERIFIED" as const, attemptsLeft: 3 }),
  listCallerCards: record("listCallerCards", []),
  blockCard: record("blockCard", { cardId: 501, blockRef: "BLK-1", blockedAt: T0 }),
  reportFraud: record("reportFraud", CALL),
};

const GUEST_HEADER = JSON.stringify({ type: "GUEST", deviceId: "dev-2", guestName: "Budi" });

/** Standard response envelope, loosely typed for assertions. */
type ApiBody = { data: Record<string, unknown>; error: { code: string } };

let server: Server;
let base = "";
async function call(method: string, path: string, opts: { staff?: number; caller?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.staff !== undefined) headers["x-dev-staff-id"] = String(opts.staff);
  if (opts.caller !== undefined) headers["x-dev-caller"] = opts.caller;
  const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  return { status: res.status, body: (await res.json()) as ApiBody };
}

beforeAll(async () => {
  setupLogger("silent");
  const routes = Router().use(
    "/api/calls",
    makeCallRoutes({ controller: makeCallController(fakeUseCases), requireCaller: devCallerAuth, requireStaff: devStaffAuth }),
  );
  const app = createApp({ corsOrigins: [], nodeEnv: "test", routes });
  const listening = Promise.withResolvers<void>();
  server = app.listen(0, () => listening.resolve());
  await listening.promise;
  const addr = server.address();
  base = `http://localhost:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(() => server?.close());

describe("caller routes", () => {
  test("POST / creates a call for the caller and hides agent data", async () => {
    const { status, body } = await call("POST", "/api/calls", { caller: GUEST_HEADER, body: { callReason: "GENERAL" } });
    expect(status).toBe(201);
    expect(body.data).toEqual({
      uuid: "SIM-CALL-03",
      status: "ONGOING",
      callReason: "GENERAL",
      verificationStatus: "UNVERIFIED",
      queuedAt: T0.toISOString(),
      answeredAt: T0.toISOString(),
      endedAt: null,
    });
    expect(seen.at(-1)).toEqual([
      "startCall",
      { caller: { type: "GUEST", deviceId: "dev-2", guestName: "Budi", guestPhone: null }, callReason: "GENERAL" },
    ]);
  });

  test("missing or malformed caller identity is 401, checked before body validation", async () => {
    expect((await call("POST", "/api/calls", { body: { callReason: "NOPE" } })).status).toBe(401);
    expect((await call("POST", "/api/calls", { caller: "{not json", body: { callReason: "GENERAL" } })).status).toBe(401);
    expect((await call("POST", "/api/calls", { caller: JSON.stringify({ type: "GUEST" }), body: {} })).status).toBe(401);
  });

  test("invalid call reason is 400", async () => {
    const { status, body } = await call("POST", "/api/calls", { caller: GUEST_HEADER, body: { callReason: "NOPE" } });
    expect(status).toBe(400);
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  test("staff identity cannot use caller routes", async () => {
    expect((await call("POST", "/api/calls/SIM-CALL-03/cancel", { staff: 7 })).status).toBe(401);
  });

  test("queue position", async () => {
    const { status, body } = await call("GET", "/api/calls/SIM-CALL-03/queue-position", { caller: GUEST_HEADER });
    expect(status).toBe(200);
    expect(body.data).toEqual({ status: "QUEUED", position: 2 });
  });
});

describe("staff routes", () => {
  test("detail requires staff and omits the internal id", async () => {
    expect((await call("GET", "/api/calls/SIM-CALL-03")).status).toBe(401);
    expect((await call("GET", "/api/calls/SIM-CALL-03", { staff: 0 })).status).toBe(401);
    const { status, body } = await call("GET", "/api/calls/SIM-CALL-03", { staff: 7 });
    expect(status).toBe(200);
    expect(body.data.uuid).toBe("SIM-CALL-03");
    expect(body.data.id).toBeUndefined();
  });

  test("unknown call is 404", async () => {
    expect((await call("GET", "/api/calls/NOPE", { staff: 7 })).status).toBe(404);
  });

  test("list passes filters; bad status is 400", async () => {
    await call("GET", "/api/calls?status=QUEUED&q=budi&page=2", { staff: 7 });
    expect(seen.at(-1)).toEqual(["listCalls", { q: "budi", status: "QUEUED", page: 2, pageSize: 20 }]);
    expect((await call("GET", "/api/calls?status=NOPE", { staff: 7 })).status).toBe(400);
  });

  test("answer uses the staff id from the policy, not the body", async () => {
    await call("POST", "/api/calls/SIM-CALL-03/answer", { staff: 7, body: { agentId: 99 } });
    expect(seen.at(-1)).toEqual(["answerCall", { agentId: 7, uuid: "SIM-CALL-03" }]);
  });

  test("verify validates answers and never echoes them", async () => {
    const bad = await call("POST", "/api/calls/SIM-CALL-03/verify", {
      staff: 7,
      body: { phone: "0812", birthDate: "01-01-1990", motherMaidenName: "Siti" },
    });
    expect(bad.status).toBe(400);

    const { status, body } = await call("POST", "/api/calls/SIM-CALL-03/verify", {
      staff: 7,
      body: { phone: "0812", birthDate: "1990-01-01", motherMaidenName: "Siti" },
    });
    expect(status).toBe(200);
    expect(body.data).toEqual({ match: true, verificationStatus: "VERIFIED", attemptsLeft: 3 });
  });

  test("block card coerces cardId and checks the reason", async () => {
    expect((await call("POST", "/api/calls/SIM-CALL-03/cards/501/block", { staff: 7, body: { reason: "BORED" } })).status).toBe(400);
    expect((await call("POST", "/api/calls/SIM-CALL-03/cards/abc/block", { staff: 7, body: { reason: "LOST" } })).status).toBe(400);
    const { status } = await call("POST", "/api/calls/SIM-CALL-03/cards/501/block", { staff: 7, body: { reason: "LOST" } });
    expect(status).toBe(200);
    expect(seen.at(-1)).toEqual(["blockCard", { agentId: 7, uuid: "SIM-CALL-03", cardId: 501, reason: "LOST" }]);
  });

  test("end passes optional notes", async () => {
    await call("POST", "/api/calls/SIM-CALL-03/end", { staff: 7, body: {} });
    expect(seen.at(-1)).toEqual(["endCall", { agentId: 7, uuid: "SIM-CALL-03", notes: undefined }]);
  });
});
