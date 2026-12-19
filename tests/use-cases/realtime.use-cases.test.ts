import { describe, expect, test } from "bun:test";
import { CallSession, CallUuid, toCallSessionSummary } from "../../src/entities/call/call-session.entity";
import type { MediaServerClient, MediaPeer } from "../../src/gateways/media-server/media-server.client";
import { AppError, notFound } from "../../src/shared/app-error";
import { makeIceServers } from "../../src/shared/ice-servers";
import { setupLogger } from "../../src/shared/logger";
import { makeTokenService } from "../../src/shared/tokens";
import type { CallUseCases } from "../../src/use-cases/call.use-cases";
import { makeRealtimeUseCases } from "../../src/use-cases/realtime.use-cases";
import { FakeCallSessionRepository } from "../fakes/call-session-repository.fake";
import { makeFakeTransaction } from "../fakes/transaction.fake";

setupLogger("silent");

const T0 = new Date("2026-12-07T08:00:00Z");
const SECRET = "test-secret-test-secret-test-secret-123";
const AGENT = 7;
const DEVICE = "dev-1";

const code = async (p: Promise<unknown>) => (await p.then(() => null, (e: unknown) => e)) as AppError | null;

function make(over: { clock?: () => Date; mediaThrows?: Error; roomCreated?: boolean; onRoomCreated?: (uuid: string) => Promise<unknown> } = {}) {
  const calls = new FakeCallSessionRepository();
  const clock = over.clock ?? (() => T0);
  const mediaCalls: string[] = [];
  const peers: MediaPeer[] = [];
  const media = {
    openRoom: async (uuid: string) => (mediaCalls.push(`open:${uuid}`), { rtpCapabilities: { codecs: [] }, created: over.roomCreated ?? true }),
    startRecording: async () => ({ startedAt: T0, created: true }),
    stopRecording: async () => undefined,
    closeRoom: async (uuid: string) => {
      mediaCalls.push(`close:${uuid}`);
      if (over.mediaThrows) throw over.mediaThrows;
    },
    holdRoom: async (uuid: string) => {
      mediaCalls.push(`hold:${uuid}`);
      if (over.mediaThrows) throw over.mediaThrows;
    },
    resumeRoom: async (uuid: string) => {
      mediaCalls.push(`resume:${uuid}`);
      if (over.mediaThrows) throw over.mediaThrows;
    },
    createTransport: async (peer: MediaPeer, direction: string) => (peers.push(peer), mediaCalls.push(`transport:${peer.role}:${direction}`), { id: "t1", iceParameters: {}, iceCandidates: [], dtlsParameters: {} }),
    connectTransport: async () => void mediaCalls.push("connect"),
    restartIce: async () => ({ iceParameters: { x: 1 } }),
    produce: async () => ({ producerId: "p1" }),
    consume: async () => null,
    resumeConsumer: async () => void mediaCalls.push("resume"),
    isPeerConnected: async (peer: MediaPeer) => {
      if (over.mediaThrows) throw over.mediaThrows;
      return peer.role === "CALLER";
    },
    ping: async () => {},
  } satisfies MediaServerClient;
  const callUseCases: Pick<CallUseCases, "getCall" | "getCallerCall" | "getIncomingCall"> = {
    async getCall({ uuid }) {
      const call = await calls.findSummaryByUuid(uuid);
      if (!call) throw notFound("Call not found");
      return call;
    },
    async getCallerCall({ caller, uuid }) {
      const call = await calls.findSummaryByUuid(uuid);
      if (!call || call.deviceId !== caller.deviceId) throw notFound("Call not found");
      return call;
    },
    async getIncomingCall({ uuid }) {
      const call = (await calls.findSummaryByUuid(uuid))!;
      return { call, context: {}, priority: false, customer: null };
    },
  };
  const tokens = makeTokenService({ secret: SECRET, staffTtlSec: 3600, guestTtlSec: 900, callTtlSec: 3600, clock });
  const useCases = makeRealtimeUseCases({
    callUseCases,
    callSessionRepository: calls,
    transaction: makeFakeTransaction({ calls }),
    tokens,
    iceServers: makeIceServers({ secret: "turn-secret-turn-secret-turn-secret-0", urls: ["turn:t:3478"], ttlSec: 3600, clock }),
    mediaServer: media,
    clock,
    reconnectGraceMs: 45_000,
    ringTimeoutMs: 30_000,
    finishedLingerMs: 60_000,
    onRoomCreated: over.onRoomCreated,
  });

  let seq = 0;
  async function seedCall(status: "QUEUED" | "RINGING" | "ONGOING" | "ENDED" = "ONGOING", uuid = `CALL-${++seq}`, agentId = AGENT + seq) {
    const call = CallSession.startGuest({ uuid, deviceId: `${DEVICE}-${seq}`, guestName: "Budi", callReason: "GENERAL", now: T0 });
    if (status !== "QUEUED") call.ring(agentId, T0);
    if (status === "ONGOING" || status === "ENDED") call.answer(agentId, T0);
    if (status === "ENDED") call.endByAgent(agentId, new Date(T0.getTime() + 1000));
    await calls.save({} as never, call);
    return { uuid, deviceId: `${DEVICE}-${seq}`, agentId };
  }
  const callerClaims = (c: { uuid: string; deviceId: string }) => ({ callUuid: c.uuid, role: "CALLER" as const, deviceId: c.deviceId, staffId: null });
  const agentClaims = (c: { uuid: string; agentId: number }, staffId = c.agentId) => ({ callUuid: c.uuid, role: "AGENT" as const, deviceId: `staff-${staffId}`, staffId });
  return { ...useCases, calls, tokens, mediaCalls, peers, seedCall, callerClaims, agentClaims };
}

