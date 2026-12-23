import type { Server as HttpServer } from "node:http";
import { Server as SocketIOServer, type DefaultEventsMap, type Socket } from "socket.io";
import { z } from "zod";
import { toCallerCallResponse, toCallResponse, toIncomingCallResponse } from "../controllers/call.dto";
import { CANDIDATE_TYPES, CONSENT_DECISIONS, isFinal, type CallerLocation, type CallSide } from "../entities/call/call-session.entity";
import type { CallEventType } from "../entities/call/call-session.events";
import { DomainError } from "../entities/domain-error";
import type { StaffSummary } from "../entities/staff/staff.entity";
import { clientIpKey, makeRateLimiter } from "../policies/rate-limit";
import type { AgentPresence } from "../shared/agent-presence";
import { AppError, forbidden } from "../shared/app-error";
import { logger } from "../shared/logger";
import type { CallClaims, TokenService } from "../shared/tokens";
import type { AppEvent, AppEventBus } from "../use-cases/app-events";
import type { AuthUseCases } from "../use-cases/auth.use-cases";
import type { CallUseCases, StaffCallSummary } from "../use-cases/call.use-cases";
import type { ConsentUseCases } from "../use-cases/consent.use-cases";
import { DEFAULT_SIGNALING_PATH, type AgentIncomingCall, type RealtimeUseCases } from "../use-cases/realtime.use-cases";
import type { StaffUseCases } from "../use-cases/staff.use-cases";
import { makeCallConnections, type Timers } from "./call-connections";
import { makeKeyedSerial } from "./keyed-serial";

// =============================================================================
// Public types
// =============================================================================

export type SignalingError = { code: string; message: string };
export type SignalingAck<T = unknown> = { ok: true; data: T } | { ok: false; error: SignalingError };

export type RateLimitConfig = { limit: number; windowMs: number };

export type SignalingDeps = {
  /** Allowed browser origins (from `config.corsOrigins`). */
  corsOrigins: readonly string[];
  /** Socket.IO mount path (default `"/ws/signaling"`). */
  path?: string;
  /** Number of trusted reverse-proxy hops for `X-Forwarded-For` (default `0`). */
  trustProxyHops?: number;
  /** Handshake rate limit per IP (default: 300 / 15 min). */
  handshakeRateLimit?: RateLimitConfig;
  /** Per-socket event rate limit (default: 120 / min). */
  eventRateLimit?: RateLimitConfig;
  /** Reconnect grace period for ONGOING calls (ms, PRD §10: 45_000). */
  reconnectGraceMs: number;
  /** Grace period before a disconnected agent is marked OFFLINE (ms). */
  agentOfflineGraceMs: number;
  /** How long finished-call sockets stay open for wrap-up tickets (default `60_000`). */
  finishedLingerMs?: number;
  clock?: () => Date;
  timers?: Timers;

  tokens: Pick<TokenService, "verifyCallToken">;
  authUseCases: Pick<AuthUseCases, "authenticateStaff">;
  callUseCases: Pick<
    CallUseCases,
    | "getCall"
    | "getCallerLocation"
    | "listQueuePositions"
    | "listOngoingWithMedia"
    | "failCall"
    | "recordMediaConnected"
    | "recordMediaDisconnected"
    | "recordSignalingDisconnected"
    | "recordSignalingReconnected"
  >;
  realtimeUseCases: Pick<
    RealtimeUseCases,
    | "joinCall"
    | "getIncomingCall"
    | "getAgentRingingCall"
    | "getRecordingState"
    | "getRtpCapabilities"
    | "createTransport"
    | "connectTransport"
    | "restartIce"
    | "produce"
    | "consume"
    | "resumeConsumer"
    | "assertMediaAllowed"
    | "isMediaConnected"
    | "closeMediaRoom"
  >;
  consentUseCases: Pick<ConsentUseCases, "getConsentState" | "recordConsent">;
  staffUseCases: Pick<StaffUseCases, "markAgentDisconnected">;
  agentPresence: Pick<AgentPresence, "connected" | "disconnected" | "isConnected">;
  appEvents: Pick<AppEventBus, "subscribe">;
};

export type SignalingHandle = Readonly<{
  /** Underlying Socket.IO server instance. */
  io: SocketIOServer;
  /** After startup: arm reconnect grace timers for ONGOING calls whose audio connected before the restart. */
  recoverOngoingCalls(): Promise<void>;
  /** Wait for queued connection writes and bus side effects (tests and shutdown). */
  idle(): Promise<void>;
  /** Graceful shutdown: notifies clients, cancels timers, unsubscribes from bus, closes Socket.IO. */
  close(): Promise<void>;
}>;

