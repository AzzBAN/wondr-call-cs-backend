import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as ioClient, type Socket as ClientSocket } from "socket.io-client";
import type { CallerLocation, CallStatus, ConsentDecision } from "../../src/entities/call/call-session.entity";
import type { StaffCallSummary } from "../../src/use-cases/call.use-cases";
import type { StaffSummary } from "../../src/entities/staff/staff.entity";
import { makeAgentPresence } from "../../src/shared/agent-presence";
import { conflict, notFound } from "../../src/shared/app-error";
import { makeEventBus } from "../../src/shared/event-bus";
import { setupLogger } from "../../src/shared/logger";
import { makeTokenService } from "../../src/shared/tokens";
import { attachSignaling, type SignalingAck, type SignalingDeps, type SignalingHandle } from "../../src/signaling";
import type { AppEvent } from "../../src/use-cases/app-events";
import type { ConsentPrompt, ConsentState, RecordConsentInput } from "../../src/use-cases/consent.use-cases";
import type { AgentIncomingCall } from "../../src/use-cases/realtime.use-cases";
import { deferred, makeFakeTimers, until } from "./helpers";

setupLogger("silent");

const SECRET = "test-signaling-secret-must-be-at-least-32-chars";
const T0 = new Date("2026-12-07T05:00:00.000Z");
const GRACE_MS = 45_000;
const OFFLINE_GRACE_MS = 15_000;
const LINGER_MS = 60_000;

function sampleCall(overrides: Partial<StaffCallSummary> = {}): StaffCallSummary {
  return {
    id: 101,
    uuid: "CALL-01",
    callerType: "AUTHENTICATED",
    customerId: 7,
    customer: { id: 7, cif: "CIF001", wondrUserId: "w-7", fullName: "Budi Santoso", phone: "08123456789" },
    deviceId: "dev-caller-1",
    guestName: null,
    guestPhone: null,
    callReason: "BLOCK_CARD",
    verificationStatus: "LOGGED_IN",
    failedVerifications: 0,
    transactionCheckPassed: false,
    verifiedBy: null,
    verifiedAt: null,
    agentId: 10,
    status: "ONGOING",
    queuedAt: T0,
    answeredAt: new Date(T0.getTime() + 5_000),
    endedAt: null,
    durationSec: null,
    endedBy: null,
    agentNotes: "internal secret note",
    candidateType: null,
    heldAt: null,
    ...overrides,
  };
}

function sampleStaff(overrides: Partial<StaffSummary> = {}): StaffSummary {
  return {
    id: 10,
    fullName: "Agent One",
    email: "agent1@dev.local",
    role: "AGENT",
    isActive: true,
    lastLoginAt: T0,
    agent: {
      employeeCode: "AGT-01",
      availability: "AVAILABLE",
      statusChangedAt: T0,
    },
    ...overrides,
  };
}

function samplePrompt(callUuid = "CALL-01"): ConsentPrompt {
  return {
    textVersion: "v1.0",
    textBody: "Tekan 1 untuk mengizinkan perekaman.",
    textHash: "a".repeat(64),
    nonce: `nonce-${callUuid}`,
  };
}

type HarnessOptions = {
  trustProxyHops?: number;
  handshakeRateLimit?: { limit: number; windowMs: number };
  eventRateLimit?: { limit: number; windowMs: number };
  calls?: Map<string, StaffCallSummary>;
  staff?: Map<number, StaffSummary>;
  queuePositions?: { uuid: string; position: number }[];
  consentByCall?: Map<string, ConsentState>;
  ringingByAgent?: Map<number, AgentIncomingCall>;
  ongoingWithMedia?: { uuid: string; agentId: number }[];
  sfuConnected?: boolean;
  recordingByCall?: Map<string, { active: boolean; startedAt: Date | null }>;
  locationByCall?: Map<string, CallerLocation>;
  /** What an agent's handshake read, when the call has moved on by the time the socket is in its rooms. */
  agentJoinSnapshot?: StaffCallSummary;
  /** Holds an agent's handshake open after its assignment check, until resolved. */
  agentJoinGate?: Promise<void>;
};

