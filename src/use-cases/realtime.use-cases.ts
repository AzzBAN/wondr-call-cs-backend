import { CallUuid, isFinal, type CallSessionSummary } from "../entities/call/call-session.entity";
import type { ConsumerParams, MediaPeer, MediaServerClient, TransportParams } from "../gateways/media-server/media-server.client";
import type { CallSessionRepository } from "../repositories/call-sessions.repo";
import type { Transaction } from "../repositories/types";
import { conflict, notFound } from "../shared/app-error";
import { logger } from "../shared/logger";
import { callerTurnUser, deviceTurnUser, staffTurnUser, type IceCredentials, type IceServerIssuer } from "../shared/ice-servers";
import type { CallClaims, CallRole, IssuedToken, TokenService } from "../shared/tokens";
import type { CallerIdentity, CallUseCases, IncomingCall, StaffCallSummary } from "./call.use-cases";

// =============================================================================
// Types
// =============================================================================

/** Where Socket.IO listens (the `session.signalingPath` clients connect to). */
export const DEFAULT_SIGNALING_PATH = "/ws/signaling";

/** Automatic retries a client makes after a drop, in order (PRD §10 decision #4). */
export const RECONNECT_RETRY_DELAYS_MS: readonly number[] = [2000, 5000, 10000];

/**
 * What a client needs to take part in one call's realtime side: a call-scoped token for the Socket.IO
 * handshake (bound to the call, the side and the device), ICE servers with time-limited TURN credentials,
 * and the reconnect rules.
 */
export type RealtimeSession = {
  callToken: string;
  /** When `callToken` stops being accepted for a new handshake (a connected socket stays up). */
  expiresAt: Date;
  signalingPath: string;
  iceServers: IceCredentials["iceServers"];
  iceExpiresAt: Date;
  reconnect: { graceSec: number; retryDelaysMs: number[] };
};

/** Who asks for a session: the caller (identity from a policy) or the call's agent (staff id from a policy). */
export type SessionActor = { type: "CALLER"; caller: CallerIdentity } | { type: "AGENT"; agentId: number };

/** What the screen-pop shows, plus when the ring runs out (PRD §5.2.B: 30 s). */
export type AgentIncomingCall = IncomingCall & { ringExpiresAt: Date };

export interface RealtimeUseCases {
  // ---- REST: sessions and TURN credentials
  /** A session for `call`, which the caller of this use case already loaded for this actor (start call, answer). */
  issueSession(input: { actor: SessionActor; call: CallSessionSummary }): Promise<RealtimeSession>;
  /**
   * POST /api/calls/:uuid/session: a fresh session for rejoining or renewing the token. The caller must own the
   * call, the agent must be the assigned one (otherwise 404); a finished call is a 409.
   */
  createCallSession(input: { actor: { type: "CALLER"; caller: CallerIdentity }; uuid: string }): Promise<{ call: CallSessionSummary; session: RealtimeSession }>;
  createCallSession(input: { actor: { type: "AGENT"; agentId: number }; uuid: string }): Promise<{ call: StaffCallSummary; session: RealtimeSession }>;
  createCallSession(input: { actor: SessionActor; uuid: string }): Promise<{ call: CallSessionSummary | StaffCallSummary; session: RealtimeSession }>;
  /** GET /api/turn-credentials: ICE servers outside a call (pre-call readiness check, agent softphone). */
  getTurnCredentials(input: { actor: SessionActor }): Promise<IceCredentials>;

  // ---- signaling: joining
  /**
   * May this call token's holder join the call's room? 404 when the call is unknown, not theirs, or (agent) no
   * longer assigned; 409 once the call has been over for longer than the linger time. Returns the call.
   */
  joinCall(input: { claims: CallClaims }): Promise<StaffCallSummary>;
  /** Screen-pop data for a call that rings. */
  getIncomingCall(input: { uuid: string }): Promise<AgentIncomingCall>;
  /** Whether the SFU records this call right now (the REC badge), for a socket that (re)joins. */
  getRecordingState(input: { uuid: string }): Promise<{ active: boolean; startedAt: Date | null }>;
  /** The call that rings for this agent right now, or null (an agent that connects mid-ring still gets the screen-pop). */
  getAgentRingingCall(input: { agentId: number }): Promise<AgentIncomingCall | null>;

