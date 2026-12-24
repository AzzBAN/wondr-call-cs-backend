import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router } from "express";
import type { Server } from "node:http";
import { makeCallController, type CallController } from "../../src/controllers/call.controller";
import { CallAlreadyEnded, TransactionCheckRequired } from "../../src/entities/call/call.errors";
import { makeCallRoutes } from "../../src/routes/call.routes";
import { notFound } from "../../src/shared/app-error";
import type { CallUseCases, StaffCallSummary } from "../../src/use-cases/call.use-cases";
import { setupLogger } from "../../src/shared/logger";
import { makeAuthKit } from "../policies/auth-fakes";
import { FAKE_SESSION, fakeRealtime } from "./fake-realtime";
import { listen, send } from "./test-server";

const T0 = new Date("2026-12-02T08:00:00Z");
const CALL: StaffCallSummary = {
  id: 42,
  uuid: "SIM-CALL-03",
  callerType: "GUEST",
  customerId: null,
  customer: null,
  deviceId: "dev-2",
  guestName: "Budi",
  guestPhone: null,
  callReason: "GENERAL",
  verificationStatus: "UNVERIFIED",
  failedVerifications: 0,
  transactionCheckPassed: false,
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
  candidateType: "RELAY",
  heldAt: null,
};

const VERIFIED_CALL: StaffCallSummary = {
  ...CALL,
  uuid: "SIM-CALL-VERIFIED",
  customerId: 3,
  verificationStatus: "VERIFIED",
  verifiedBy: 7,
  verifiedAt: T0,
  customer: {
    id: 3,
    cif: "SIM-CIF-03",
    wondrUserId: "SIM-USER-03",
    fullName: "Maya Sari",
    phone: "080000000003",
  },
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
  listCalls: record("listCalls", { items: [CALL, VERIFIED_CALL], page: 1, pageSize: 20, total: 2 }),
  async getCall({ uuid }) {
    if (uuid === CALL.uuid) return CALL;
    if (uuid === VERIFIED_CALL.uuid) return VERIFIED_CALL;
    throw notFound("Call not found");
  },
  listCallEvents: record("listCallEvents", []),
  answerCall: record("answerCall", CALL),
  rejectCall: record("rejectCall", CALL),
  endCall: record("endCall", CALL),
  holdCall: record("holdCall", { ...CALL, heldAt: T0 }),
  resumeCall: record("resumeCall", CALL),
  updateCallNotes: record("updateCallNotes", CALL),
  verifyCaller: record("verifyCaller", {
    match: true,
    verificationStatus: "VERIFIED" as const,
    attemptsLeft: 3,
    customer: { id: 1, cif: "SIM-CIF-01", wondrUserId: "w-1", fullName: "Nadia", phone: "0812" },
  }),
  checkTransactions: record("checkTransactions", {
    match: true,
    verificationStatus: "VERIFIED" as const,
    attemptsLeft: 3,
    transactions: [{ occurredAt: T0, amount: 500000, direction: "DEBIT" as const, type: "TRANSFER", counterparty: "Rina Sari", accountNumber: "1234567890" }],
  }),
  decideTransactionCheck: record("decideTransactionCheck", { transactionCheckPassed: true, verificationStatus: "VERIFIED" as const, attemptsLeft: 3 }),
  async listCallerCards({ uuid }) {
    if (uuid === "SIM-CALL-VERIFIED") throw new TransactionCheckRequired();
    return [];
  },
  blockCard: record("blockCard", { cardId: 501, blockRef: "BLK-1", blockedAt: T0 }),
  reportFraud: record("reportFraud", CALL),
  cancelCallAsSupervisor: record("cancelCallAsSupervisor", { ...CALL, status: "CANCELLED" as const }),
  async shareLocation(input) {
    seen.push(["shareLocation", input]);
    if (input.uuid === "SIM-CALL-ENDED") throw new CallAlreadyEnded();
    return { sharedAt: T0 };
  },
  forceAgentOffline: record("forceAgentOffline", {
    id: 7,
    fullName: "Rina",
    email: "rina@bni.co.id",
    role: "AGENT" as const,
    isActive: true,
    lastLoginAt: null,
    agent: { employeeCode: "E7", availability: "OFFLINE" as const, statusChangedAt: T0 },
  }),
};

const kit = makeAuthKit();
type Actor = "none" | "agent" | "supervisor" | "admin" | "guest" | "caller-call-token" | "agent-call-token" | "customer";
const actors: Partial<Record<Actor, string>> = {};
let agentId = 0;
let guestCallUuid = "";