async function createHarness(opts: HarnessOptions = {}) {
  let now = T0.getTime();
  const clock = () => new Date(now);
  const timers = makeFakeTimers();
  const tokens = makeTokenService({ secret: SECRET, staffTtlSec: 3600, guestTtlSec: 900, callTtlSec: 3600, clock });
  const appEvents = makeEventBus<AppEvent>();
  const agentPresence = makeAgentPresence({ graceMs: OFFLINE_GRACE_MS, clock });

  const calls = opts.calls ?? new Map<string, StaffCallSummary>([["CALL-01", sampleCall()]]);
  const staff = opts.staff ?? new Map<number, StaffSummary>([[10, sampleStaff()]]);
  let queuePositions = opts.queuePositions ?? [];
  const consentByCall = opts.consentByCall ?? new Map<string, ConsentState>();
  const ringingByAgent = opts.ringingByAgent ?? new Map<number, AgentIncomingCall>();
  const ongoingWithMedia = opts.ongoingWithMedia ?? [];
  const recordingByCall = opts.recordingByCall ?? new Map<string, { active: boolean; startedAt: Date | null }>();

  const locationByCall = opts.locationByCall ?? new Map<string, CallerLocation>();

  const log: string[] = [];
  const recordedConsents: RecordConsentInput[] = [];
  let sfuConnected = opts.sfuConnected ?? false;
  let produceCounter = 0;
  let forceInternalErrorOn: string | null = null;

  const deps: SignalingDeps = {
    corsOrigins: ["http://localhost:5173"],
    trustProxyHops: opts.trustProxyHops ?? 0,
    handshakeRateLimit: opts.handshakeRateLimit ?? { limit: 100, windowMs: 60_000 },
    eventRateLimit: opts.eventRateLimit ?? { limit: 100, windowMs: 60_000 },
    reconnectGraceMs: GRACE_MS,
    agentOfflineGraceMs: OFFLINE_GRACE_MS,
    finishedLingerMs: LINGER_MS,
    clock,
    timers,
    tokens,
    agentPresence,
    appEvents,
    authUseCases: {
      async authenticateStaff({ token }) {
        const verified = await tokens.verifyStaffToken(token);
        if (!verified) return null;
        const found = staff.get(verified.staffId);
        if (!found || !found.isActive) return null;
        return { staff: found, expiresAt: verified.expiresAt };
      },
    },
    callUseCases: {
      async getCall({ uuid }) {
        const c = calls.get(uuid);
        if (!c) throw notFound("Call not found");
        return c;
      },
      async getCallerLocation({ uuid }) {
        return locationByCall.get(uuid) ?? null;
      },
      async listQueuePositions() {
        log.push("listQueuePositions");
        return [...queuePositions];
      },
      async listOngoingWithMedia() {
        log.push("listOngoingWithMedia");
        return [...ongoingWithMedia];
      },
      async failCall({ uuid, reason }) {
        log.push(`failCall:${uuid}:${reason}`);
        const c = calls.get(uuid);
        if (!c || c.status !== "ONGOING") return null;
        const updated: StaffCallSummary = { ...c, status: "FAILED", endedAt: clock(), endedBy: "SYSTEM" };
        calls.set(uuid, updated);
        return updated;
      },
      async recordMediaConnected({ uuid, role, candidateType, reconnected }) {
        log.push(`mediaConnected:${uuid}:${role}:${candidateType}:${reconnected}`);
        return true;
      },
      async recordMediaDisconnected({ uuid, role }) {
        log.push(`mediaDisconnected:${uuid}:${role}`);
        return true;
      },
      async recordSignalingDisconnected({ uuid, role }) {
        log.push(`sigDisconnected:${uuid}:${role}`);
        return true;
      },
      async recordSignalingReconnected({ uuid, role }) {
        log.push(`sigReconnected:${uuid}:${role}`);
        return true;
      },
    },
    realtimeUseCases: {
      async joinCall({ claims }) {
        const call = (claims.role === "AGENT" ? opts.agentJoinSnapshot : undefined) ?? calls.get(claims.callUuid);
        if (!call) throw notFound("Call not found");
        const mine = claims.role === "AGENT" ? claims.staffId !== null && call.agentId === claims.staffId : call.deviceId === claims.deviceId;
        if (!mine) throw notFound("Call not found");
        if (call.endedAt && clock().getTime() - call.endedAt.getTime() > LINGER_MS) {
          throw conflict("The call has finished");
        }
        if (claims.role === "AGENT" && opts.agentJoinGate) {
          log.push(`agentJoinChecked:${claims.staffId}`);
          await opts.agentJoinGate;
        }
        return call;
      },
      async getIncomingCall({ uuid }) {
        const call = calls.get(uuid);
        if (!call) throw notFound("Call not found");
        return {
          call,
          context: { txRef: "TRX-100", cardLast4: "1234" },
          priority: call.callReason === "BLOCK_CARD" || call.callReason === "FRAUD_REPORT",
          customer: { cif: "CIF001", fullName: "Budi Santoso", phone: "08123456789" },
          ringExpiresAt: new Date(clock().getTime() + 30_000),
        };
      },
      async getAgentRingingCall({ agentId }) {
        return ringingByAgent.get(agentId) ?? null;
      },
      async getRecordingState({ uuid }) {
        return recordingByCall.get(uuid) ?? { active: false, startedAt: null };
      },
      async getRtpCapabilities({ claims }) {
        if (forceInternalErrorOn === "get_rtp_capabilities") throw new Error("sensitive db stack trace");
        const call = calls.get(claims.callUuid);
        if (!call || call.status !== "ONGOING") throw conflict("The call is not ongoing");
        return { rtpCapabilities: { codecs: [{ mimeType: "audio/opus" }] } };
      },
      async createTransport({ claims, direction }) {
        const call = calls.get(claims.callUuid);
        if (!call || call.status !== "ONGOING") throw conflict("The call is not ongoing");
        return {
          id: `tr-${claims.role}-${direction}`,
          iceParameters: { usernameFragment: "ufrag", password: "pwd" },
          iceCandidates: [],
          dtlsParameters: { fingerprints: [] },
        };
      },
      async connectTransport({ claims, transportId }) {
        const call = calls.get(claims.callUuid);
        if (!call || call.status !== "ONGOING") throw conflict("The call is not ongoing");
        log.push(`connectTransport:${claims.role}:${transportId}`);
      },
      async restartIce({ claims, transportId }) {
        const call = calls.get(claims.callUuid);
        if (!call || call.status !== "ONGOING") throw conflict("The call is not ongoing");
        log.push(`restartIce:${claims.role}:${transportId}`);
        return { iceParameters: { usernameFragment: "new-ufrag", password: "new-pwd" } };
      },
      async produce({ claims, transportId }) {
        const call = calls.get(claims.callUuid);
        if (!call || call.status !== "ONGOING") throw conflict("The call is not ongoing");
        produceCounter++;
        log.push(`produce:${claims.role}:${transportId}`);
        return { producerId: `prod-${produceCounter}` };
      },
      async consume({ claims, transportId }) {
        const call = calls.get(claims.callUuid);
        if (!call || call.status !== "ONGOING") throw conflict("The call is not ongoing");
        log.push(`consume:${claims.role}:${transportId}`);
        if (produceCounter === 0) return null;
        return { id: "cons-1", producerId: `prod-${produceCounter}`, kind: "audio", rtpParameters: { codecs: [] } };
      },
      async resumeConsumer({ claims, consumerId }) {
        const call = calls.get(claims.callUuid);
        if (!call || call.status !== "ONGOING") throw conflict("The call is not ongoing");
        log.push(`resumeConsumer:${claims.role}:${consumerId}`);
      },
      async assertMediaAllowed({ claims }) {
        const call = calls.get(claims.callUuid);
        if (!call || call.status !== "ONGOING") throw conflict("The call is not ongoing");
        return call;
      },
      async isMediaConnected({ uuid, role }) {
        log.push(`isMediaConnected:${uuid}:${role}`);
        return sfuConnected;
      },
      async closeMediaRoom({ uuid }) {
        log.push(`closeMediaRoom:${uuid}`);
      },
    },
    consentUseCases: {
      async getConsentState({ callUuid }) {
        return consentByCall.get(callUuid) ?? { decision: null, prompt: null };
      },
      async recordConsent(input) {
        recordedConsents.push(input);
        consentByCall.set(input.callUuid, { decision: input.decision, prompt: null });
        const call = calls.get(input.callUuid);
        if (call) {
          appEvents.publish({
            type: "CALL_CHANGED",
            cause: input.decision === "GIVEN" ? "RECORDING_CONSENT_GIVEN" : "RECORDING_CONSENT_DECLINED",
            call,
          });
        }
        return { decision: input.decision };
      },
    },
    staffUseCases: {
      async markAgentDisconnected({ staffId }) {
        log.push(`markAgentDisconnected:${staffId}`);
      },
    },
  };

  const httpServer: HttpServer = createServer();
  const signaling: SignalingHandle = attachSignaling(httpServer, deps);
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const port = (httpServer.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const openClients: ClientSocket[] = [];

  function connect(options: { token?: string; query?: Record<string, string>; headers?: Record<string, string>; transports?: ("polling" | "websocket")[] } = {}): ClientSocket {
    const client = ioClient(baseUrl, {
      path: "/ws/signaling",
      auth: options.token !== undefined ? { token: options.token } : {},
      query: options.query,
      extraHeaders: options.headers,
      reconnection: false,
      transports: options.transports ?? ["websocket"],
    });
    openClients.push(client);
    return client;
  }

  function connectReady(token: string, headers?: Record<string, string>): Promise<ClientSocket> {
    return new Promise((resolve, reject) => {
      const client = connect({ token, headers });
      client.once("connect", () => resolve(client));
      client.once("connect_error", (err) => reject(err));
    });
  }

  function connectExpectError(options: { token?: string; query?: Record<string, string>; headers?: Record<string, string> }): Promise<Error & { data?: { code?: string } }> {
    return new Promise((resolve, reject) => {
      const client = connect(options);
      client.once("connect", () => reject(new Error("Expected handshake to fail, but it connected")));
      client.once("connect_error", (err) => resolve(err as Error & { data?: { code?: string } }));
    });
  }

  function emitAck<T = unknown>(socket: ClientSocket, event: string, payload?: unknown): Promise<SignalingAck<T>> {
    return new Promise((resolve) => {
      if (payload === undefined) {
        socket.emit(event, (res: SignalingAck<T>) => resolve(res));
      } else {
        socket.emit(event, payload, (res: SignalingAck<T>) => resolve(res));
      }
    });
  }

  async function cleanup() {
    for (const c of openClients) c.disconnect();
    openClients.length = 0;
    await signaling.close();
    if (httpServer.listening) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  }

  return {
    signaling,
    tokens,
    appEvents,
    agentPresence,
    timers,
    calls,
    staff,
    consentByCall,
    ringingByAgent,
    recordingByCall,
    log,
    recordedConsents,
    setQueuePositions: (next: { uuid: string; position: number }[]) => {
      queuePositions = next;
    },
    setSfuConnected: (v: boolean) => {
      sfuConnected = v;
    },
    setForceInternalErrorOn: (event: string | null) => {
      forceInternalErrorOn = event;
    },
    advanceClock: (ms: number) => {
      now += ms;
    },
    connect,
    connectReady,
    connectExpectError,
    emitAck,
    cleanup,
  };
}

let activeCleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  if (activeCleanup) {
    await activeCleanup();
    activeCleanup = null;
  }
});