  // ---- signaling: media. Each checks the call is ONGOING and the side still belongs to it.
  /**
   * Opens the call's room when missing. A client starts over from here after an SFU restart (NOT_FOUND). A room
   * that had to be created (first join, or the SFU lost it) is handed to `onRoomCreated` to re-arm its recording.
   */
  getRtpCapabilities(input: { claims: CallClaims }): Promise<{ rtpCapabilities: unknown }>;
  createTransport(input: { claims: CallClaims; direction: "send" | "recv" }): Promise<TransportParams>;
  connectTransport(input: { claims: CallClaims; transportId: string; dtlsParameters: unknown }): Promise<void>;
  restartIce(input: { claims: CallClaims; transportId: string }): Promise<{ iceParameters: unknown }>;
  produce(input: { claims: CallClaims; transportId: string; rtpParameters: unknown }): Promise<{ producerId: string }>;
  /** null while the other side is not producing yet. Calling again replaces the consumer. */
  consume(input: { claims: CallClaims; transportId: string; rtpCapabilities: unknown }): Promise<ConsumerParams | null>;
  resumeConsumer(input: { claims: CallClaims; consumerId: string }): Promise<void>;
  /** The ONGOING check alone, for events that only record a fact (media_connected). Returns the call. */
  assertMediaAllowed(input: { claims: CallClaims }): Promise<CallSessionSummary>;

  // ---- signaling: housekeeping (no caller to check)
  /** Does the SFU still see this side's audio? false when it does not, or cannot be asked. */
  isMediaConnected(input: { uuid: string; role: CallRole }): Promise<boolean>;
  /** Frees the call's router. Idempotent; an unreachable SFU is logged (it closes idle rooms itself). */
  closeMediaRoom(input: { uuid: string }): Promise<void>;
}

export type RealtimeUseCaseDeps = {
  callUseCases: Pick<CallUseCases, "getCall" | "getCallerCall" | "getIncomingCall">;
  callSessionRepository: Pick<CallSessionRepository, "findActiveByAgent" | "listEvents" | "findRecordingFlag">;
  transaction: Transaction;
  tokens: Pick<TokenService, "issueCallToken">;
  iceServers: IceServerIssuer;
  mediaServer: MediaServerClient;
  clock: () => Date;
  reconnectGraceMs: number;
  ringTimeoutMs: number;
  /** How long after the end a call can still be joined (and its sockets stay open): the agent's wrap-up. */
  finishedLingerMs?: number;
  signalingPath?: string;
  /**
   * A call's media room was just created (recordingUseCases.armRecording): a call with GIVEN consent gets its
   * recording armed again after the SFU lost the room. Not awaited; failures are logged.
   */
  onRoomCreated?: (callUuid: string) => Promise<unknown>;
};

const DEFAULT_LINGER_MS = 60_000;

// =============================================================================
// Use cases
// =============================================================================