describe("sessions", () => {
  test("a caller session carries a call token bound to call, side and device, plus ICE and the reconnect rules", async () => {
    const t = make();
    const c = await t.seedCall("QUEUED");
    const call = (await t.calls.findSummaryByUuid(c.uuid))!;
    const session = await t.issueSession({ actor: { type: "CALLER", caller: { type: "CALL_TOKEN", callUuid: c.uuid, deviceId: c.deviceId } }, call });

    const claims = await t.tokens.verifyCallToken(session.callToken);
    expect(claims).toMatchObject({ callUuid: c.uuid, role: "CALLER", deviceId: c.deviceId, staffId: null });
    expect(session.expiresAt).toEqual(claims!.expiresAt);
    expect(session.signalingPath).toBe("/ws/signaling");
    expect(session.iceServers[0]!.username).toMatch(new RegExp(`^\\d+:call-${c.uuid}-caller$`));
    expect(session.iceExpiresAt.getTime()).toBe(T0.getTime() + 3600_000);
    expect(session.reconnect).toEqual({ graceSec: 45, retryDelaysMs: [2000, 5000, 10000] });
  });

  test("an agent session is bound to staff-<id> and the agent's TURN user", async () => {
    const t = make();
    const c = await t.seedCall("ONGOING");
    const call = (await t.calls.findSummaryByUuid(c.uuid))!;
    const session = await t.issueSession({ actor: { type: "AGENT", agentId: c.agentId }, call });
    expect(await t.tokens.verifyCallToken(session.callToken)).toMatchObject({ role: "AGENT", staffId: c.agentId, deviceId: `staff-${c.agentId}` });
    expect(session.iceServers[0]!.username).toEndWith(`:staff-${c.agentId}`);
  });

  test("createCallSession: the caller of a waiting or ongoing call and the assigned agent get one", async () => {
    const t = make();
    const queued = await t.seedCall("QUEUED");
    const ongoing = await t.seedCall("ONGOING");
    const caller = (c: typeof queued) => ({ type: "CALLER" as const, caller: { type: "CALL_TOKEN" as const, callUuid: c.uuid, deviceId: c.deviceId } });
    expect((await t.createCallSession({ actor: caller(queued), uuid: queued.uuid })).call.status).toBe("QUEUED");
    expect((await t.createCallSession({ actor: caller(ongoing), uuid: ongoing.uuid })).session.callToken).toBeString();
    expect((await t.createCallSession({ actor: { type: "AGENT", agentId: ongoing.agentId }, uuid: ongoing.uuid })).call.status).toBe("ONGOING");
  });

  test("createCallSession: a stranger gets a 404, an agent who is not assigned a 404, a finished call a 409", async () => {
    const t = make();
    const ongoing = await t.seedCall("ONGOING");
    const ended = await t.seedCall("ENDED");
    const stranger = { type: "CALLER" as const, caller: { type: "CALL_TOKEN" as const, callUuid: ongoing.uuid, deviceId: "someone-else" } };
    expect((await code(t.createCallSession({ actor: stranger, uuid: ongoing.uuid })))?.code).toBe("NOT_FOUND");
    expect((await code(t.createCallSession({ actor: { type: "AGENT", agentId: 999 }, uuid: ongoing.uuid })))?.code).toBe("NOT_FOUND");
    expect((await code(t.createCallSession({ actor: { type: "AGENT", agentId: ended.agentId }, uuid: ended.uuid })))?.code).toBe("CONFLICT");
    const owner = { type: "CALLER" as const, caller: { type: "CALL_TOKEN" as const, callUuid: ended.uuid, deviceId: ended.deviceId } };
    expect((await code(t.createCallSession({ actor: owner, uuid: ended.uuid })))?.code).toBe("CONFLICT");
  });

  test("TURN credentials outside a call: agent by staff id, caller by a hash of the device id", async () => {
    const t = make();
    const agent = await t.getTurnCredentials({ actor: { type: "AGENT", agentId: 5 } });
    expect(agent.iceServers[0]!.username).toEndWith(":staff-5");
    const caller = await t.getTurnCredentials({ actor: { type: "CALLER", caller: { type: "CALL_TOKEN", callUuid: "X", deviceId: "my-device-id" } } });
    expect(caller.iceServers[0]!.username).toMatch(/^\d+:device-[0-9a-f]{16}$/);
    expect(caller.iceServers[0]!.username).not.toContain("my-device-id");
  });
});