describe("handshake authentication & rate limiting", () => {
  test("accepts Authorization: Bearer header as fallback to handshake auth.token (e.g. Postman Socket.IO)", async () => {
    const h = await createHarness();
    activeCleanup = h.cleanup;
    const { token: agentToken } = await h.tokens.issueStaffToken(10);

    // HTTP polling handshake (like Postman Socket.IO) sends custom Authorization headers.
    const client = h.connect({ headers: { authorization: `Bearer ${agentToken}` }, transports: ["polling"] });
    const stateP = new Promise<{ availability: string }>((resolve) => client.once("agent_state", resolve));
    await new Promise<void>((resolve, reject) => {
      client.once("connect", () => resolve());
      client.once("connect_error", reject);
    });
    expect((await stateP).availability).toBe("AVAILABLE");
  });

  test("rejects missing token, query-string token, invalid token, and guest token", async () => {
    const h = await createHarness();
    activeCleanup = h.cleanup;

    const callToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const guestToken = (await h.tokens.issueGuestToken({ callUuid: "CALL-01", deviceId: "dev-caller-1", guestName: "Guest", guestPhone: null })).token;

    const errMissing = await h.connectExpectError({});
    expect(errMissing.data?.code).toBe("UNAUTHORIZED");

    // Token passed via URL query string must NEVER be accepted.
    const errQuery = await h.connectExpectError({ query: { token: callToken } });
    expect(errQuery.data?.code).toBe("UNAUTHORIZED");

    const errGarbage = await h.connectExpectError({ token: "not-a-jwt" });
    expect(errGarbage.data?.code).toBe("UNAUTHORIZED");

    const errGuest = await h.connectExpectError({ token: guestToken });
    expect(errGuest.data?.code).toBe("UNAUTHORIZED");
  });

  test("rejects non-AGENT staff tokens with FORBIDDEN and deactivated agents with UNAUTHORIZED", async () => {
    const staff = new Map<number, StaffSummary>([
      [10, sampleStaff({ id: 10, role: "AGENT", isActive: false })],
      [20, sampleStaff({ id: 20, role: "SUPERVISOR", agent: null })],
      [30, sampleStaff({ id: 30, role: "ADMIN", agent: null })],
    ]);
    const h = await createHarness({ staff });
    activeCleanup = h.cleanup;

    const inactiveToken = (await h.tokens.issueStaffToken(10)).token;
    const supToken = (await h.tokens.issueStaffToken(20)).token;
    const adminToken = (await h.tokens.issueStaffToken(30)).token;

    expect((await h.connectExpectError({ token: inactiveToken })).data?.code).toBe("UNAUTHORIZED");
    expect((await h.connectExpectError({ token: supToken })).data?.code).toBe("FORBIDDEN");
    expect((await h.connectExpectError({ token: adminToken })).data?.code).toBe("FORBIDDEN");
  });

  test("rejects call token for unknown call, wrong device, or finished call past linger", async () => {
    const calls = new Map<string, StaffCallSummary>([
      ["CALL-01", sampleCall()],
      ["CALL-OLD", sampleCall({ uuid: "CALL-OLD", status: "ENDED", endedAt: new Date(T0.getTime() - LINGER_MS - 5_000) })],
    ]);
    const h = await createHarness({ calls });
    activeCleanup = h.cleanup;

    const wrongDevice = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "other-device", staffId: null })).token;
    const unknownCall = (await h.tokens.issueCallToken({ callUuid: "CALL-99", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const oldCall = (await h.tokens.issueCallToken({ callUuid: "CALL-OLD", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;

    expect((await h.connectExpectError({ token: wrongDevice })).data?.code).toBe("NOT_FOUND");
    expect((await h.connectExpectError({ token: unknownCall })).data?.code).toBe("NOT_FOUND");
    expect((await h.connectExpectError({ token: oldCall })).data?.code).toBe("CONFLICT");
  });

  test("enforces per-IP handshake rate limit and respects trustProxyHops", async () => {
    const h = await createHarness({
      trustProxyHops: 1,
      handshakeRateLimit: { limit: 2, windowMs: 60_000 },
    });
    activeCleanup = h.cleanup;

    const token = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;

    // Two connections from forwarded IP 203.0.113.10 succeed; the 3rd is rate-limited.
    const c1 = await h.connectReady(token, { "x-forwarded-for": "203.0.113.10" });
    const c2 = await h.connectReady(token, { "x-forwarded-for": "203.0.113.10" });
    c1.disconnect();
    c2.disconnect();

    const blocked = await h.connectExpectError({ token, headers: { "x-forwarded-for": "203.0.113.10" } });
    expect(blocked.data?.code).toBe("RATE_LIMITED");

    // Different client IP behind the same proxy still gets through.
    const c3 = await h.connectReady(token, { "x-forwarded-for": "203.0.113.11" });
    expect(c3.connected).toBe(true);
  });

  test("ignores spoofed X-Forwarded-For when trustProxyHops is 0", async () => {
    const h = await createHarness({
      trustProxyHops: 0,
      handshakeRateLimit: { limit: 1, windowMs: 60_000 },
    });
    activeCleanup = h.cleanup;

    const token = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const c1 = await h.connectReady(token, { "x-forwarded-for": "198.51.100.1" });
    c1.disconnect();

    // Changing X-Forwarded-For does NOT bypass the rate limit when trustProxyHops = 0.
    const blocked = await h.connectExpectError({ token, headers: { "x-forwarded-for": "198.51.100.2" } });
    expect(blocked.data?.code).toBe("RATE_LIMITED");
  });
});

describe("call socket initial state & caller-safe filtering", () => {
  test("QUEUED caller receives caller-safe call_state (no agentNotes/agentId) and initial queue_position", async () => {
    const calls = new Map<string, StaffCallSummary>([
      ["CALL-Q", sampleCall({ uuid: "CALL-Q", status: "QUEUED", agentId: null, answeredAt: null, agentNotes: "do-not-leak" })],
    ]);
    const h = await createHarness({ calls, queuePositions: [{ uuid: "CALL-Q", position: 3 }] });
    activeCleanup = h.cleanup;

    const token = (await h.tokens.issueCallToken({ callUuid: "CALL-Q", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const states: Record<string, unknown>[] = [];
    const positions: { position: number }[] = [];

    const client = h.connect({ token });
    client.on("call_state", (s: Record<string, unknown>) => states.push(s));
    client.on("queue_position", (p: { position: number }) => positions.push(p));

    await until(() => states.length === 1 && positions.length === 1, "caller initial state and queue position");

    expect(states[0]?.uuid).toBe("CALL-Q");
    expect(states[0]?.status).toBe("QUEUED");
    expect(states[0]).not.toHaveProperty("agentNotes");
    expect(states[0]).not.toHaveProperty("agentId");
    expect(states[0]).not.toHaveProperty("deviceId");
    expect(positions[0]).toEqual({ position: 3 });
  });

  test("ONGOING caller receives consent_prompt when undecided and consent_recorded when already decided", async () => {
    const consentByCall = new Map<string, ConsentState>([
      ["CALL-01", { decision: null, prompt: samplePrompt("CALL-01") }],
    ]);
    const h = await createHarness({ consentByCall });
    activeCleanup = h.cleanup;

    const token = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const prompts: ConsentPrompt[] = [];
    const c1 = h.connect({ token });
    c1.on("consent_prompt", (p: ConsentPrompt) => prompts.push(p));
    await until(() => prompts.length === 1, "consent_prompt on join");
    expect(prompts[0]?.textVersion).toBe("v1.0");
    c1.disconnect();

    // Now consent has been decided; rejoining caller gets consent_recorded instead of prompt.
    consentByCall.set("CALL-01", { decision: "DECLINED", prompt: null });
    const decisions: { decision: ConsentDecision }[] = [];
    const c2 = h.connect({ token });
    c2.on("consent_recorded", (d: { decision: ConsentDecision }) => decisions.push(d));
    await until(() => decisions.length === 1, "consent_recorded on rejoin");
    expect(decisions[0]).toEqual({ decision: "DECLINED" });
  });

  test("AGENT joining ONGOING call receives full staff call_state and CALLER peer_connection", async () => {
    const h = await createHarness();
    activeCleanup = h.cleanup;

    const callerToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const agentToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "AGENT", deviceId: "staff-10", staffId: 10 })).token;

    await h.connectReady(callerToken);

    const agentStates: Record<string, unknown>[] = [];
    const peerEvents: { role: string; signaling: string; media: string }[] = [];
    const agent = h.connect({ token: agentToken });
    agent.on("call_state", (s: Record<string, unknown>) => agentStates.push(s));
    agent.on("peer_connection", (p: { role: string; signaling: string; media: string }) => peerEvents.push(p));

    await until(() => agentStates.length === 1 && peerEvents.some((p) => p.role === "CALLER"), "agent initial sync");

    expect(agentStates[0]?.agentNotes).toBe("internal secret note");
    expect(agentStates[0]?.agentId).toBe(10);
    expect(agentStates[0]?.customer).toEqual({
      id: 7,
      cif: "CIF001",
      fullName: "Budi Santoso",
      phone: "08123456789",
      hasWondrAccount: true,
    });
    expect(peerEvents.find((p) => p.role === "CALLER")).toEqual({ role: "CALLER", signaling: "CONNECTED", media: "UNKNOWN" });
  });
});

describe("media signaling events, consent, validation & per-socket rate limit", () => {
  test("full mediasoup signaling round-trip and producer_ready delivered only to the other side", async () => {
    const h = await createHarness();
    activeCleanup = h.cleanup;

    const callerToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const agentToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "AGENT", deviceId: "staff-10", staffId: 10 })).token;

    const caller = await h.connectReady(callerToken);
    const agent = await h.connectReady(agentToken);

    const callerReady: { role: string }[] = [];
    const agentReady: { role: string }[] = [];
    caller.on("producer_ready", (p: { role: string }) => callerReady.push(p));
    agent.on("producer_ready", (p: { role: string }) => agentReady.push(p));

    // get_rtp_capabilities works with omitted payload and with {}.
    const caps = await h.emitAck<{ rtpCapabilities: unknown }>(caller, "get_rtp_capabilities");
    expect(caps.ok).toBe(true);

    // create_transport validates direction.
    const badDir = await h.emitAck(caller, "create_transport", { direction: "both" });
    expect(badDir).toEqual({ ok: false, error: { code: "VALIDATION_ERROR", message: expect.any(String) } });

    const sendTr = await h.emitAck<{ id: string }>(caller, "create_transport", { direction: "send" });
    expect(sendTr.ok).toBe(true);
    if (!sendTr.ok) throw new Error("expected sendTr");

    const connRes = await h.emitAck(caller, "connect_transport", { transportId: sendTr.data.id, dtlsParameters: { role: "client" } });
    expect(connRes).toEqual({ ok: true, data: {} });

    const iceRes = await h.emitAck<{ iceParameters: unknown }>(caller, "restart_ice", { transportId: sendTr.data.id });
    expect(iceRes.ok).toBe(true);

    // consume before any producer returns { consumer: null }.
    const recvTr = await h.emitAck<{ id: string }>(agent, "create_transport", { direction: "recv" });
    expect(recvTr.ok).toBe(true);
    if (!recvTr.ok) throw new Error("expected recvTr");
    const beforeProd = await h.emitAck<{ consumer: unknown }>(agent, "consume", { transportId: recvTr.data.id, rtpCapabilities: { codecs: [] } });
    expect(beforeProd).toEqual({ ok: true, data: { consumer: null } });

    // Caller produces -> Agent gets producer_ready { role: "CALLER" }; Caller does NOT.
    const prodRes = await h.emitAck<{ producerId: string }>(caller, "produce", { transportId: sendTr.data.id, rtpParameters: { codecs: [] } });
    expect(prodRes).toEqual({ ok: true, data: { producerId: "prod-1" } });

    await until(() => agentReady.length === 1, "agent producer_ready");
    expect(agentReady).toEqual([{ role: "CALLER" }]);
    expect(callerReady).toEqual([]);

    // Agent consumes & resumes.
    const afterProd = await h.emitAck<{ consumer: { id: string } | null }>(agent, "consume", { transportId: recvTr.data.id, rtpCapabilities: { codecs: [] } });
    expect(afterProd.ok).toBe(true);
    if (!afterProd.ok || !afterProd.data.consumer) throw new Error("expected consumer");

    const resumeRes = await h.emitAck(agent, "resume_consumer", { consumerId: afterProd.data.consumer.id });
    expect(resumeRes).toEqual({ ok: true, data: {} });

    // media_connected & media_disconnected update tracker and emit peer_connection.
    const peersOnAgent: { role: string; signaling: string; media: string }[] = [];
    agent.on("peer_connection", (p: { role: string; signaling: string; media: string }) => peersOnAgent.push(p));

    expect(await h.emitAck(caller, "media_connected", { candidateType: "DIRECT" })).toEqual({ ok: true, data: {} });
    expect(await h.emitAck(caller, "media_disconnected")).toEqual({ ok: true, data: {} });
    await h.signaling.idle();

    expect(h.log).toContain("mediaConnected:CALL-01:CALLER:DIRECT:false");
    expect(h.log).toContain("mediaDisconnected:CALL-01:CALLER");
    await until(() => peersOnAgent.some((p) => p.media === "DISCONNECTED"), "peer_connection media disconnected");
  });

  test("consent is CALLER-only, checks callUuid match, records with clientIp, and broadcasts consent_recorded", async () => {
    const h = await createHarness();
    activeCleanup = h.cleanup;

    const callerToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const agentToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "AGENT", deviceId: "staff-10", staffId: 10 })).token;

    const caller = await h.connectReady(callerToken);
    const agent = await h.connectReady(agentToken);

    const callerConsent: { decision: string }[] = [];
    const agentConsent: { decision: string }[] = [];
    caller.on("consent_recorded", (d: { decision: string }) => callerConsent.push(d));
    agent.on("consent_recorded", (d: { decision: string }) => agentConsent.push(d));

    // Agent cannot submit consent.
    const agentAttempt = await h.emitAck(agent, "consent", {
      callUuid: "CALL-01",
      decision: "GIVEN",
      textVersion: "v1.0",
      nonce: "nonce-1",
    });
    expect(agentAttempt).toEqual({ ok: false, error: { code: "FORBIDDEN", message: expect.any(String) } });

    // Caller with mismatched callUuid is refused.
    const wrongUuid = await h.emitAck(caller, "consent", {
      callUuid: "CALL-OTHER",
      decision: "GIVEN",
      textVersion: "v1.0",
      nonce: "nonce-1",
    });
    expect(wrongUuid).toEqual({ ok: false, error: { code: "FORBIDDEN", message: expect.any(String) } });

    // Valid caller consent succeeds and broadcasts to both sides.
    const okRes = await h.emitAck<{ decision: string }>(caller, "consent", {
      callUuid: "CALL-01",
      decision: "GIVEN",
      textVersion: "v1.0",
      nonce: "nonce-CALL-01",
      deviceInfo: "wondr-ios/3.4",
    });
    expect(okRes).toEqual({ ok: true, data: { decision: "GIVEN" } });
    expect(h.recordedConsents).toHaveLength(1);
    expect(h.recordedConsents[0]).toMatchObject({
      callUuid: "CALL-01",
      deviceId: "dev-caller-1",
      decision: "GIVEN",
      textVersion: "v1.0",
      nonce: "nonce-CALL-01",
      deviceInfo: "wondr-ios/3.4",
      clientIp: "127.0.0.1",
    });

    await until(() => callerConsent.length === 1 && agentConsent.length === 1, "consent_recorded broadcast");
    expect(callerConsent[0]).toEqual({ decision: "GIVEN" });
    expect(agentConsent[0]).toEqual({ decision: "GIVEN" });
  });

  test("handles missing ack callback, per-socket rate limit, and hides internal error details", async () => {
    const h = await createHarness({ eventRateLimit: { limit: 3, windowMs: 60_000 } });
    activeCleanup = h.cleanup;

    const token = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const caller = await h.connectReady(token);

    // Fire-and-forget without ack must not crash (counts as event #1).
    caller.emit("get_rtp_capabilities", {});

    // Internal error hides stack trace and raw message (event #2).
    h.setForceInternalErrorOn("get_rtp_capabilities");
    const internalErr = await h.emitAck(caller, "get_rtp_capabilities", {});
    expect(internalErr).toEqual({ ok: false, error: { code: "INTERNAL_ERROR", message: "An internal error occurred" } });
    h.setForceInternalErrorOn(null);

    // Event #3 succeeds, event #4 hits RATE_LIMITED.
    const ok3 = await h.emitAck(caller, "get_rtp_capabilities", {});
    expect(ok3.ok).toBe(true);

    const limited = await h.emitAck(caller, "get_rtp_capabilities", {});
    expect(limited).toEqual({ ok: false, error: { code: "RATE_LIMITED", message: expect.any(String) } });
  });

  test("media events are rejected with CONFLICT while call is not ONGOING", async () => {
    const calls = new Map<string, StaffCallSummary>([
      ["CALL-Q", sampleCall({ uuid: "CALL-Q", status: "QUEUED", agentId: null, answeredAt: null })],
    ]);
    const h = await createHarness({ calls });
    activeCleanup = h.cleanup;

    const token = (await h.tokens.issueCallToken({ callUuid: "CALL-Q", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const caller = await h.connectReady(token);

    expect(await h.emitAck(caller, "get_rtp_capabilities", {})).toEqual({
      ok: false,
      error: { code: "CONFLICT", message: "The call is not ongoing" },
    });
    expect(await h.emitAck(caller, "media_connected", { candidateType: "DIRECT" })).toEqual({
      ok: false,
      error: { code: "CONFLICT", message: "The call is not ongoing" },
    });
    expect(await h.emitAck(caller, "media_disconnected", {})).toEqual({
      ok: false,
      error: { code: "CONFLICT", message: "The call is not ongoing" },
    });
  });
});

describe("agent socket presence, offline grace & incoming calls", () => {
  test("emits agent_state and ringing incoming_call on connect, and marks offline after grace only when last tab drops", async () => {
    const ringingCall = sampleCall({ uuid: "CALL-RING", status: "RINGING", agentId: 10, answeredAt: null });
    const ringingByAgent = new Map<number, AgentIncomingCall>([
      [
        10,
        {
          call: ringingCall,
          context: { txRef: "TRX-9" },
          priority: true,
          customer: { cif: "CIF001", fullName: "Siti", phone: "08111" },
          ringExpiresAt: new Date(T0.getTime() + 30_000),
        },
      ],
    ]);
    const h = await createHarness({ ringingByAgent });
    activeCleanup = h.cleanup;

    const staffToken = (await h.tokens.issueStaffToken(10)).token;
    const agentStates: { availability: string; statusChangedAt: string }[] = [];
    const incoming: { call: { uuid: string }; priority: boolean; ringExpiresAt: string }[] = [];

    const tab1 = h.connect({ token: staffToken });
    tab1.on("agent_state", (s: { availability: string; statusChangedAt: string }) => agentStates.push(s));
    tab1.on("incoming_call", (i: { call: { uuid: string }; priority: boolean; ringExpiresAt: string }) => incoming.push(i));

    await until(() => agentStates.length === 1 && incoming.length === 1, "agent connect pushes");
    expect(agentStates[0]).toEqual({ availability: "AVAILABLE", statusChangedAt: T0.toISOString() });
    expect(incoming[0]?.call.uuid).toBe("CALL-RING");
    expect(incoming[0]?.priority).toBe(true);
    expect(incoming[0]?.ringExpiresAt).toBe(new Date(T0.getTime() + 30_000).toISOString());
    expect(h.agentPresence.isConnected(10)).toBe(true);

    // Open a 2nd tab and close the 1st: still connected, no offline timer.
    const tab2 = await h.connectReady(staffToken);
    tab1.disconnect();
    await until(() => h.agentPresence.isConnected(10), "still connected via tab2");
    h.timers.advance(OFFLINE_GRACE_MS * 2);
    await h.signaling.idle();
    expect(h.log).not.toContain("markAgentDisconnected:10");

    // Close the 2nd tab, then reconnect before grace expires: timer is cancelled.
    tab2.disconnect();
    await until(() => !h.agentPresence.isConnected(10), "disconnected after tab2 closed");
    h.timers.advance(OFFLINE_GRACE_MS - 1_000);
    const tab3 = await h.connectReady(staffToken);
    h.timers.advance(OFFLINE_GRACE_MS * 2);
    await h.signaling.idle();
    expect(h.log).not.toContain("markAgentDisconnected:10");

    // Close tab3 and let grace expire: markAgentDisconnected runs.
    tab3.disconnect();
    await until(() => !h.agentPresence.isConnected(10), "disconnected after tab3 closed");
    h.timers.advance(OFFLINE_GRACE_MS);
    await h.signaling.idle();
    expect(h.log).toContain("markAgentDisconnected:10");
  });
});

describe("event bus broadcasts", () => {
  test("RINGING sends incoming_call to agent; subsequent CANCELLED (agentId=null) still pushes call_state to that agent", async () => {
    const queued = sampleCall({ uuid: "CALL-R1", status: "QUEUED", agentId: null, answeredAt: null });
    const ringing = { ...queued, status: "RINGING" as CallStatus, agentId: 10 };
    const cancelled = { ...queued, status: "CANCELLED" as CallStatus, agentId: null, endedAt: clockDate(10_000), endedBy: "CALLER" as const };
    const calls = new Map<string, StaffCallSummary>([["CALL-R1", ringing]]);
    const h = await createHarness({ calls });
    activeCleanup = h.cleanup;

    const staffToken = (await h.tokens.issueStaffToken(10)).token;
    const agentSock = await h.connectReady(staffToken);

    const incoming: { call: { uuid: string } }[] = [];
    const callStates: { uuid: string; status: string; customer?: Record<string, unknown> | null }[] = [];
    agentSock.on("incoming_call", (i: { call: { uuid: string } }) => incoming.push(i));
    agentSock.on("call_state", (s: { uuid: string; status: string; customer?: Record<string, unknown> | null }) => callStates.push(s));

    h.appEvents.publish({ type: "CALL_CHANGED", cause: "RINGING", call: ringing });
    await until(() => incoming.length === 1 && callStates.length === 1, "ringing push to agent");
    expect(incoming[0]?.call.uuid).toBe("CALL-R1");
    expect(callStates[0]?.customer).toEqual({
      id: 7,
      cif: "CIF001",
      fullName: "Budi Santoso",
      phone: "08123456789",
      hasWondrAccount: true,
    });

    // Caller cancels while ringing -> agentId becomes null, yet agent still receives CANCELLED call_state!
    calls.set("CALL-R1", cancelled);
    h.appEvents.publish({ type: "CALL_CHANGED", cause: "CANCELLED", call: cancelled });
    await until(() => callStates.some((s) => s.status === "CANCELLED"), "cancelled call_state to previously-ringing agent");
    expect(callStates.at(-1)?.status).toBe("CANCELLED");
    expect(callStates.at(-1)?.customer).toEqual({
      id: 7,
      cif: "CIF001",
      fullName: "Budi Santoso",
      phone: "08123456789",
      hasWondrAccount: true,
    });
  });

  test("ANSWERED sends consent_prompt to CALLER only; CARD_BLOCKED, TICKET_CREATED, AGENT_CHANGED and queue_position fan out correctly", async () => {
    const queued1 = sampleCall({ uuid: "CALL-Q1", status: "QUEUED", agentId: null, answeredAt: null });
    const queued2 = sampleCall({ uuid: "CALL-Q2", status: "QUEUED", deviceId: "dev-caller-2", agentId: null, answeredAt: null });
    const calls = new Map<string, StaffCallSummary>([
      ["CALL-Q1", queued1],
      ["CALL-Q2", queued2],
    ]);
    const consentByCall = new Map<string, ConsentState>([
      ["CALL-Q1", { decision: null, prompt: samplePrompt("CALL-Q1") }],
    ]);
    const h = await createHarness({
      calls,
      consentByCall,
      queuePositions: [
        { uuid: "CALL-Q1", position: 1 },
        { uuid: "CALL-Q2", position: 2 },
      ],
    });
    activeCleanup = h.cleanup;

    const c1Token = (await h.tokens.issueCallToken({ callUuid: "CALL-Q1", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const c2Token = (await h.tokens.issueCallToken({ callUuid: "CALL-Q2", role: "CALLER", deviceId: "dev-caller-2", staffId: null })).token;
    const staffToken = (await h.tokens.issueStaffToken(10)).token;

    const c1 = await h.connectReady(c1Token);
    const c2 = await h.connectReady(c2Token);
    const agentSock = await h.connectReady(staffToken);

    const c1Prompts: ConsentPrompt[] = [];
    const c1Blocks: { maskedNumber: string; blockRef: string; blockedAt: string }[] = [];
    const c1Tickets: { ticketNumber: string; subject: string }[] = [];
    const c2Positions: { position: number }[] = [];
    const agentStates: { availability: string; statusChangedAt: string }[] = [];

    c1.on("consent_prompt", (p: ConsentPrompt) => c1Prompts.push(p));
    c1.on("card_blocked", (b: { maskedNumber: string; blockRef: string; blockedAt: string }) => c1Blocks.push(b));
    c1.on("ticket_created", (t: { ticketNumber: string; subject: string }) => c1Tickets.push(t));
    c2.on("queue_position", (p: { position: number }) => c2Positions.push(p));
    agentSock.on("agent_state", (s: { availability: string; statusChangedAt: string }) => agentStates.push(s));

    // Wait for initial queue positions first.
    await h.signaling.idle();

    // CALL-Q1 starts RINGING -> CALL-Q2 moves from position 2 to position 1!
    h.setQueuePositions([{ uuid: "CALL-Q2", position: 1 }]);
    const ringing1: StaffCallSummary = { ...queued1, status: "RINGING", agentId: 10 };
    calls.set("CALL-Q1", ringing1);
    h.appEvents.publish({ type: "CALL_CHANGED", cause: "RINGING", call: ringing1 });

    await until(() => c2Positions.some((p) => p.position === 1), "c2 queue_position updated to 1");

    // CALL-Q1 ANSWERED -> CALLER gets consent_prompt.
    const ongoing1: StaffCallSummary = { ...ringing1, status: "ONGOING", answeredAt: clockDate(5_000) };
    calls.set("CALL-Q1", ongoing1);
    h.appEvents.publish({ type: "CALL_CHANGED", cause: "ANSWERED", call: ongoing1 });
    await until(() => c1Prompts.length === 1, "consent_prompt on ANSWERED");
    expect(c1Prompts[0]?.nonce).toBe("nonce-CALL-Q1");

    // CARD_BLOCKED and TICKET_CREATED go to call room (and NOT to CALL-Q2!).
    const c2Blocks: unknown[] = [];
    c2.on("card_blocked", (b) => c2Blocks.push(b));

    h.appEvents.publish({ type: "CARD_BLOCKED", callUuid: "CALL-Q1", maskedNumber: "5264 **** **** 1234", blockRef: "BLK-001", blockedAt: T0 });
    h.appEvents.publish({ type: "TICKET_CREATED", callUuid: "CALL-Q1", ticketNumber: "TKT-20261207-0001", subject: "Penggantian Kartu" });
    h.appEvents.publish({ type: "AGENT_CHANGED", staff: sampleStaff({ agent: { employeeCode: "AGT-01", availability: "WRAP_UP", statusChangedAt: clockDate(20_000) } }) });

    await until(() => c1Blocks.length === 1 && c1Tickets.length === 1 && agentStates.some((s) => s.availability === "WRAP_UP"), "domain events");
    expect(c1Blocks[0]).toEqual({ maskedNumber: "5264 **** **** 1234", blockRef: "BLK-001", blockedAt: T0.toISOString() });
    expect(c1Tickets[0]).toEqual({ ticketNumber: "TKT-20261207-0001", subject: "Penggantian Kartu" });
    expect(c2Blocks).toEqual([]);
  });

  test("final call status closes media room and disconnects sockets after finishedLingerMs", async () => {
    const h = await createHarness();
    activeCleanup = h.cleanup;

    const callerToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const caller = await h.connectReady(callerToken);

    const ended = sampleCall({ status: "ENDED", endedAt: clockDate(30_000), endedBy: "AGENT" });
    h.calls.set("CALL-01", ended);
    h.appEvents.publish({ type: "CALL_CHANGED", cause: "ENDED", call: ended });
    await h.signaling.idle();

    expect(h.log).toContain("closeMediaRoom:CALL-01");
    // Socket stays connected during the 60 s wrap-up linger window.
    expect(caller.connected).toBe(true);

    // After linger expires, server disconnects the socket.
    h.timers.advance(LINGER_MS);
    await until(() => !caller.connected, "linger disconnect");
  });
});

describe("reconnect grace, startup recovery & graceful shutdown", () => {
  test("dropping CALLER socket during ONGOING records disconnect, notifies AGENT, and fails call after grace", async () => {
    const h = await createHarness({ sfuConnected: false });
    activeCleanup = h.cleanup;

    const callerToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const agentToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "AGENT", deviceId: "staff-10", staffId: 10 })).token;

    const caller = await h.connectReady(callerToken);
    const agent = await h.connectReady(agentToken);

    const peerUpdates: { role: string; signaling: string }[] = [];
    agent.on("peer_connection", (p: { role: string; signaling: string }) => peerUpdates.push(p));

    caller.disconnect();
    await until(() => peerUpdates.some((p) => p.role === "CALLER" && p.signaling === "DISCONNECTED"), "peer_connection disconnected");
    await h.signaling.idle();
    expect(h.log).toContain("sigDisconnected:CALL-01:CALLER");

    h.timers.advance(GRACE_MS);
    await h.signaling.idle();
    expect(h.log.some((l) => l.startsWith("failCall:CALL-01:"))).toBe(true);
  });

  test("recoverOngoingCalls restores grace timers for both sides of ONGOING calls with prior media", async () => {
    const h = await createHarness({ ongoingWithMedia: [{ uuid: "CALL-01", agentId: 10 }], sfuConnected: false });
    activeCleanup = h.cleanup;

    await h.signaling.recoverOngoingCalls();
    await h.signaling.idle();

    expect(h.log).toContain("sigDisconnected:CALL-01:CALLER");
    expect(h.log).toContain("sigDisconnected:CALL-01:AGENT");

    h.timers.advance(GRACE_MS);
    await h.signaling.idle();
    expect(h.log.filter((l) => l.startsWith("failCall:CALL-01:"))).toHaveLength(1);
  });

  test("close() notifies clients with server_shutdown and cancels timers without recording failures", async () => {
    const h = await createHarness();
    activeCleanup = h.cleanup;

    const callerToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const caller = await h.connectReady(callerToken);

    const shutdowns: unknown[] = [];
    caller.on("server_shutdown", (payload) => shutdowns.push(payload));

    await h.signaling.close();
    await until(() => shutdowns.length === 1 && !caller.connected, "server_shutdown and disconnect");

    h.timers.advance(GRACE_MS * 2);
    await h.signaling.idle();
    expect(h.log.some((l) => l.startsWith("sigDisconnected:"))).toBe(false);
    expect(h.log.some((l) => l.startsWith("failCall:"))).toBe(false);
  });
});

function clockDate(offsetMs: number): Date {
  return new Date(T0.getTime() + offsetMs);
}

describe("recording_state (REC badge, R3)", () => {
  test("RECORDING_STARTED and RECORDING_STOPPED reach both the caller and the agent", async () => {
    const h = await createHarness();
    activeCleanup = h.cleanup;

    const callerToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const agentToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "AGENT", deviceId: "staff-10", staffId: 10 })).token;
    const callerStates: unknown[] = [];
    const agentStates: unknown[] = [];
    const caller = h.connect({ token: callerToken });
    const agent = h.connect({ token: agentToken });
    caller.on("recording_state", (s: unknown) => callerStates.push(s));
    agent.on("recording_state", (s: unknown) => agentStates.push(s));
    // Joining an ONGOING call that is not recorded yet: the badge starts off.
    await until(() => callerStates.length === 1 && agentStates.length === 1, "recording_state on join");
    expect(callerStates[0]).toEqual({ active: false });
    expect(agentStates[0]).toEqual({ active: false });

    const startedAt = new Date(T0.getTime() + 7_000);
    h.recordingByCall.set("CALL-01", { active: true, startedAt });
    h.appEvents.publish({ type: "CALL_CHANGED", cause: "RECORDING_STARTED", call: sampleCall() });
    await until(() => callerStates.length === 2 && agentStates.length === 2, "recording_state active on both sides");
    expect(callerStates[1]).toEqual({ active: true, startedAt: startedAt.toISOString() });
    expect(agentStates[1]).toEqual({ active: true, startedAt: startedAt.toISOString() });

    h.recordingByCall.set("CALL-01", { active: false, startedAt: null });
    h.appEvents.publish({ type: "CALL_CHANGED", cause: "RECORDING_STOPPED", call: sampleCall() });
    await until(() => callerStates.length === 3 && agentStates.length === 3, "recording_state inactive on both sides");
    expect(callerStates[2]).toEqual({ active: false });
    expect(agentStates[2]).toEqual({ active: false });
  });

  test("a caller and an agent that (re)join an ONGOING call get the current recording_state", async () => {
    const startedAt = new Date(T0.getTime() + 9_000);
    const h = await createHarness({ recordingByCall: new Map([["CALL-01", { active: true, startedAt }]]) });
    activeCleanup = h.cleanup;

    const callerToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const agentToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "AGENT", deviceId: "staff-10", staffId: 10 })).token;

    for (const token of [callerToken, agentToken, callerToken]) {
      const states: unknown[] = [];
      const socket = h.connect({ token });
      socket.on("recording_state", (s: unknown) => states.push(s));
      await until(() => states.length === 1, "recording_state on join");
      expect(states[0]).toEqual({ active: true, startedAt: startedAt.toISOString() });
      socket.disconnect();
    }
  });

  test("a call that is not ONGOING gets no recording_state on join", async () => {
    const h = await createHarness({
      calls: new Map([["CALL-01", sampleCall({ status: "QUEUED", agentId: null, answeredAt: null })]]),
      recordingByCall: new Map([["CALL-01", { active: true, startedAt: T0 }]]),
    });
    activeCleanup = h.cleanup;

    const callerToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const states: unknown[] = [];
    const socket = h.connect({ token: callerToken });
    socket.on("recording_state", (s: unknown) => states.push(s));
    const callStates: unknown[] = [];
    socket.on("call_state", (s: unknown) => callStates.push(s));
    await until(() => callStates.length === 1, "call_state on join");
    await h.signaling.idle();
    expect(states).toEqual([]);
  });
});

