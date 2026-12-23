import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router } from "express";
import type { Server } from "node:http";
import { makeCallController } from "../../src/controllers/call.controller";
import { makeRealtimeController } from "../../src/controllers/realtime.controller";
import { makeCallRoutes } from "../../src/routes/call.routes";
import { makeTurnRoutes } from "../../src/routes/realtime.routes";
import { notFound } from "../../src/shared/app-error";
import { setupLogger } from "../../src/shared/logger";
import type { CallUseCases, StaffCallSummary } from "../../src/use-cases/call.use-cases";
import type { RealtimeUseCases, SessionActor } from "../../src/use-cases/realtime.use-cases";
import { makeAuthKit, T0 } from "../policies/auth-fakes";
import { FAKE_SESSION } from "./fake-realtime";
import { listen, send } from "./test-server";

// POST /api/calls/:uuid/session and GET /api/turn-credentials: real policies and tokens, fake use cases.

const CALL: StaffCallSummary = {
  id: 42, uuid: "SIM-CALL-03", callerType: "GUEST", customerId: 3,
  customer: { id: 3, cif: "SIM-CIF-03", wondrUserId: "SIM-USER-03", fullName: "Maya Sari", phone: "080000000003" },
  deviceId: "dev-2", guestName: "Budi", guestPhone: null,
  callReason: "GENERAL", verificationStatus: "VERIFIED", failedVerifications: 0, transactionCheckPassed: false, verifiedBy: 7, verifiedAt: T0,
  agentId: 7, status: "ONGOING", queuedAt: T0, answeredAt: T0, endedAt: null, durationSec: null, endedBy: null,
  agentNotes: "secret note", candidateType: "RELAY", heldAt: null,
};


const kit = makeAuthKit();
const asked: { name: string; actor: SessionActor; uuid?: string }[] = [];
let base = "";
let server: Server | undefined;
const tokens: Record<string, string> = {};
let agentId = 0;

beforeAll(async () => {
  setupLogger("silent");
  const agent = await kit.addStaff("AGENT");
  agentId = agent.id;
  tokens.agent = agent.token;
  tokens.supervisor = (await kit.addStaff("SUPERVISOR")).token;
  tokens.guest = (await kit.authUseCases.startGuestSession({ deviceId: "dev-2", guestName: "Budi", guestPhone: null })).token;
  tokens.callerCall = (await kit.tokens.issueCallToken({ callUuid: "SIM-CALL-03", role: "CALLER", deviceId: "dev-2", staffId: null })).token;
  tokens.agentCall = (await kit.tokens.issueCallToken({ callUuid: "SIM-CALL-03", role: "AGENT", deviceId: `staff-${agentId}`, staffId: agentId })).token;
  const realtime = makeRealtimeController({
    createCallSession: (async ({ actor, uuid }: { actor: SessionActor; uuid: string }) => {
      asked.push({ name: "createCallSession", actor, uuid });
      if (uuid !== CALL.uuid) throw notFound("Call not found");
      return { call: CALL, session: FAKE_SESSION };
    }) as RealtimeUseCases["createCallSession"],
    async getTurnCredentials({ actor }) {
      asked.push({ name: "getTurnCredentials", actor });
      return { iceServers: FAKE_SESSION.iceServers, iceExpiresAt: FAKE_SESSION.iceExpiresAt };
    },
  });
  const routes = Router()
    .use("/api/calls", makeCallRoutes({ controller: makeCallController({} as CallUseCases, { issueSession: async () => FAKE_SESSION }), realtimeController: realtime, policies: kit.policies }))
    .use("/api/turn-credentials", makeTurnRoutes({ controller: realtime, policies: kit.policies }));
  ({ base, server } = await listen(routes));
});
afterAll(() => server?.close());

describe("POST /api/calls/:uuid/session", () => {
  test("a caller gets caller-safe call fields and a session; the actor comes from the token", async () => {
    const res = await send(base, "POST", "/api/calls/SIM-CALL-03/session", { token: tokens.callerCall });
    expect(res.status).toBe(200);
    const data = res.body.data as { call: Record<string, unknown>; session: Record<string, unknown> };
    expect(Object.keys(data.call).sort()).toEqual(["answeredAt", "callReason", "endedAt", "onHoldSince", "queuedAt", "status", "uuid", "verificationStatus"]);

    expect(data.session).toMatchObject({ callToken: "call-token", signalingPath: "/ws/signaling", iceServers: [{ username: "1:staff-1" }] });
    expect(asked.at(-1)).toEqual({ name: "createCallSession", actor: { type: "CALLER", caller: { type: "CALL_TOKEN", callUuid: "SIM-CALL-03", deviceId: "dev-2" } }, uuid: "SIM-CALL-03" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("a guest token works too (the call outlives it, but it may rejoin while valid)", async () => {
    expect((await send(base, "POST", "/api/calls/SIM-CALL-03/session", { token: tokens.guest })).status).toBe(200);
    expect(asked.at(-1)!.actor.type).toBe("CALLER");
  });

  test("the agent gets the staff view of the call (including resolved customer) and acts as AGENT with the id from the token", async () => {
    const res = await send(base, "POST", "/api/calls/SIM-CALL-03/session", { token: tokens.agent });
    expect(res.status).toBe(200);
    const data = res.body.data as { call: { agentNotes: string; customer: Record<string, unknown> | null } };
    expect(data.call.agentNotes).toBe("secret note");
    expect(data.call.customer).toEqual({
      id: 3,
      cif: "SIM-CIF-03",
      fullName: "Maya Sari",
      phone: "080000000003",
      hasWondrAccount: true,
    });
    expect(asked.at(-1)).toEqual({ name: "createCallSession", actor: { type: "AGENT", agentId }, uuid: "SIM-CALL-03" });
  });

  test("a supervisor is 403; no token, an agent call token and garbage are 401; nothing reaches the use case", async () => {
    const before = asked.length;
    expect((await send(base, "POST", "/api/calls/SIM-CALL-03/session", { token: tokens.supervisor })).status).toBe(403);
    expect((await send(base, "POST", "/api/calls/SIM-CALL-03/session")).status).toBe(401);
    expect((await send(base, "POST", "/api/calls/SIM-CALL-03/session", { token: tokens.agentCall })).status).toBe(401);
    expect((await send(base, "POST", "/api/calls/SIM-CALL-03/session", { token: "not.a.token" })).status).toBe(401);
    expect(asked.length).toBe(before);
  });

  test("an unknown call is the use case's 404", async () => {
    expect((await send(base, "POST", "/api/calls/NOPE/session", { token: tokens.callerCall })).status).toBe(404);
  });
});

describe("GET /api/turn-credentials", () => {
  test("caller and agent get ICE servers, never cached", async () => {
    for (const as of ["guest", "callerCall", "agent"]) {
      const res = await send(base, "GET", "/api/turn-credentials", { token: tokens[as] });
      expect(res.status).toBe(200);
      expect(Object.keys(res.body.data!).sort()).toEqual(["iceExpiresAt", "iceServers"]);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(asked.at(-1)!.actor).toEqual({ type: "AGENT", agentId });
  });

  test("a supervisor is 403 and anonymous is 401", async () => {
    expect((await send(base, "GET", "/api/turn-credentials", { token: tokens.supervisor })).status).toBe(403);
    expect((await send(base, "GET", "/api/turn-credentials")).status).toBe(401);
  });
});