// =============================================================================
// Internal types & constants
// =============================================================================

type CallSocketData = {
  kind: "call";
  claims: CallClaims;
  initialCall: StaffCallSummary;
  clientIp: string | null;
  /** Agent side only. */
  handshake: AgentHandshake | null;
  /** Set when the server closes this socket because its agent left the call: not a dropped connection. */
  released?: true;
};

/** An agent's call handshake that is not in the call rooms yet, so `releaseFormerAgents` cannot find its socket. */
type AgentHandshake = { uuid: string; staffId: number; assigned: boolean };

type AgentSocketData = {
  kind: "agent";
  staff: StaffSummary;
  expiresAt: Date;
  clientIp: string | null;
};

type SocketData = CallSocketData | AgentSocketData;
type SignalingSocket = Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>;

const DEFAULT_HANDSHAKE_RATE_LIMIT: RateLimitConfig = { limit: 300, windowMs: 15 * 60_000 };
const DEFAULT_EVENT_RATE_LIMIT: RateLimitConfig = { limit: 120, windowMs: 60_000 };
const DEFAULT_FINISHED_LINGER_MS = 60_000;
const MAX_CLIENT_IP_LENGTH = 45;
const MAX_AUTH_HEADER_LENGTH = 4200;

/** Extracts a bearer token from Socket.IO `auth.token` or the `Authorization: Bearer` header (never URL query). */
function extractHandshakeToken(socket: SignalingSocket): string | null {
  const auth = socket.handshake.auth;
  if (auth && typeof auth === "object" && "token" in auth && typeof auth.token === "string" && auth.token.length > 0) {
    return auth.token.length <= MAX_AUTH_HEADER_LENGTH ? auth.token : null;
  }
  const raw = socket.handshake.headers.authorization;
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (!header || header.length > MAX_AUTH_HEADER_LENGTH) return null;
  return /^Bearer +(\S+)$/i.exec(header)?.[1] ?? null;
}

/** Causes that can change queue membership or ordering. */
const QUEUE_CAUSES = new Set<CallEventType>(["CREATED", "RINGING", "REJECTED", "RING_TIMEOUT", "CANCELLED", "MISSED"]);

const callRoom = (uuid: string) => `call:${uuid}`;
const callSideRoom = (uuid: string, role: CallSide) => `call:${uuid}:${role}`;
const agentRoom = (staffId: number) => `agent:${staffId}`;
/** One agent's call sockets. The AGENT side room also holds agents who rejected or missed the ring. */
const callAgentRoom = (uuid: string, staffId: number) => `call:${uuid}:AGENT:${staffId}`;
const otherSide = (role: CallSide): CallSide => (role === "CALLER" ? "AGENT" : "CALLER");

/** `recording_state` payload: drives the REC badge on both sides (R3). */
const recordingStatePayload = (state: { active: boolean; startedAt: Date | null }) =>
  state.active && state.startedAt !== null ? { active: true, startedAt: state.startedAt.toISOString() } : { active: false };

/** `hold_state` payload: drives the caller's hold music + mic pause and the agent's hold timer. */
const holdStatePayload = (heldAt: Date | null) =>
  heldAt !== null ? { onHold: true, since: heldAt.toISOString() } : { onHold: false };

/** `caller_location` payload, for the agent side only. */
const callerLocationPayload = ({ latitude, longitude, accuracy, capturedAt, sharedAt }: CallerLocation) => ({
  latitude,
  longitude,
  accuracy,
  capturedAt: capturedAt.toISOString(),
  sharedAt: sharedAt.toISOString(),
});