describe("hold_state and hold_reminder", () => {
  test("HOLD_STARTED and HOLD_ENDED emit hold_state to both sides and call_state carries onHoldSince", async () => {
    const h = await createHarness();
    activeCleanup = h.cleanup;

    const callerToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const agentToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "AGENT", deviceId: "staff-10", staffId: 10 })).token;
    const callerHolds: unknown[] = [];
    const agentHolds: unknown[] = [];
    const callerCallStates: { onHoldSince?: unknown }[] = [];

    const caller = h.connect({ token: callerToken });
    const agent = h.connect({ token: agentToken });
    caller.on("hold_state", (p: unknown) => callerHolds.push(p));
    agent.on("hold_state", (p: unknown) => agentHolds.push(p));
    caller.on("call_state", (p: { onHoldSince?: unknown }) => callerCallStates.push(p));

    await until(() => callerHolds.length === 1 && agentHolds.length === 1, "initial hold_state");
    expect(callerHolds[0]).toEqual({ onHold: false });
    expect(agentHolds[0]).toEqual({ onHold: false });
    expect(callerCallStates[0]?.onHoldSince).toBeNull();

    const since = new Date(T0.getTime() + 12_000);
    h.appEvents.publish({ type: "CALL_CHANGED", cause: "HOLD_STARTED", call: sampleCall({ heldAt: since }) });
    await until(() => callerHolds.length === 2 && agentHolds.length === 2, "hold_state on HOLD_STARTED");
    expect(callerHolds[1]).toEqual({ onHold: true, since: since.toISOString() });
    expect(agentHolds[1]).toEqual({ onHold: true, since: since.toISOString() });
    expect(callerCallStates.at(-1)?.onHoldSince).toBe(since.toISOString());

    h.appEvents.publish({ type: "CALL_CHANGED", cause: "HOLD_ENDED", call: sampleCall({ heldAt: null }) });
    await until(() => callerHolds.length === 3 && agentHolds.length === 3, "hold_state on HOLD_ENDED");
    expect(callerHolds[2]).toEqual({ onHold: false });
    expect(agentHolds[2]).toEqual({ onHold: false });
    expect(callerCallStates.at(-1)?.onHoldSince).toBeNull();
  });

  test("rejoining a held ONGOING call emits hold_state { onHold: true, since } immediately, and hold_reminder goes to agent room", async () => {
    const since = new Date(T0.getTime() + 15_000);
    const h = await createHarness({ calls: new Map([["CALL-01", sampleCall({ heldAt: since })]]) });
    activeCleanup = h.cleanup;

    const callerToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const callerHolds: unknown[] = [];
    const caller = h.connect({ token: callerToken });
    caller.on("hold_state", (p: unknown) => callerHolds.push(p));
    await until(() => callerHolds.length === 1, "hold_state on rejoin");
    expect(callerHolds[0]).toEqual({ onHold: true, since: since.toISOString() });

    const staffToken = (await h.tokens.issueStaffToken(10)).token;
    const reminders: unknown[] = [];
    const agentPresenceSocket = h.connect({ token: staffToken });
    agentPresenceSocket.on("hold_reminder", (p: unknown) => reminders.push(p));
    await until(() => agentPresenceSocket.connected, "agent presence connected");
    h.appEvents.publish({ type: "HOLD_REMINDER", callUuid: "CALL-01", agentId: 10, heldSec: 60 });
    await until(() => reminders.length === 1, "hold_reminder delivered");
    expect(reminders[0]).toEqual({ callUuid: "CALL-01", heldSec: 60 });
  });
});