export function makeRealtimeUseCases({
  callUseCases,
  callSessionRepository,
  transaction,
  tokens,
  iceServers,
  mediaServer,
  clock,
  reconnectGraceMs,
  ringTimeoutMs,
  finishedLingerMs = DEFAULT_LINGER_MS,
  signalingPath = DEFAULT_SIGNALING_PATH,
  onRoomCreated,
}: RealtimeUseCaseDeps): RealtimeUseCases {
  /** Someone else's call looks like a missing one (404), so call ids cannot be probed. */
  function assertSideOf(call: CallSessionSummary, claims: CallClaims): void {
    const mine = claims.role === "AGENT" ? claims.staffId !== null && call.agentId === claims.staffId : call.deviceId === claims.deviceId;
    if (!mine) throw notFound("Call not found");
  }

  async function ongoingCallOf(claims: CallClaims): Promise<CallSessionSummary> {
    const call = await callUseCases.getCall({ uuid: claims.callUuid });
    assertSideOf(call, claims);
    if (call.status !== "ONGOING") throw conflict("The call is not ongoing");
    return call;
  }

  const peerOf = (claims: CallClaims): MediaPeer => ({ callUuid: claims.callUuid, role: claims.role });

  async function issueSession({ actor, call }: { actor: SessionActor; call: CallSessionSummary }): Promise<RealtimeSession> {
    const claims: CallClaims =
      actor.type === "AGENT"
        ? { callUuid: call.uuid, role: "AGENT", deviceId: `staff-${actor.agentId}`, staffId: actor.agentId }
        : { callUuid: call.uuid, role: "CALLER", deviceId: call.deviceId, staffId: null };
    const issued: IssuedToken = await tokens.issueCallToken(claims);
    const ice = iceServers.issue(actor.type === "AGENT" ? staffTurnUser(actor.agentId) : callerTurnUser(call.uuid));
    return {
      callToken: issued.token,
      expiresAt: issued.expiresAt,
      signalingPath,
      iceServers: ice.iceServers,
      iceExpiresAt: ice.iceExpiresAt,
      reconnect: { graceSec: Math.round(reconnectGraceMs / 1000), retryDelaysMs: [...RECONNECT_RETRY_DELAYS_MS] },
    };
  }

  async function incomingCall(uuid: string): Promise<AgentIncomingCall> {
    const incoming = await callUseCases.getIncomingCall({ uuid });
    const events = await callSessionRepository.listEvents(incoming.call.id);
    const ringingSince = events.filter((e) => e.type === "RINGING").at(-1)?.occurredAt ?? clock();
    return { ...incoming, ringExpiresAt: new Date(ringingSince.getTime() + ringTimeoutMs) };
  }

  const useCases: RealtimeUseCases = {
    issueSession,

    createCallSession: (async ({ actor, uuid }: { actor: SessionActor; uuid: string }) => {
      const call = actor.type === "CALLER" ? await callUseCases.getCallerCall({ caller: actor.caller, uuid }) : await callUseCases.getCall({ uuid });
      if (actor.type === "AGENT" && call.agentId !== actor.agentId) throw notFound("Call not found");
      if (isFinal(call.status)) throw conflict("The call has finished");
      return { call, session: await issueSession({ actor, call }) };
    }) as RealtimeUseCases["createCallSession"],

    async getTurnCredentials({ actor }) {
      return iceServers.issue(actor.type === "AGENT" ? staffTurnUser(actor.agentId) : deviceTurnUser(actor.caller.deviceId));
    },

    async joinCall({ claims }) {
      const call = await callUseCases.getCall({ uuid: CallUuid.of(claims.callUuid).value });
      assertSideOf(call, claims);
      if (isFinal(call.status) && call.endedAt !== null && clock().getTime() - call.endedAt.getTime() > finishedLingerMs) {
        throw conflict("The call has finished");
      }
      return call;
    },

    getIncomingCall: ({ uuid }) => incomingCall(uuid),

    getRecordingState: ({ uuid }) => callSessionRepository.findRecordingFlag(CallUuid.of(uuid).value),

    async getAgentRingingCall({ agentId }) {
      const active = await transaction((tx) => callSessionRepository.findActiveByAgent(tx, agentId));
      if (!active || active.status !== "RINGING") return null;
      return incomingCall(active.uuid.value);
    },

    async getRtpCapabilities({ claims }) {
      const call = await ongoingCallOf(claims);
      const { rtpCapabilities, created } = await mediaServer.openRoom(claims.callUuid);
      // Privacy first: a held call must never get an open room (e.g. after SFU restart or worker death).
      if (call.heldAt !== null) {
        await mediaServer.holdRoom(claims.callUuid);
      }
      if (created && onRoomCreated) {
        const rearm = async () => onRoomCreated(claims.callUuid);
        void rearm().catch((err: unknown) => logger.warn(`Re-arming the recording of call ${claims.callUuid} failed (${err instanceof Error ? err.name : "error"})`));
      }
      return { rtpCapabilities };
    },


    async createTransport({ claims, direction }) {
      await ongoingCallOf(claims);
      return mediaServer.createTransport(peerOf(claims), direction);
    },

    async connectTransport({ claims, transportId, dtlsParameters }) {
      await ongoingCallOf(claims);
      return mediaServer.connectTransport(peerOf(claims), transportId, dtlsParameters);
    },

    async restartIce({ claims, transportId }) {
      await ongoingCallOf(claims);
      return mediaServer.restartIce(peerOf(claims), transportId);
    },

    async produce({ claims, transportId, rtpParameters }) {
      await ongoingCallOf(claims);
      return mediaServer.produce(peerOf(claims), transportId, rtpParameters);
    },

    async consume({ claims, transportId, rtpCapabilities }) {
      await ongoingCallOf(claims);
      return mediaServer.consume(peerOf(claims), transportId, rtpCapabilities);
    },

    async resumeConsumer({ claims, consumerId }) {
      await ongoingCallOf(claims);
      return mediaServer.resumeConsumer(peerOf(claims), consumerId);
    },

    assertMediaAllowed: ({ claims }) => ongoingCallOf(claims),

    async isMediaConnected({ uuid, role }) {
      try {
        return await mediaServer.isPeerConnected({ callUuid: uuid, role });
      } catch {
        // Cannot be asked (SFU down): the reconnect rules count that as not connected.
        return false;
      }
    },

    async closeMediaRoom({ uuid }) {
      try {
        await mediaServer.closeRoom(uuid);
      } catch (err) {
        logger.warn(`Could not close the media room of call ${uuid}`, err);
      }
    },
  };
  return Object.freeze(useCases);
}