describe("joinCall", () => {
  test("the caller's device and the assigned agent may join, others get 404", async () => {
    const t = make();
    const c = await t.seedCall("ONGOING");
    expect((await t.joinCall({ claims: t.callerClaims(c) })).uuid).toBe(c.uuid);
    expect((await t.joinCall({ claims: t.agentClaims(c) })).uuid).toBe(c.uuid);
    expect((await code(t.joinCall({ claims: { ...t.callerClaims(c), deviceId: "other" } })))?.code).toBe("NOT_FOUND");
    expect((await code(t.joinCall({ claims: t.agentClaims(c, 999) })))?.code).toBe("NOT_FOUND");
    expect((await code(t.joinCall({ claims: { ...t.callerClaims(c), callUuid: "NOPE" } })))?.code).toBe("NOT_FOUND");
  });

  test("an agent claim on a call that has no agent (queued, or returned to the queue) is 404", async () => {
    const t = make();
    const c = await t.seedCall("QUEUED");
    expect((await code(t.joinCall({ claims: t.agentClaims(c, 7) })))?.code).toBe("NOT_FOUND");
  });

  test("a finished call can be joined during the linger time, not after", async () => {
    let now = new Date(T0.getTime() + 2000);
    const t = make({ clock: () => now });
    const c = await t.seedCall("ENDED"); // ended at T0 + 1 s
    expect((await t.joinCall({ claims: t.callerClaims(c) })).status).toBe("ENDED");
    now = new Date(T0.getTime() + 1000 + 60_000);
    expect((await t.joinCall({ claims: t.callerClaims(c) })).status).toBe("ENDED");
    now = new Date(T0.getTime() + 1000 + 60_001);
    expect((await code(t.joinCall({ claims: t.callerClaims(c) })))?.code).toBe("CONFLICT");
  });
});

describe("media operations", () => {
  test("go through to the SFU as the claim's side while the call is ONGOING", async () => {
    const t = make();
    const c = await t.seedCall("ONGOING");
    await t.getRtpCapabilities({ claims: t.agentClaims(c) });
    await t.createTransport({ claims: t.callerClaims(c), direction: "send" });
    await t.createTransport({ claims: t.agentClaims(c), direction: "recv" });
    expect(t.mediaCalls).toEqual([`open:${c.uuid}`, "transport:CALLER:send", "transport:AGENT:recv"]);
    expect(t.peers).toEqual([{ callUuid: c.uuid, role: "CALLER" }, { callUuid: c.uuid, role: "AGENT" }]);
  });

  test("a call that is not ONGOING is a 409 and never reaches the SFU", async () => {
    const t = make();
    for (const status of ["QUEUED", "RINGING", "ENDED"] as const) {
      const c = await t.seedCall(status);
      const claims = status === "QUEUED" ? t.callerClaims(c) : t.agentClaims(c);
      expect((await code(t.getRtpCapabilities({ claims })))?.code).toBe("CONFLICT");
      expect((await code(t.assertMediaAllowed({ claims })))?.code).toBe("CONFLICT");
    }
    expect(t.mediaCalls).toEqual([]);
  });

  test("an agent that is no longer assigned is refused (404)", async () => {
    const t = make();
    const c = await t.seedCall("ONGOING");
    expect((await code(t.createTransport({ claims: t.agentClaims(c, c.agentId + 1), direction: "send" })))?.code).toBe("NOT_FOUND");
    expect(t.mediaCalls).toEqual([]);
  });

  test("a stranger's device is refused (404)", async () => {
    const t = make();
    const c = await t.seedCall("ONGOING");
    expect((await code(t.produce({ claims: { ...t.callerClaims(c), deviceId: "x" }, transportId: "t", rtpParameters: {} })))?.code).toBe("NOT_FOUND");
  });
});