describe("caller_location", () => {
  const location: CallerLocation = {
    latitude: -6.202346,
    longitude: 106.8186,
    accuracy: 12.3,
    capturedAt: T0,
    sharedAt: new Date(T0.getTime() + 2_000),
  };
  const payload = {
    latitude: -6.202346,
    longitude: 106.8186,
    accuracy: 12.3,
    capturedAt: T0.toISOString(),
    sharedAt: new Date(T0.getTime() + 2_000).toISOString(),
  };

  /** A joined socket plus everything it gets on `caller_location`, once its join work is done. */
  async function join(h: Awaited<ReturnType<typeof createHarness>>, token: string) {
    const received: unknown[] = [];
    const socket = h.connect({ token });
    socket.on("caller_location", (p: unknown) => received.push(p));
    const states: unknown[] = [];
    socket.on("call_state", (p: unknown) => states.push(p));
    await until(() => states.length === 1, "call_state on join");
    await h.signaling.idle();
    return { socket, received, states };
  }

  /** A round trip on the socket: anything the server emitted to it before the ack has arrived. */
  const flush = async (h: Awaited<ReturnType<typeof createHarness>>, socket: ClientSocket) => {
    await h.signaling.idle();
    await h.emitAck(socket, "get_rtp_capabilities");
  };

  const agentCallToken = async (h: Awaited<ReturnType<typeof createHarness>>) =>
    (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "AGENT", deviceId: "staff-10", staffId: 10 })).token;

  test("the agent gets a location shared in the queue when joining", async () => {
    const h = await createHarness({ locationByCall: new Map([["CALL-01", location]]) });
    activeCleanup = h.cleanup;

    const agent = await join(h, await agentCallToken(h));
    await flush(h, agent.socket);

    expect(agent.received).toEqual([payload]);
  });

  test("an update reaches the agent and never the caller", async () => {
    const h = await createHarness();
    activeCleanup = h.cleanup;
    const callerToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;
    const caller = await join(h, callerToken);
    const agent = await join(h, await agentCallToken(h));

    h.appEvents.publish({ type: "LOCATION_UPDATED", callUuid: "CALL-01", agentId: 10, status: "ONGOING", location });
    await until(() => agent.received.length === 1, "caller_location on update");
    await flush(h, caller.socket);

    expect(agent.received).toEqual([payload]);
    expect(caller.received).toEqual([]);
  });

  test("nothing is sent before the call is answered", async () => {
    const h = await createHarness({
      calls: new Map([["CALL-01", sampleCall({ status: "RINGING", answeredAt: null })]]),
      locationByCall: new Map([["CALL-01", location]]),
    });
    activeCleanup = h.cleanup;
    const agent = await join(h, await agentCallToken(h));
    const staffSocket = await h.connectReady((await h.tokens.issueStaffToken(10)).token);
    const staffReceived: unknown[] = [];
    staffSocket.on("caller_location", (p: unknown) => staffReceived.push(p));

    h.appEvents.publish({ type: "LOCATION_UPDATED", callUuid: "CALL-01", agentId: 10, status: "RINGING", location });
    await flush(h, agent.socket);

    expect(agent.received).toEqual([]);
    expect(staffReceived).toEqual([]);
  });

  test("a call cancelled while ringing keeps its agent id but still sends nothing", async () => {
    const h = await createHarness({
      calls: new Map([["CALL-01", sampleCall({ status: "CANCELLED", answeredAt: null, endedAt: T0, endedBy: "CALLER" })]]),
      locationByCall: new Map([["CALL-01", location]]),
    });
    activeCleanup = h.cleanup;

    const agent = await join(h, await agentCallToken(h));
    await flush(h, agent.socket);

    expect(agent.received).toEqual([]);
  });

  const ringing = () => sampleCall({ status: "RINGING", answeredAt: null });

  test("a socket joined while ringing gets the queued location when that agent answers", async () => {
    const calls = new Map([["CALL-01", ringing()]]);
    const h = await createHarness({ calls, locationByCall: new Map([["CALL-01", location]]) });
    activeCleanup = h.cleanup;
    const agent = await join(h, await agentCallToken(h));

    calls.set("CALL-01", sampleCall());
    h.appEvents.publish({ type: "CALL_CHANGED", cause: "ANSWERED", call: sampleCall() });
    await until(() => agent.received.length === 1, "caller_location on answer");

    expect(agent.received).toEqual([payload]);
  });

  test("a call answered between the handshake and the room join still sends the location", async () => {
    const h = await createHarness({ agentJoinSnapshot: ringing(), locationByCall: new Map([["CALL-01", location]]) });
    activeCleanup = h.cleanup;

    const agent = await join(h, await agentCallToken(h));
    await flush(h, agent.socket);

    expect(agent.received).toEqual([payload]);
  });

  test("an agent who rejected or missed the ring, still in the call rooms, gets no coordinates", async () => {
    const calls = new Map([["CALL-01", ringing()]]);
    const h = await createHarness({ calls, locationByCall: new Map([["CALL-01", location]]) });
    activeCleanup = h.cleanup;
    const previous = await join(h, await agentCallToken(h));

    // The call moves on to agent 11, who answers; agent 10's socket was connected until then.
    const answered = sampleCall({ agentId: 11 });
    calls.set("CALL-01", answered);
    const assignedToken = (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "AGENT", deviceId: "staff-11", staffId: 11 })).token;
    const assigned = await join(h, assignedToken);
    h.appEvents.publish({ type: "CALL_CHANGED", cause: "ANSWERED", call: answered });
    h.appEvents.publish({ type: "LOCATION_UPDATED", callUuid: "CALL-01", agentId: 11, status: "ONGOING", location });
    await until(() => assigned.received.length >= 2, "caller_location for the assigned agent");
    await until(() => !previous.socket.connected, "previous agent's socket closed");

    expect(previous.received).toEqual([]);
    expect(assigned.received.at(-1)).toEqual(payload);
  });

  test("no location, no event", async () => {
    const h = await createHarness();
    activeCleanup = h.cleanup;

    const agent = await join(h, await agentCallToken(h));
    await flush(h, agent.socket);

    expect(agent.received).toEqual([]);
  });
});