/** Standard response envelope, loosely typed for assertions. */
type ApiBody = { data: Record<string, unknown>; error: { code: string } };

let server: Server;
let base = "";
async function call(method: string, path: string, opts: { as?: Actor; body?: unknown } = {}) {
  const res = await send(base, method, path, { token: actors[opts.as ?? "none"], body: opts.body });
  return { status: res.status, body: res.body as unknown as ApiBody, headers: res.headers };
}

beforeAll(async () => {
  setupLogger("silent");
  const agent = await kit.addStaff("AGENT");
  agentId = agent.id;
  actors.agent = agent.token;
  actors.supervisor = (await kit.addStaff("SUPERVISOR")).token;
  actors.admin = (await kit.addStaff("ADMIN")).token;
  const guest = await kit.authUseCases.startGuestSession({ deviceId: "dev-2", guestName: "Budi", guestPhone: null });
  actors.guest = guest.token;
  guestCallUuid = guest.callUuid;
  actors["caller-call-token"] = (await kit.tokens.issueCallToken({ callUuid: "SIM-CALL-03", role: "CALLER", deviceId: "dev-2", staffId: null })).token;
  actors["agent-call-token"] = (await kit.tokens.issueCallToken({ callUuid: "SIM-CALL-03", role: "AGENT", deviceId: `staff-${agentId}`, staffId: agentId })).token;
  actors.customer = kit.wondr.tokenFor({ type: "AUTHENTICATED", cif: "SIM-CIF-01", wondrUserId: "u-1", fullName: "Nadia", phone: "0812", deviceId: "dev-1" });
  const routes = Router().use("/api/calls", makeCallRoutes({ controller: makeCallController(fakeUseCases, fakeRealtime), realtimeController: { createCallSession: async () => ({ statusCode: 200, body: {} }) }, policies: kit.policies }));
  ({ base, server } = await listen(routes));
});
afterAll(() => server?.close());