describe("housekeeping", () => {
  test("isMediaConnected asks the SFU, and counts an unreachable SFU as not connected", async () => {
    expect(await make().isMediaConnected({ uuid: "C", role: "CALLER" })).toBe(true);
    expect(await make().isMediaConnected({ uuid: "C", role: "AGENT" })).toBe(false);
    expect(await make({ mediaThrows: new Error("down") }).isMediaConnected({ uuid: "C", role: "CALLER" })).toBe(false);
  });

  test("closeMediaRoom never throws: an unreachable SFU is only logged", async () => {
    const t = make({ mediaThrows: new Error("down") });
    await t.closeMediaRoom({ uuid: "C" });
    expect(t.mediaCalls).toEqual(["close:C"]);
  });

  test("getAgentRingingCall: the ringing call with its ring deadline; null for an ongoing one or an idle agent", async () => {
    const t = make();
    const ringing = await t.seedCall("RINGING");
    const incoming = (await t.getAgentRingingCall({ agentId: ringing.agentId }))!;
    expect(incoming.call.uuid).toBe(ringing.uuid);
    expect(incoming.ringExpiresAt).toEqual(new Date(T0.getTime() + 30_000));
    const ongoing = await t.seedCall("ONGOING");
    expect(await t.getAgentRingingCall({ agentId: ongoing.agentId })).toBeNull();
    expect(await t.getAgentRingingCall({ agentId: 12345 })).toBeNull();
    // keep the entity helper honest
    expect(toCallSessionSummary(CallSession.startGuest({ uuid: "Z", deviceId: "d", guestName: "x", callReason: "GENERAL", now: T0 })).status).toBe("QUEUED");
  });
});

describe("recording re-arm and state", () => {
  test("a room the SFU had to create is handed to onRoomCreated; an existing one is not", async () => {
    const rearmed: string[] = [];
    const t = make({ roomCreated: true, onRoomCreated: async (uuid) => void rearmed.push(uuid) });
    const c = await t.seedCall("ONGOING");
    expect(await t.getRtpCapabilities({ claims: t.callerClaims(c) })).toEqual({ rtpCapabilities: { codecs: [] } });
    expect(rearmed).toEqual([c.uuid]);

    const existing = make({ roomCreated: false, onRoomCreated: async (uuid) => void rearmed.push(uuid) });
    const other = await existing.seedCall("ONGOING");
    await existing.getRtpCapabilities({ claims: existing.agentClaims(other) });
    expect(rearmed).toEqual([c.uuid]);
  });

  test("a failing or slow re-arm never fails or holds up getRtpCapabilities", async () => {
    const t = make({ roomCreated: true, onRoomCreated: () => Promise.reject(new Error("sfu down")) });
    const c = await t.seedCall("ONGOING");
    expect(await t.getRtpCapabilities({ claims: t.callerClaims(c) })).toEqual({ rtpCapabilities: { codecs: [] } });

    const slow = make({ roomCreated: true, onRoomCreated: () => new Promise(() => {}) });
    const d = await slow.seedCall("ONGOING");
    expect(await slow.getRtpCapabilities({ claims: slow.callerClaims(d) })).toEqual({ rtpCapabilities: { codecs: [] } });
  });

  test("getRecordingState reads the call's recording flag", async () => {
    const t = make();
    const c = await t.seedCall("ONGOING");
    expect(await t.getRecordingState({ uuid: c.uuid })).toEqual({ active: false, startedAt: null });
    const call = (await t.calls.findByUuid({} as never, CallUuid.of(c.uuid)))!;
    call.recordRecordingStarted(T0);
    await t.calls.save({} as never, call);
    expect(await t.getRecordingState({ uuid: c.uuid })).toEqual({ active: true, startedAt: T0 });
  });

  test("a held call's recreated room is re-held before getRtpCapabilities returns", async () => {
    const t = make({ roomCreated: true });
    const c = await t.seedCall("ONGOING");
    const entity = (await t.calls.findByUuid({} as never, CallUuid.of(c.uuid)))!;
    entity.hold(c.agentId, T0);
    await t.calls.save({} as never, entity);

    expect(await t.getRtpCapabilities({ claims: t.callerClaims(c) })).toEqual({ rtpCapabilities: { codecs: [] } });
    expect(t.mediaCalls).toEqual([`open:${c.uuid}`, `hold:${c.uuid}`]);
  });
});