const defaultTimers: Timers = {
  setTimeout(fn, ms) {
    const t = setTimeout(fn, ms);
    if (typeof t === "object" && t !== null && "unref" in t && typeof t.unref === "function") t.unref();
    return t;
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

// =============================================================================
// Event payload schemas (zod)
// =============================================================================

const EmptyPayload = z.object({}).optional().default({});
const IdString = z.string().trim().min(1).max(128);
const JsonObject = z.record(z.string(), z.unknown());

const CreateTransportPayload = z.object({ direction: z.enum(["send", "recv"]) });
const ConnectTransportPayload = z.object({ transportId: IdString, dtlsParameters: JsonObject });
const RestartIcePayload = z.object({ transportId: IdString });
const ProducePayload = z.object({ transportId: IdString, rtpParameters: JsonObject });
const ConsumePayload = z.object({ transportId: IdString, rtpCapabilities: JsonObject });
const ResumeConsumerPayload = z.object({ consumerId: IdString });
const MediaConnectedPayload = z.object({ candidateType: z.enum(CANDIDATE_TYPES) });
const ConsentPayload = z.object({
  callUuid: z.string().trim().min(1).max(26),
  decision: z.enum(CONSENT_DECISIONS),
  textVersion: z.string().trim().min(1).max(20),
  nonce: z.string().min(1).max(64),
  deviceInfo: z.string().trim().max(200).nullable().optional(),
});

// =============================================================================
// Helpers
// =============================================================================

type HandshakeError = Error & { data?: { code: string; retryAfterSec?: number } };

function makeSocketError(code: string, message: string, extra?: { retryAfterSec?: number }): HandshakeError {
  const err: HandshakeError = new Error(message);
  err.data = { code, ...extra };
  return err;
}

/** Extracts the client IP from a Socket.IO handshake, respecting `trustProxyHops` so spoofed headers are ignored. */
function extractClientIp(socket: SignalingSocket, trustProxyHops: number): string | null {
  const remote = socket.handshake.address || "";
  let raw = remote;
  if (trustProxyHops > 0) {
    const header = socket.handshake.headers["x-forwarded-for"];
    const joined = Array.isArray(header) ? header.join(",") : (header ?? "");
    const forwarded = joined
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (forwarded.length > 0) {
      const chain = remote ? [...forwarded, remote] : forwarded;
      raw = chain[Math.max(0, chain.length - 1 - trustProxyHops)] ?? remote;
    }
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const unwrapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(trimmed)?.[1] ?? trimmed;
  return unwrapped.slice(0, MAX_CLIENT_IP_LENGTH);
}

function toSignalingError(err: unknown, context: string): SignalingError {
  if (err instanceof AppError) return { code: err.code, message: err.message };
  if (err instanceof DomainError) return { code: err.code, message: err.message };
  logger.error(`Signaling error (${context})`, err);
  return { code: "INTERNAL_ERROR", message: "An internal error occurred" };
}

function formatIncomingCall(incoming: AgentIncomingCall) {
  const dto = toIncomingCallResponse(incoming);
  return { ...dto, ringExpiresAt: dto.ringExpiresAt.toISOString() };
}

/** Fixed-window limiter local to one socket (freed automatically when the socket disconnects). */
function makeSocketEventLimiter({ limit, windowMs }: RateLimitConfig, clock: () => Date): () => boolean {
  let count = 0;
  let resetAt = 0;
  return () => {
    const now = clock().getTime();
    if (now >= resetAt) {
      count = 1;
      resetAt = now + windowMs;
      return true;
    }
    if (count >= limit) return false;
    count++;
    return true;
  };
}

// =============================================================================
// Server factory
// =============================================================================

export function attachSignaling(httpServer: HttpServer, deps: SignalingDeps): SignalingHandle {
  const {
    corsOrigins,
    path = DEFAULT_SIGNALING_PATH,
    trustProxyHops = 0,
    handshakeRateLimit = DEFAULT_HANDSHAKE_RATE_LIMIT,
    eventRateLimit = DEFAULT_EVENT_RATE_LIMIT,
    reconnectGraceMs,
    agentOfflineGraceMs,
    finishedLingerMs = DEFAULT_FINISHED_LINGER_MS,
    clock = () => new Date(),
    timers = defaultTimers,
    tokens,
    authUseCases,
    callUseCases,
    realtimeUseCases,
    consentUseCases,
    staffUseCases,
    agentPresence,
    appEvents,
  } = deps;

  let closed = false;
  const busSerial = makeKeyedSerial();
  const lingerTimers = new Map<string, unknown>();
  const offlineTimers = new Map<number, unknown>();
  const agentHandshakes = new Set<AgentHandshake>();
  /** Tracks which agent a call was ringing for, so cancelling/rejecting still closes their ring modal. */
  const ringingAgentByCall = new Map<string, number>();
  /** Last broadcast queue position per queued call, so we only emit when a caller's position changes. */
  const lastQueuePos = new Map<string, number>();
  let queueRefreshScheduled = false;

  const handshakeLimiter = makeRateLimiter({
    limit: handshakeRateLimit.limit,
    windowMs: handshakeRateLimit.windowMs,
    clock,
  });

  const io = new SocketIOServer<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>(httpServer, {
    path,
    cors: {
      origin: [...corsOrigins],
      credentials: true,
    },
  });

  const callConnections = makeCallConnections({
    effects: {
      recordSignalingDisconnected: (input) => callUseCases.recordSignalingDisconnected(input),
      recordSignalingReconnected: (input) => callUseCases.recordSignalingReconnected(input),
      recordMediaConnected: (input) => callUseCases.recordMediaConnected(input),
      recordMediaDisconnected: (input) => callUseCases.recordMediaDisconnected(input),
      failCall: (input) => callUseCases.failCall(input),
      isMediaConnected: (input) => realtimeUseCases.isMediaConnected(input),
    },
    timers,
    graceMs: reconnectGraceMs,
    onPeerChange: ({ uuid, role, signaling, media }) => {
      if (closed) return;
      io.to(callRoom(uuid)).emit("peer_connection", { role, signaling, media });
    },
  });

  // ---------------------------------------------------------------- timers & queue refresh

  function scheduleLingerDisconnect(uuid: string, delayMs = finishedLingerMs): void {
    if (closed || lingerTimers.has(uuid)) return;
    const handle = timers.setTimeout(() => {
      lingerTimers.delete(uuid);
      if (closed) return;
      io.in(callRoom(uuid)).disconnectSockets(true);
    }, Math.max(0, delayMs));
    lingerTimers.set(uuid, handle);
  }

  function clearOfflineTimer(staffId: number): void {
    const existing = offlineTimers.get(staffId);
    if (existing !== undefined) {
      timers.clearTimeout(existing);
      offlineTimers.delete(staffId);
    }
  }

  function scheduleAgentOffline(staffId: number): void {
    clearOfflineTimer(staffId);
    const handle = timers.setTimeout(() => {
      offlineTimers.delete(staffId);
      if (closed || agentPresence.isConnected(staffId)) return;
      busSerial.runDetached(`agent:${staffId}`, "mark agent disconnected", () => staffUseCases.markAgentDisconnected({ staffId }));
    }, agentOfflineGraceMs);
    offlineTimers.set(staffId, handle);
  }

  function scheduleQueuePositionRefresh(): void {
    if (closed || queueRefreshScheduled) return;
    queueRefreshScheduled = true;
    busSerial.runDetached("queue-positions", "refresh queue positions", async () => {
      queueRefreshScheduled = false;
      if (closed) return;
      const entries = await callUseCases.listQueuePositions();
      if (closed) return;
      const activeUuids = new Set<string>();
      for (const { uuid, position } of entries) {
        activeUuids.add(uuid);
        if (lastQueuePos.get(uuid) !== position) {
          lastQueuePos.set(uuid, position);
          io.to(callSideRoom(uuid, "CALLER")).emit("queue_position", { position });
        }
      }
      for (const uuid of lastQueuePos.keys()) {
        if (!activeUuids.has(uuid)) lastQueuePos.delete(uuid);
      }
    });
  }

  // ---------------------------------------------------------------- agent assignment

  /**
   * Assignment is checked at the handshake; this keeps it true afterwards. Closes the call sockets of every agent
   * who is not the call's agent any more (rejected, ring timeout, back in the queue, reassigned). Must run before
   * anything about the change is emitted, and before the tracker hears the new status.
   */
  function releaseFormerAgents(uuid: string, agentId: number | null): void {
    for (const handshake of agentHandshakes) {
      if (handshake.uuid === uuid) handshake.assigned = handshake.staffId === agentId;
    }
    let removed = 0;
    for (const socketId of [...(io.sockets.adapter.rooms.get(callSideRoom(uuid, "AGENT")) ?? [])]) {
      const socket = io.sockets.sockets.get(socketId);
      if (socket?.data.kind !== "call" || socket.data.claims.staffId === agentId) continue;
      socket.data.released = true;
      socket.disconnect(true);
      removed++;
    }
    // No agent at all: also forget a former agent's socket that had already dropped by itself.
    if (removed > 0 || agentId === null) callConnections.release(uuid, "AGENT", removed);
  }

  // ---------------------------------------------------------------- handshake middleware

  io.use(async (socket, next) => {
    try {
      const clientIp = extractClientIp(socket, trustProxyHops);
      const rate = handshakeLimiter.hit(clientIpKey(clientIp ?? undefined));
      if (!rate.allowed) {
        return next(makeSocketError("RATE_LIMITED", "Too many connection attempts, try again later", { retryAfterSec: rate.retryAfterSec }));
      }

      // Tokens are read from handshake auth or Authorization Bearer header (never from URL query strings).
      const token = extractHandshakeToken(socket);
      if (token === null) {
        return next(makeSocketError("UNAUTHORIZED", "Authentication required"));
      }

      // 1. Call-scoped token (caller or assigned agent joining one call room).
      const callClaims = await tokens.verifyCallToken(token);
      if (callClaims !== null) {
        let handshake: AgentHandshake | null = null;
        if (callClaims.role === "AGENT" && callClaims.staffId !== null) {
          // Registered before the assignment check, so a change committed after that read is not missed.
          const pending: AgentHandshake = { uuid: callClaims.callUuid, staffId: callClaims.staffId, assigned: true };
          agentHandshakes.add(pending);
          socket.conn.once("close", () => agentHandshakes.delete(pending));
          handshake = pending;
        }
        const call = await realtimeUseCases.joinCall({ claims: callClaims }).catch((err: unknown) => {
          if (handshake) agentHandshakes.delete(handshake);
          throw err;
        });
        socket.data = { kind: "call", claims: callClaims, initialCall: call, clientIp, handshake };
        return next();
      }

      // 2. Staff token (active AGENT connecting for presence and incoming call screen-pops).
      const staffAuth = await authUseCases.authenticateStaff({ token });
      if (staffAuth !== null) {
        if (staffAuth.staff.role !== "AGENT" || staffAuth.staff.agent === null) {
          return next(makeSocketError("FORBIDDEN", "Only agents may connect to agent signaling"));
        }
        socket.data = { kind: "agent", staff: staffAuth.staff, expiresAt: staffAuth.expiresAt, clientIp };
        return next();
      }

      return next(makeSocketError("UNAUTHORIZED", "Authentication required"));
    } catch (err) {
      if (err instanceof AppError) return next(makeSocketError(err.code, err.message));
      if (err instanceof DomainError) return next(makeSocketError(err.code, err.message));
      logger.error("Signaling handshake failed", err);
      return next(makeSocketError("INTERNAL_ERROR", "Authentication failed"));
    }
  });

  // ---------------------------------------------------------------- call socket

  function setupCallSocket(socket: SignalingSocket, data: CallSocketData): void {
    const { claims, initialCall, clientIp, handshake } = data;
    const { callUuid, role } = claims;
    if (handshake) {
      agentHandshakes.delete(handshake);
      // The call left this agent while the handshake was in flight: join nothing, track nothing.
      if (!handshake.assigned) {
        socket.disconnect(true);
        return;
      }
    }
    const peerRole = otherSide(role);
    const allowEvent = makeSocketEventLimiter(eventRateLimit, clock);

    void socket.join(callRoom(callUuid));
    void socket.join(callSideRoom(callUuid, role));
    if (claims.staffId !== null) void socket.join(callAgentRoom(callUuid, claims.staffId));
    callConnections.socketJoined(callUuid, role, initialCall.status);

    if (isFinal(initialCall.status)) {
      const elapsed = initialCall.endedAt ? clock().getTime() - initialCall.endedAt.getTime() : 0;
      scheduleLingerDisconnect(callUuid, finishedLingerMs - elapsed);
    }

    // Immediate state sync on join (caller never receives staff-only fields).
    socket.emit("call_state", role === "CALLER" ? toCallerCallResponse(initialCall) : toCallResponse(initialCall));
    if (callConnections.hasSide(callUuid, peerRole)) {
      socket.emit("peer_connection", { role: peerRole, ...callConnections.peerState(callUuid, peerRole) });
    }

    if (role === "CALLER" && initialCall.status === "QUEUED") {
      busSerial.runDetached(`join:${socket.id}`, "emit initial queue position", async () => {
        const entries = await callUseCases.listQueuePositions();
        if (closed || !socket.connected) return;
        const entry = entries.find((e) => e.uuid === callUuid);
        if (entry) {
          lastQueuePos.set(callUuid, entry.position);
          socket.emit("queue_position", { position: entry.position });
        }
      });
    }

    if (initialCall.status === "ONGOING") {
      // Reconnecting caller restarts hold music and pauses mic; agent keeps the hold timer in sync.
      socket.emit("hold_state", holdStatePayload(initialCall.heldAt));
      // Both sides show the REC badge, so both get the current state on (re)join.
      busSerial.runDetached(`join:${socket.id}`, "emit initial recording state", async () => {
        const state = await realtimeUseCases.getRecordingState({ uuid: callUuid });
        if (closed || !socket.connected) return;
        socket.emit("recording_state", recordingStatePayload(state));
      });
    }

    // Locations shared in the queue, or missed while away. The call is read again: it may have been answered
    // since the handshake, before this socket was in the room that hears about it.
    const { staffId } = claims;
    if (role === "AGENT" && staffId !== null) {
      // Queued with the call's updates, so a position read here never arrives after a newer one.
      busSerial.runDetached(`call:${callUuid}`, "emit initial caller location", async () => {
        const call = await callUseCases.getCall({ uuid: callUuid });
        // `answeredAt`, not the status: a call cancelled while ringing keeps its `agentId`.
        if (call.agentId !== staffId || call.answeredAt === null) return;
        const location = await callUseCases.getCallerLocation({ uuid: callUuid });
        if (closed || !socket.connected || location === null) return;
        socket.emit("caller_location", callerLocationPayload(location));
      });
    }

    if (role === "CALLER" && initialCall.status === "ONGOING") {
      busSerial.runDetached(`join:${socket.id}`, "emit initial consent state", async () => {
        const state = await consentUseCases.getConsentState({ callUuid });
        if (closed || !socket.connected) return;
        if (state.prompt !== null) {
          socket.emit("consent_prompt", state.prompt);
        } else if (state.decision !== null) {
          socket.emit("consent_recorded", { decision: state.decision });
        }
      });
    }

    /** Wraps a call-socket event with rate limiting, zod validation, error mapping and safe ack delivery. */
    function onCallEvent<TIn, TOut>(event: string, schema: z.ZodType<TIn>, handler: (payload: TIn) => Promise<TOut> | TOut): void {
      socket.on(event, (...args: unknown[]) => {
        const last = args.at(-1);
        const ack = typeof last === "function" ? (last as (res: SignalingAck<TOut>) => void) : null;
        const rawPayload = ack ? (args.length >= 2 ? args[0] : undefined) : args[0];
        const reply = (res: SignalingAck<TOut>) => {
          if (ack) ack(res);
        };

        if (!allowEvent()) {
          reply({ ok: false, error: { code: "RATE_LIMITED", message: "Too many events, slow down" } });
          return;
        }

        const parsed = schema.safeParse(rawPayload);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          const field = issue?.path.length ? `${issue.path.join(".")}: ` : "";
          reply({ ok: false, error: { code: "VALIDATION_ERROR", message: `${field}${issue?.message ?? "Invalid payload"}` } });
          return;
        }

        void (async () => {
          try {
            const result = await handler(parsed.data);
            reply({ ok: true, data: result });
          } catch (err) {
            reply({ ok: false, error: toSignalingError(err, `${event} ${callUuid} ${role}`) });
          }
        })();
      });
    }

    onCallEvent("get_rtp_capabilities", EmptyPayload, () => realtimeUseCases.getRtpCapabilities({ claims }));

    onCallEvent("create_transport", CreateTransportPayload, ({ direction }) => realtimeUseCases.createTransport({ claims, direction }));

    onCallEvent("connect_transport", ConnectTransportPayload, async ({ transportId, dtlsParameters }) => {
      await realtimeUseCases.connectTransport({ claims, transportId, dtlsParameters });
      return {};
    });

    onCallEvent("restart_ice", RestartIcePayload, ({ transportId }) => realtimeUseCases.restartIce({ claims, transportId }));

    onCallEvent("produce", ProducePayload, async ({ transportId, rtpParameters }) => {
      const result = await realtimeUseCases.produce({ claims, transportId, rtpParameters });
      io.to(callSideRoom(callUuid, peerRole)).emit("producer_ready", { role });
      return result;
    });

    onCallEvent("consume", ConsumePayload, async ({ transportId, rtpCapabilities }) => {
      const consumer = await realtimeUseCases.consume({ claims, transportId, rtpCapabilities });
      return { consumer };
    });

    onCallEvent("resume_consumer", ResumeConsumerPayload, async ({ consumerId }) => {
      await realtimeUseCases.resumeConsumer({ claims, consumerId });
      return {};
    });

    onCallEvent("media_connected", MediaConnectedPayload, async ({ candidateType }) => {
      await realtimeUseCases.assertMediaAllowed({ claims });
      callConnections.mediaConnected(callUuid, role, candidateType);
      return {};
    });

    onCallEvent("media_disconnected", EmptyPayload, async () => {
      await realtimeUseCases.assertMediaAllowed({ claims });
      callConnections.mediaDisconnected(callUuid, role);
      return {};
    });

    onCallEvent("consent", ConsentPayload, async (payload) => {
      if (role !== "CALLER") throw forbidden("Only the caller may submit recording consent");
      if (payload.callUuid !== callUuid) throw forbidden("Consent callUuid does not match this call");
      const deviceInfo = payload.deviceInfo === undefined || payload.deviceInfo === null || payload.deviceInfo === "" ? null : payload.deviceInfo;
      return consentUseCases.recordConsent({
        callUuid,
        deviceId: claims.deviceId,
        decision: payload.decision,
        textVersion: payload.textVersion,
        nonce: payload.nonce,
        deviceInfo,
        clientIp,
      });
    });

    socket.on("disconnect", () => {
      if (!data.released) callConnections.socketLeft(callUuid, role);
    });
  }

  // ---------------------------------------------------------------- agent socket

  function setupAgentSocket(socket: SignalingSocket, data: AgentSocketData): void {
    const { staff } = data;
    const staffId = staff.id;

    void socket.join(agentRoom(staffId));
    clearOfflineTimer(staffId);
    agentPresence.connected(staffId);

    if (staff.agent !== null) {
      socket.emit("agent_state", {
        availability: staff.agent.availability,
        statusChangedAt: staff.agent.statusChangedAt.toISOString(),
      });
    }

    // If a call is already ringing for this agent (e.g. browser refreshed mid-ring), show the screen-pop at once.
    busSerial.runDetached(`agent-join:${socket.id}`, "emit ringing call on agent connect", async () => {
      const ringing = await realtimeUseCases.getAgentRingingCall({ agentId: staffId });
      if (closed || !socket.connected || ringing === null) return;
      ringingAgentByCall.set(ringing.call.uuid, staffId);
      socket.emit("incoming_call", formatIncomingCall(ringing));
    });

    socket.on("disconnect", () => {
      agentPresence.disconnected(staffId);
      if (!closed && !agentPresence.isConnected(staffId)) {
        scheduleAgentOffline(staffId);
      }
    });
  }

  io.on("connection", (socket) => {
    if (closed) {
      socket.disconnect(true);
      return;
    }
    if (socket.data.kind === "call") {
      setupCallSocket(socket, socket.data);
    } else {
      setupAgentSocket(socket, socket.data);
    }
  });

  // ---------------------------------------------------------------- event bus

  function handleAppEvent(event: AppEvent): void {
    if (closed) return;

    switch (event.type) {
      case "CALL_CHANGED": {
        const { cause, call } = event;
        releaseFormerAgents(call.uuid, call.agentId);
        callConnections.callStatus(call.uuid, call.status);

        const callerDto = toCallerCallResponse(call);
        io.to(callSideRoom(call.uuid, "CALLER")).emit("call_state", callerDto);

        let notifyAgentId: number | null = null;
        if (call.agentId !== null) {
          notifyAgentId = call.agentId;
          if (call.status === "RINGING") {
            ringingAgentByCall.set(call.uuid, call.agentId);
          } else {
            ringingAgentByCall.delete(call.uuid);
          }
        } else {
          // A ringing call that was cancelled, rejected or timed out clears `agentId`: still notify the agent whose ring modal is open.
          const prevAgent = ringingAgentByCall.get(call.uuid);
          if (prevAgent !== undefined) {
            ringingAgentByCall.delete(call.uuid);
            notifyAgentId = prevAgent;
          }
        }

        const emitStaffState = (customer: StaffCallSummary["customer"]) => {
          const staffDto = toCallResponse({ ...call, customer });
          io.to(callSideRoom(call.uuid, "AGENT")).emit("call_state", staffDto);
          if (notifyAgentId !== null) io.to(agentRoom(notifyAgentId)).emit("call_state", staffDto);
        };

        if (call.customerId === null) {
          emitStaffState(null);
        } else {
          busSerial.runDetached(`call:${call.uuid}`, "emit staff call_state", async () => {
            if (closed) return;
            const loaded = await callUseCases.getCall({ uuid: call.uuid }).catch(() => null);
            if (closed) return;
            emitStaffState(loaded?.customer ?? null);
          });
        }

        if (cause === "RECORDING_CONSENT_GIVEN") {
          io.to(callRoom(call.uuid)).emit("consent_recorded", { decision: "GIVEN" });
        } else if (cause === "RECORDING_CONSENT_DECLINED") {
          io.to(callRoom(call.uuid)).emit("consent_recorded", { decision: "DECLINED" });
        }

        if (cause === "HOLD_STARTED" || cause === "HOLD_ENDED") {
          io.to(callRoom(call.uuid)).emit("hold_state", holdStatePayload(call.heldAt));
        }

        if (cause === "RECORDING_STARTED" || cause === "RECORDING_STOPPED") {
          // Read back the flag (it carries startedAt); queued per call so a start and a stop arrive in order.
          busSerial.runDetached(`call:${call.uuid}`, "emit recording_state", async () => {
            if (closed) return;
            const state = await realtimeUseCases.getRecordingState({ uuid: call.uuid });
            if (closed) return;
            io.to(callRoom(call.uuid)).emit("recording_state", recordingStatePayload(state));
          });
        }

        if (cause === "RINGING" && call.agentId !== null) {
          const targetAgentId = call.agentId;
          busSerial.runDetached(`call:${call.uuid}`, "emit incoming_call", async () => {
            if (closed) return;
            const incoming = await realtimeUseCases.getIncomingCall({ uuid: call.uuid });
            if (closed) return;
            io.to(agentRoom(targetAgentId)).emit("incoming_call", formatIncomingCall(incoming));
          });
        }

        const answeringAgentId = call.agentId;
        if (cause === "ANSWERED" && answeringAgentId !== null) {
          // A call socket opened while ringing got no location on join.
          busSerial.runDetached(`call:${call.uuid}`, "emit caller_location on answer", async () => {
            const location = await callUseCases.getCallerLocation({ uuid: call.uuid });
            if (closed || location === null) return;
            io.to(callAgentRoom(call.uuid, answeringAgentId)).emit("caller_location", callerLocationPayload(location));
          });
        }

        if (cause === "ANSWERED") {
          busSerial.runDetached(`call:${call.uuid}`, "emit consent_prompt", async () => {
            if (closed) return;
            const state = await consentUseCases.getConsentState({ callUuid: call.uuid });
            if (closed || state.prompt === null) return;
            io.to(callSideRoom(call.uuid, "CALLER")).emit("consent_prompt", state.prompt);
          });
        }

        if (isFinal(call.status)) {
          lastQueuePos.delete(call.uuid);
          scheduleLingerDisconnect(call.uuid);
          busSerial.runDetached(`call:${call.uuid}`, "close media room", async () => {
            await realtimeUseCases.closeMediaRoom({ uuid: call.uuid });
          });
        }

        if (QUEUE_CAUSES.has(cause)) {
          scheduleQueuePositionRefresh();
        }
        return;
      }

      case "CARD_BLOCKED": {
        io.to(callRoom(event.callUuid)).emit("card_blocked", {
          maskedNumber: event.maskedNumber,
          blockRef: event.blockRef,
          blockedAt: event.blockedAt.toISOString(),
        });
        return;
      }

      case "TICKET_CREATED": {
        if (event.callUuid !== null) {
          io.to(callRoom(event.callUuid)).emit("ticket_created", {
            ticketNumber: event.ticketNumber,
            subject: event.subject,
          });
        }
        return;
      }

      case "AGENT_CHANGED": {
        if (event.staff.agent !== null) {
          io.to(agentRoom(event.staff.id)).emit("agent_state", {
            availability: event.staff.agent.availability,
            statusChangedAt: event.staff.agent.statusChangedAt.toISOString(),
          });
        }
        return;
      }

      case "HOLD_REMINDER": {
        io.to(agentRoom(event.agentId)).emit("hold_reminder", {
          callUuid: event.callUuid,
          heldSec: event.heldSec,
        });
        return;
      }

      case "LOCATION_UPDATED": {
        const { agentId } = event;
        if (event.status !== "ONGOING" || agentId === null) return;
        busSerial.runDetached(`call:${event.callUuid}`, "emit caller_location", () => {
          if (closed) return;
          io.to(callAgentRoom(event.callUuid, agentId)).emit("caller_location", callerLocationPayload(event.location));
        });
        return;
      }

      case "TICKET_CHANGED":
        return;
    }
  }

  const unsubscribe = appEvents.subscribe(handleAppEvent);

  // ---------------------------------------------------------------- handle

  const handle: SignalingHandle = {
    io,

    async recoverOngoingCalls() {
      if (closed) return;
      const ongoing = await callUseCases.listOngoingWithMedia();
      callConnections.restore(ongoing);
    },

    async idle() {
      await Promise.all([callConnections.idle(), busSerial.idle()]);
    },

    async close() {
      if (closed) return;
      closed = true;
      unsubscribe();
      callConnections.close();
      for (const timer of lingerTimers.values()) timers.clearTimeout(timer);
      lingerTimers.clear();
      for (const timer of offlineTimers.values()) timers.clearTimeout(timer);
      offlineTimers.clear();
      io.emit("server_shutdown", { reason: "shutdown" });
      // Allow the shutdown frame to flush to connected clients before tearing down transports.
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      io.disconnectSockets(true);
      await Promise.all([callConnections.idle(), busSerial.idle()]);
      await new Promise<void>((resolve) => {
        io.close(() => resolve());
      });
    },
  };

  return Object.freeze(handle);
}