describe("caller routes", () => {
  test("POST / creates a call for a guest (identity from the token) and hides agent data", async () => {
    const { status, body, headers } = await call("POST", "/api/calls", { as: "guest", body: { callReason: "GENERAL" } });
    expect(status).toBe(201);
    const { session, ...callBody } = body.data as { session: Record<string, unknown> } & Record<string, unknown>;
    expect(callBody).toEqual({
      uuid: "SIM-CALL-03",
      status: "ONGOING",
      callReason: "GENERAL",
      verificationStatus: "UNVERIFIED",
      queuedAt: T0.toISOString(),
      answeredAt: T0.toISOString(),
      endedAt: null,
      onHoldSince: null,
    });
    // The session is how the app joins signaling; it is never cached.
    expect(session).toMatchObject({ callToken: "call-token", signalingPath: "/ws/signaling", reconnect: { graceSec: 45 } });
    expect(headers.get("cache-control")).toBe("no-store");
    expect(seen.at(-1)).toEqual([
      "startCall",
      { caller: { type: "GUEST", callUuid: guestCallUuid, deviceId: "dev-2", guestName: "Budi", guestPhone: null }, callReason: "GENERAL", context: undefined },
    ]);
  });

  test("a customer can start a call with context; the controller passes the validated context", async () => {
    const { status } = await call("POST", "/api/calls", {
      as: "customer",
      body: { callReason: "BLOCK_CARD", context: { txRef: " TX-1 ", cardLast4: "1234", extra: "dropped" } },
    });
    expect(status).toBe(201);
    expect(seen.at(-1)).toEqual([
      "startCall",
      {
        caller: { type: "AUTHENTICATED", cif: "SIM-CIF-01", wondrUserId: "u-1", fullName: "Nadia", phone: "0812", deviceId: "dev-1" },
        callReason: "BLOCK_CARD",
        context: { txRef: "TX-1", cardLast4: "1234" },
      },
    ]);
    const bad = await call("POST", "/api/calls", { as: "customer", body: { callReason: "GENERAL", context: { cardLast4: "12345678" } } });
    expect(bad.status).toBe(400);
  });

  test("a guest sending context is a 400 and the use case is not called", async () => {
    const before = seen.length;
    const { status, body } = await call("POST", "/api/calls", { as: "guest", body: { callReason: "GENERAL", context: { txRef: "TX-1" } } });
    expect(status).toBe(400);
    expect(body.error.code).toBe("BAD_REQUEST");
    expect(seen.length).toBe(before);
  });

  test("a call token cannot start a call (403), but acts on its own call", async () => {
    const before = seen.length;
    expect((await call("POST", "/api/calls", { as: "caller-call-token", body: { callReason: "GENERAL" } })).status).toBe(403);
    expect(seen.length).toBe(before);

    expect((await call("POST", "/api/calls/SIM-CALL-03/hang-up", { as: "caller-call-token" })).status).toBe(200);
    expect(seen.at(-1)).toEqual(["hangUpCall", { caller: { type: "CALL_TOKEN", callUuid: "SIM-CALL-03", deviceId: "dev-2" }, uuid: "SIM-CALL-03" }]);
  });

  test("identity is checked before body validation, and only caller credentials count", async () => {
    expect((await call("POST", "/api/calls", { body: { callReason: "NOPE" } })).status).toBe(401);
    for (const as of ["agent", "supervisor", "admin", "agent-call-token"] as const) {
      expect((await call("POST", "/api/calls", { as, body: { callReason: "GENERAL" } })).status).toBe(401);
      expect((await call("POST", "/api/calls/SIM-CALL-03/cancel", { as })).status).toBe(401);
    }
  });

  test("invalid call reason is 400", async () => {
    const { status, body } = await call("POST", "/api/calls", { as: "guest", body: { callReason: "NOPE" } });
    expect(status).toBe(400);
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  test("queue position", async () => {
    const { status, body } = await call("GET", "/api/calls/SIM-CALL-03/queue-position", { as: "guest" });
    expect(status).toBe(200);
    expect(body.data).toEqual({ status: "QUEUED", position: 2 });
  });
});

describe("POST /:uuid/location", () => {
  const BODY = { latitude: -6.2023, longitude: 106.8186, accuracy: 12.5, capturedAt: "2026-12-02T15:00:00+07:00" };
  const share = (uuid: string, body: unknown, as: Actor = "guest") => call("POST", `/api/calls/${uuid}/location`, { as, body });

  test("answers only the server time, and the use case gets a Date", async () => {
    const { status, body } = await share("SIM-CALL-03", BODY);
    expect(status).toBe(200);
    expect(body.data).toEqual({ sharedAt: T0.toISOString() });
    expect(seen.at(-1)).toEqual([
      "shareLocation",
      {
        caller: { type: "GUEST", callUuid: guestCallUuid, deviceId: "dev-2", guestName: "Budi", guestPhone: null },
        uuid: "SIM-CALL-03",
        location: { latitude: -6.2023, longitude: 106.8186, accuracy: 12.5, capturedAt: T0 },
      },
    ]);
  });

  test("a null or missing accuracy reaches the use case as null", async () => {
    const { accuracy: _accuracy, ...withoutAccuracy } = BODY;
    for (const sent of [{ ...BODY, accuracy: null }, withoutAccuracy]) {
      expect((await share("SIM-CALL-03", sent)).status).toBe(200);
      expect(seen.at(-1)).toMatchObject(["shareLocation", { location: { accuracy: null } }]);
    }
  });

  test("an invalid body is a 400 naming the field, and the use case is not called", async () => {
    const before = seen.length;
    const { capturedAt: _capturedAt, ...withoutCapturedAt } = BODY;
    const cases: [string, unknown][] = [
      ["latitude", { ...BODY, latitude: 91 }],
      ["longitude", { ...BODY, longitude: "106" }],
      ["accuracy", { ...BODY, accuracy: -1 }],
      ["capturedAt", withoutCapturedAt],
      ["capturedAt", { ...BODY, capturedAt: "yesterday" }],
    ];
    for (const [field, sent] of cases) {
      const { status, body } = await share("SIM-CALL-03", sent);
      expect(status).toBe(400);
      expect(body.error).toMatchObject({ code: "VALIDATION_ERROR", details: [{ in: "body", path: field }] });
    }
    expect(seen.length).toBe(before);
  });

  test("a finished call is a 409 CALL_ALREADY_ENDED", async () => {
    const { status, body } = await share("SIM-CALL-ENDED", BODY);
    expect(status).toBe(409);
    expect(body.error.code).toBe("CALL_ALREADY_ENDED");
  });

  test("the 31st share of a call is a 429; other calls and other devices keep their own limit", async () => {
    for (let i = 0; i < 30; i++) expect((await share("SIM-CALL-RATE", BODY)).status).toBe(200);
    const refused = await share("SIM-CALL-RATE", BODY);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("900");
    // The controller trims the uuid, so padding it must not open a fresh window.
    expect((await share("SIM-CALL-RATE%20", BODY)).status).toBe(429);
    expect((await share("SIM-CALL-03", BODY)).status).toBe(200);
    expect((await share("SIM-CALL-RATE", BODY, "customer")).status).toBe(200);
  });
});

describe("staff routes", () => {
  test("detail requires staff, omits the internal id, and includes resolved customer identity when linked", async () => {
    expect((await call("GET", "/api/calls/SIM-CALL-03")).status).toBe(401);
    const { status, body } = await call("GET", "/api/calls/SIM-CALL-03", { as: "agent" });
    expect(status).toBe(200);
    expect(body.data.uuid).toBe("SIM-CALL-03");
    expect(body.data.id).toBeUndefined();
    expect(body.data.candidateType).toBe("RELAY");
    expect(body.data.customer).toBeNull();

    const verified = await call("GET", "/api/calls/SIM-CALL-VERIFIED", { as: "agent" });
    expect(verified.status).toBe(200);
    expect(verified.body.data.customer).toEqual({
      id: 3,
      cif: "SIM-CIF-03",
      fullName: "Maya Sari",
      phone: "080000000003",
      hasWondrAccount: true,
    });
    expect(verified.body.data.customer).not.toHaveProperty("wondrUserId");
  });

  test("unknown call is 404", async () => {
    expect((await call("GET", "/api/calls/NOPE", { as: "agent" })).status).toBe(404);
  });

  test("list passes filters; bad status is 400", async () => {
    await call("GET", "/api/calls?status=QUEUED&q=budi&page=2", { as: "supervisor" });
    expect(seen.at(-1)).toEqual(["listCalls", { q: "budi", status: "QUEUED", page: 2, pageSize: 20 }]);
    expect((await call("GET", "/api/calls?status=NOPE", { as: "agent" })).status).toBe(400);
  });

  test("answer uses the staff id from the token, not the body, and returns the agent's session", async () => {
    const { body, headers } = await call("POST", "/api/calls/SIM-CALL-03/answer", { as: "agent", body: { agentId: 99 } });
    expect(seen.at(-1)).toEqual(["answerCall", { agentId, uuid: "SIM-CALL-03" }]);
    expect((body.data as { session: { callToken: string } }).session.callToken).toBe("call-token");
    expect(headers.get("cache-control")).toBe("no-store");
  });

  test("hold and resume call the use cases with the token's agent id and return onHoldSince", async () => {
    const held = await call("POST", "/api/calls/SIM-CALL-03/hold", { as: "agent" });
    expect(held.status).toBe(200);
    expect(seen.at(-1)).toEqual(["holdCall", { agentId, uuid: "SIM-CALL-03" }]);
    expect(held.body.data.onHoldSince).toBe(T0.toISOString());
    expect(held.body.data).not.toHaveProperty("heldAt");

    const resumed = await call("POST", "/api/calls/SIM-CALL-03/resume", { as: "agent" });
    expect(resumed.status).toBe(200);
    expect(seen.at(-1)).toEqual(["resumeCall", { agentId, uuid: "SIM-CALL-03" }]);
    expect(resumed.body.data.onHoldSince).toBeNull();
  });


  test("verify validates answers and never echoes them", async () => {
    const bad = await call("POST", "/api/calls/SIM-CALL-03/verify", {
      as: "agent",
      body: { phone: "0812", birthDate: "01-01-1990", motherMaidenName: "Siti" },
    });
    expect(bad.status).toBe(400);

    const { status, body } = await call("POST", "/api/calls/SIM-CALL-03/verify", {
      as: "agent",
      body: { phone: "0812", birthDate: "1990-01-01", motherMaidenName: "Siti" },
    });
    expect(status).toBe(200);
    expect(body.data).toEqual({
      match: true,
      verificationStatus: "VERIFIED",
      attemptsLeft: 3,
      customer: { id: 1, cif: "SIM-CIF-01", fullName: "Nadia", phone: "0812", hasWondrAccount: true },
    });
  });

  describe("transaction check", () => {
    const CHECK = "/api/calls/SIM-CALL-03/transaction-check";

    test("an account number may hold spaces and dashes; card digits pass as they are", async () => {
      expect((await call("POST", CHECK, { as: "agent", body: { accountNumber: "1234 5678-90" } })).status).toBe(200);
      expect(seen.at(-1)).toEqual(["checkTransactions", { agentId, uuid: "SIM-CALL-03", key: { accountNumber: "1234567890" } }]);
      expect((await call("POST", CHECK, { as: "agent", body: { cardLast4: "0003" } })).status).toBe(200);
      expect(seen.at(-1)).toEqual(["checkTransactions", { agentId, uuid: "SIM-CALL-03", key: { cardLast4: "0003" } }]);
    });

    test("anything but exactly one well-formed key is 400", async () => {
      const before = seen.length;
      const bad = [{}, { accountNumber: "1234567890", cardLast4: "0003" }, { cardLast4: "003" }, { accountNumber: "12a4" }, { accountNumber: " - " }, { accountNumber: "1".repeat(21) }];
      for (const body of bad) expect((await call("POST", CHECK, { as: "agent", body })).status).toBe(400);
      for (const body of [{}, { confirmed: "yes" }]) expect((await call("POST", `${CHECK}/decision`, { as: "agent", body })).status).toBe(400);
      expect(seen.length).toBe(before);
    });

    test("the answer holds only what the agent needs and is never cached", async () => {
      const { body, headers } = await call("POST", CHECK, { as: "agent", body: { cardLast4: "0003" } });
      expect(headers.get("cache-control")).toBe("no-store");
      expect(body.data).toEqual({
        match: true,
        verificationStatus: "VERIFIED",
        attemptsLeft: 3,
        transactions: [{ occurredAt: T0.toISOString(), amount: 500000, direction: "DEBIT", type: "TRANSFER", counterparty: "Rina Sari" }],
      });
    });

    test("the decision", async () => {
      const { status, body, headers } = await call("POST", `${CHECK}/decision`, { as: "agent", body: { confirmed: true } });
      expect(status).toBe(200);
      expect(headers.get("cache-control")).toBe("no-store");
      expect(seen.at(-1)).toEqual(["decideTransactionCheck", { agentId, uuid: "SIM-CALL-03", confirmed: true }]);
      expect(body.data).toEqual({ transactionCheckPassed: true, verificationStatus: "VERIFIED", attemptsLeft: 3 });
    });

    test("cards without the check are 409 TRANSACTION_CHECK_REQUIRED", async () => {
      const { status, body } = await call("GET", "/api/calls/SIM-CALL-VERIFIED/cards", { as: "agent" });
      expect(status).toBe(409);
      expect(body.error.code).toBe("TRANSACTION_CHECK_REQUIRED");
    });

    test("staff see whether the check passed, the caller does not", async () => {
      expect((await call("GET", "/api/calls/SIM-CALL-03", { as: "agent" })).body.data.transactionCheckPassed).toBe(false);
      const own = await call("POST", "/api/calls/SIM-CALL-03/hang-up", { as: "guest" });
      expect(own.status).toBe(200);
      expect(own.body.data).not.toHaveProperty("transactionCheckPassed");
    });
  });

  test("block card coerces cardId and checks the reason", async () => {
    expect((await call("POST", "/api/calls/SIM-CALL-03/cards/501/block", { as: "agent", body: { reason: "BORED" } })).status).toBe(400);
    expect((await call("POST", "/api/calls/SIM-CALL-03/cards/abc/block", { as: "agent", body: { reason: "LOST" } })).status).toBe(400);
    const { status } = await call("POST", "/api/calls/SIM-CALL-03/cards/501/block", { as: "agent", body: { reason: "LOST" } });
    expect(status).toBe(200);
    expect(seen.at(-1)).toEqual(["blockCard", { agentId, uuid: "SIM-CALL-03", cardId: 501, reason: "LOST" }]);
  });

  test("end passes optional notes", async () => {
    await call("POST", "/api/calls/SIM-CALL-03/end", { as: "agent", body: {} });
    expect(seen.at(-1)).toEqual(["endCall", { agentId, uuid: "SIM-CALL-03", notes: undefined }]);
  });
});

describe("POST /api/calls/:uuid/cancel-queued", () => {
  test("a supervisor cancels; the actor id comes from the token", async () => {
    const { status, body } = await call("POST", "/api/calls/SIM-CALL-03/cancel-queued", { as: "supervisor" });
    expect(status).toBe(200);
    expect(body.data.status).toBe("CANCELLED");
    expect(seen.at(-1)).toEqual(["cancelCallAsSupervisor", { staffId: expect.any(Number), uuid: "SIM-CALL-03" }]);
  });

  test("agents, admins and callers cannot", async () => {
    const before = seen.length;
    expect((await call("POST", "/api/calls/SIM-CALL-03/cancel-queued", { as: "agent" })).status).toBe(403);
    expect((await call("POST", "/api/calls/SIM-CALL-03/cancel-queued", { as: "admin" })).status).toBe(403);
    expect((await call("POST", "/api/calls/SIM-CALL-03/cancel-queued", { as: "guest" })).status).toBe(401);
    expect((await call("POST", "/api/calls/SIM-CALL-03/cancel-queued")).status).toBe(401);
    expect(seen.length).toBe(before);
  });
});