describe("an agent who is no longer assigned to the call", () => {
  type Harness = Awaited<ReturnType<typeof createHarness>>;
  const queued = () => sampleCall({ status: "QUEUED", agentId: null, answeredAt: null });
  const ringingFor = (agentId: number) => sampleCall({ status: "RINGING", agentId, answeredAt: null });

  const callTokenFor = async (h: Harness, staffId: number) =>
    (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "AGENT", deviceId: `staff-${staffId}`, staffId })).token;
  const callerCallToken = async (h: Harness) =>
    (await h.tokens.issueCallToken({ callUuid: "CALL-01", role: "CALLER", deviceId: "dev-caller-1", staffId: null })).token;

  /** A joined socket plus the name of every event it gets, once its join work is done. */
  async function join(h: Harness, token: string) {
    const events: string[] = [];
    const socket = h.connect({ token });
    socket.onAny((event: string) => events.push(event));
    await until(() => events.includes("call_state"), "call_state on join");
    await h.signaling.idle();
    return { socket, events };
  }

  function change(h: Harness, cause: "REJECTED" | "RING_TIMEOUT" | "RINGING" | "ANSWERED" | "HOLD_STARTED", call: StaffCallSummary) {
    h.calls.set(call.uuid, call);
    h.appEvents.publish({ type: "CALL_CHANGED", cause, call });
  }

  for (const cause of ["REJECTED", "RING_TIMEOUT"] as const) {
    test(`after ${cause} their call socket gets nothing more, while the staff socket, the new agent and the caller still do`, async () => {
      const h = await createHarness({ calls: new Map([["CALL-01", ringingFor(10)]]) });
      activeCleanup = h.cleanup;
      const staffSocket = await h.connectReady((await h.tokens.issueStaffToken(10)).token);
      const staffStates: { status: string }[] = [];
      staffSocket.on("call_state", (s: { status: string }) => staffStates.push(s));
      const caller = await join(h, await callerCallToken(h));
      const previous = await join(h, await callTokenFor(h, 10));
      change(h, "RINGING", ringingFor(10));
      await h.signaling.idle();
      await until(() => staffStates.length === 1, "ringing call_state");
      const before = previous.events.length;

      change(h, cause, queued());
      await until(() => staffStates.some((s) => s.status === "QUEUED"), "call_state that closes the popup");
      await until(() => !previous.socket.connected, "previous agent's call socket closed");

      change(h, "RINGING", ringingFor(11));
      const assigned = await join(h, await callTokenFor(h, 11));
      change(h, "ANSWERED", sampleCall({ agentId: 11 }));
      change(h, "HOLD_STARTED", sampleCall({ agentId: 11, heldAt: T0 }));
      h.appEvents.publish({ type: "CARD_BLOCKED", callUuid: "CALL-01", maskedNumber: "5264 **** **** 1234", blockRef: "BLK-001", blockedAt: T0 });
      h.appEvents.publish({ type: "TICKET_CREATED", callUuid: "CALL-01", ticketNumber: "TKT-1", subject: "Kartu" });
      await until(() => assigned.events.includes("ticket_created") && caller.events.includes("ticket_created"), "events for the current sides");

      expect(previous.events.slice(before)).toEqual([]);
      expect(assigned.events).toEqual(expect.arrayContaining(["call_state", "hold_state", "card_blocked"]));
      expect(caller.socket.connected).toBe(true);
      expect(assigned.socket.connected).toBe(true);
      expect(h.log.some((l) => l.startsWith("sigDisconnected:"))).toBe(false);
    });
  }

  for (const closedByClient of [false, true]) {
    const how = closedByClient ? "that they closed themselves while ringing" : "that the server removed";
    test(`a socket ${how} is no disconnect of the agent who answers next`, async () => {
      const h = await createHarness({ calls: new Map([["CALL-01", ringingFor(10)]]) });
      activeCleanup = h.cleanup;
      await join(h, await callerCallToken(h));
      const previous = await join(h, await callTokenFor(h, 10));
      if (closedByClient) {
        previous.socket.disconnect();
        await new Promise((r) => setTimeout(r, 20));
      }

      change(h, "REJECTED", queued());
      change(h, "RINGING", ringingFor(11));
      change(h, "ANSWERED", sampleCall({ agentId: 11 }));
      await h.signaling.idle();
      h.timers.advance(GRACE_MS * 2);
      await h.signaling.idle();

      expect(h.log.filter((l) => l.startsWith("sigDisconnected:") || l.startsWith("failCall:"))).toEqual([]);
    });
  }

  test("the new agent's dropped socket is noticed although the previous agent had one", async () => {
    const h = await createHarness({ calls: new Map([["CALL-01", ringingFor(10)]]), sfuConnected: false });
    activeCleanup = h.cleanup;
    await join(h, await callerCallToken(h));
    await join(h, await callTokenFor(h, 10));
    change(h, "REJECTED", queued());
    change(h, "RINGING", ringingFor(11));
    change(h, "ANSWERED", sampleCall({ agentId: 11 }));
    const assigned = await join(h, await callTokenFor(h, 11));

    assigned.socket.disconnect();
    await until(() => h.log.includes("sigDisconnected:CALL-01:AGENT"), "disconnect of the assigned agent", 500);
    h.timers.advance(GRACE_MS);
    await h.signaling.idle();
    expect(h.log.some((l) => l.startsWith("failCall:CALL-01:"))).toBe(true);
  });

  test("the same agent can connect again when the call rings them again", async () => {
    const h = await createHarness({ calls: new Map([["CALL-01", ringingFor(10)]]) });
    activeCleanup = h.cleanup;
    const first = await join(h, await callTokenFor(h, 10));
    change(h, "REJECTED", queued());
    await until(() => !first.socket.connected, "first socket closed");

    change(h, "RINGING", ringingFor(10));
    const again = await join(h, await callTokenFor(h, 10));
    change(h, "ANSWERED", sampleCall());
    change(h, "HOLD_STARTED", sampleCall({ heldAt: T0 }));
    await until(() => again.events.includes("hold_state"), "hold_state on the new socket");
    expect(again.socket.connected).toBe(true);
  });

  test("a handshake still in flight when the call is rejected gets nothing and is not tracked", async () => {
    const gate = deferred();
    const h = await createHarness({ calls: new Map([["CALL-01", ringingFor(10)]]), agentJoinGate: gate.promise });
    activeCleanup = h.cleanup;
    const caller = await join(h, await callerCallToken(h));
    const peers: string[] = [];
    caller.socket.on("peer_connection", (p: { role: string }) => peers.push(p.role));
    const events: string[] = [];
    let closedByServer = false;
    const late = h.connect({ token: await callTokenFor(h, 10) });
    late.onAny((event: string) => events.push(event));
    late.on("disconnect", () => (closedByServer = true));
    await until(() => h.log.includes("agentJoinChecked:10"), "handshake past the assignment check");

    change(h, "REJECTED", queued());
    await h.signaling.idle();
    gate.resolve();
    await until(() => closedByServer, "late socket closed", 500);

    change(h, "RINGING", ringingFor(11));
    change(h, "ANSWERED", sampleCall({ agentId: 11 }));
    await h.signaling.idle();
    h.timers.advance(GRACE_MS * 2);
    await h.signaling.idle();
    expect(events).toEqual([]);
    expect(peers).not.toContain("AGENT");
    expect(h.log.filter((l) => l.startsWith("sigDisconnected:"))).toEqual([]);
  });
});
