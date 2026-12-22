import type { CallSide, CallStatus, CandidateType } from "../entities/call/call-session.entity";
import { logger } from "../shared/logger";
import { makeKeyedSerial } from "./keyed-serial";

// The reconnect matrix of PRD §4.4.C. Signaling (the Socket.IO connection) and media (ICE/RTP to the SFU) of each
// side of a call fail and recover separately, so each is tracked and timed on its own:
//
//   1. the last socket of a side drops during ONGOING     -> SIGNALING_DISCONNECTED, grace timer; back in time -> SIGNALING_RECONNECTED
//   2. media_disconnected                                  -> MEDIA_DISCONNECTED, grace timer; media_connected -> MEDIA_RECONNECTED
//   3. the grace timer runs out: only the socket missing and the SFU still hears the audio -> wait another grace
//      period; otherwise the call FAILS (media_disconnected counts as "not flowing", an unreachable SFU too)
//   4. a side that dropped while QUEUED/RINGING starts its timer when the call becomes ONGOING
//
// Only sides that connected a socket at least once are tracked (plan decision 6): REST-only use never fails a call.
// State changes are synchronous; the writes they cause go to a queue per call side, so they reach the database in
// order, a slow write never reorders the ones behind it, and a failing one is retried and then dropped (logged)
// instead of crashing anything. Timers start when the state changes, not when its write finishes.

export type CallConnectionEffects = {
  recordSignalingDisconnected(input: { uuid: string; role: CallSide }): Promise<unknown>;
  recordSignalingReconnected(input: { uuid: string; role: CallSide }): Promise<unknown>;
  recordMediaConnected(input: { uuid: string; role: CallSide; candidateType: CandidateType; reconnected: boolean }): Promise<unknown>;
  recordMediaDisconnected(input: { uuid: string; role: CallSide }): Promise<unknown>;
  /** ONGOING -> FAILED by SYSTEM. A call that is not ongoing is not an error. */
  failCall(input: { uuid: string; reason: string }): Promise<unknown>;
  /** Does the SFU still hear this side? */
  isMediaConnected(input: { uuid: string; role: CallSide }): Promise<boolean>;
};

export type Timers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

/** A side's connection state, for the other side's screen (`peer_connection`). */
export type PeerState = { signaling: "CONNECTED" | "DISCONNECTED"; media: "UNKNOWN" | "CONNECTED" | "DISCONNECTED" };
export type PeerChange = PeerState & { uuid: string; role: CallSide };

export type CallConnectionsDeps = {
  effects: CallConnectionEffects;
  timers: Timers;
  /** PRD §10 decision #4: 45 s. */
  graceMs: number;
  /** Told whenever a side's state changed. */
  onPeerChange?: (change: PeerChange) => void;
  /** Attempts for one write (default 3) and the pause between them. */
  attempts?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

export interface CallConnections {
  /** A socket of `role` joined the call's room. `status` is the call's status as the caller just read it. */
  socketJoined(uuid: string, role: CallSide, status: CallStatus): void;
  /** A socket of `role` left (dropped, or closed by the client). */
  socketLeft(uuid: string, role: CallSide): void;
  /**
   * The server took `removed` sockets of `role` away because their holder left the call: not a drop. A side with no
   * socket left is forgotten, including one that had already dropped, so nothing is recorded or timed for it.
   */
  release(uuid: string, role: CallSide, removed: number): void;
  /** The client reports that its audio is connected (`candidateType`: direct or via TURN). */
  mediaConnected(uuid: string, role: CallSide, candidateType: CandidateType): void;
  mediaDisconnected(uuid: string, role: CallSide): void;
  /** The call's status changed (from the event bus). Unknown calls are ignored. */
  callStatus(uuid: string, status: CallStatus): void;
  /** After a backend restart: ONGOING calls whose audio connected before. Both sides get a grace timer. */
  restore(calls: readonly { uuid: string }[]): void;
  peerState(uuid: string, role: CallSide): PeerState;
  /** Whether `role` has been tracked for `uuid` (connected at least once, or restored after a restart). */
  hasSide(uuid: string, role: CallSide): boolean;
  tracked(uuid: string): boolean;
  /** Resolves when every queued write has finished. */
  idle(): Promise<void>;
  /** Shutdown: clears the timers; sockets dropped on purpose are not recorded as failures. */
  close(): void;
}

type Phase = "WAITING" | "ONGOING" | "FINISHED";

type Side = {
  sockets: number;
  everConnected: boolean;
  /** No socket now, though one connected before. */
  signalingDown: boolean;
  /** SIGNALING_DISCONNECTED was written (queued) for the current drop. */
  disconnectRecorded: boolean;
  signalingTimer: unknown;
  media: PeerState["media"];
  mediaEverUp: boolean;
  candidate: CandidateType | null;
  mediaTimer: unknown;
  reported: string;
};

type Call = { phase: Phase; sides: Map<CallSide, Side>; failSent: boolean };

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 500;
const ROLES: readonly CallSide[] = ["CALLER", "AGENT"];

const phaseOf = (status: CallStatus): Phase => (status === "QUEUED" || status === "RINGING" ? "WAITING" : status === "ONGOING" ? "ONGOING" : "FINISHED");

export function makeCallConnections({
  effects,
  timers,
  graceMs,
  onPeerChange,
  attempts = DEFAULT_ATTEMPTS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  sleep = (ms) => new Promise((resolve) => timers.setTimeout(resolve, ms)),
}: CallConnectionsDeps): CallConnections {
  const calls = new Map<string, Call>();
  const writes = makeKeyedSerial();
  let closed = false;

  // ---------------------------------------------------------------- helpers

  const newSide = (): Side => ({
    sockets: 0,
    everConnected: false,
    signalingDown: false,
    disconnectRecorded: false,
    signalingTimer: null,
    media: "UNKNOWN",
    mediaEverUp: false,
    candidate: null,
    mediaTimer: null,
    reported: "",
  });

  function sideOf(call: Call, role: CallSide): Side {
    let side = call.sides.get(role);
    if (!side) {
      side = newSide();
      call.sides.set(role, side);
    }
    return side;
  }

  const stateOf = (side: Side): PeerState => ({ signaling: side.sockets > 0 ? "CONNECTED" : "DISCONNECTED", media: side.media });

  function report(uuid: string, role: CallSide, side: Side): void {
    const state = stateOf(side);
    const key = `${state.signaling}/${state.media}`;
    if (key === side.reported) return;
    side.reported = key;
    onPeerChange?.({ uuid, role, ...state });
  }

  function clearTimers(side: Side): void {
    if (side.signalingTimer !== null) timers.clearTimeout(side.signalingTimer);
    if (side.mediaTimer !== null) timers.clearTimeout(side.mediaTimer);
    side.signalingTimer = null;
    side.mediaTimer = null;
  }

  /** Queue a database write behind the earlier ones of this call side; retried, then given up (logged). */
  function write(uuid: string, role: CallSide, what: string, task: () => Promise<unknown>): void {
    writes.runDetached(`${uuid}:${role}`, what, async () => {
      for (let attempt = 1; !closed; attempt++) {
        try {
          await task();
          return;
        } catch (err) {
          if (attempt >= attempts) {
            logger.error(`Giving up on "${what}" for call ${uuid} (${role}) after ${attempt} attempts`, err);
            return;
          }
          logger.warn(`"${what}" for call ${uuid} (${role}) failed (attempt ${attempt}), trying again`, err);
          await sleep(retryDelayMs);
        }
      }
    });
  }

  function lookup(uuid: string, role: CallSide): { call: Call; side: Side } | null {
    const call = calls.get(uuid);
    const side = call?.sides.get(role);
    return call && side ? { call, side } : null;
  }

  function forget(uuid: string, call: Call): void {
    for (const [role, side] of call.sides) if (side.sockets === 0) call.sides.delete(role);
    if (call.sides.size === 0) calls.delete(uuid);
  }

  // ---------------------------------------------------------------- failing a call

  /** Calls whose failure is on its way: the signaling and the media timer of a call may run out together. */
  const failing = new Set<string>();

  async function requestFail(uuid: string, role: CallSide, what: "signaling" | "media"): Promise<void> {
    const initial = calls.get(uuid);
    if (!initial || initial.phase !== "ONGOING" || initial.failSent || failing.has(uuid)) return;
    failing.add(uuid);
    try {
      for (let attempt = 1; !closed; attempt++) {
        try {
          await effects.failCall({ uuid, reason: `connection lost: ${role} ${what}` });
          // Mark before releasing `failing`: a second grace callback queued behind us must not fail the call again.
          const current = calls.get(uuid);
          if (current) {
            current.failSent = true;
            for (const side of current.sides.values()) clearTimers(side);
          }
          return;
        } catch (err) {
          if (attempt >= attempts) return void logger.error(`Giving up on failing call ${uuid} after ${attempt} attempts`, err);
          await sleep(retryDelayMs);
        }
      }
    } finally {
      // The call's own FAILED status ends the tracking; if the write was given up, a later timer may try again.
      failing.delete(uuid);
    }
  }

  function armSignalingTimer(uuid: string, role: CallSide, side: Side): void {
    if (side.signalingTimer !== null) timers.clearTimeout(side.signalingTimer);
    side.signalingTimer = timers.setTimeout(() => {
      side.signalingTimer = null;
      onSignalingGrace(uuid, role);
    }, graceMs);
  }

  /** Rule 3. The check runs behind the side's earlier writes, and looks at the state again after every await. */
  function onSignalingGrace(uuid: string, role: CallSide): void {
    if (closed) return;
    writes.runDetached(`${uuid}:${role}`, "signaling grace check", async () => {
      const stillMissing = () => {
        const found = lookup(uuid, role);
        return !closed && found !== null && found.call.phase === "ONGOING" && !found.call.failSent && found.side.sockets === 0 && found.side.signalingDown;
      };
      if (!stillMissing()) return;
      const { side } = lookup(uuid, role)!;
      if (side.media !== "DISCONNECTED") {
        const flowing = await effects.isMediaConnected({ uuid, role }).catch(() => false);
        if (!stillMissing()) return;
        if (flowing) {
          armSignalingTimer(uuid, role, side);
          return;
        }
      }
      await requestFail(uuid, role, "signaling");
    });
  }

  function onMediaGrace(uuid: string, role: CallSide): void {
    if (closed) return;
    writes.runDetached(`${uuid}:${role}`, "media grace check", async () => {
      const found = lookup(uuid, role);
      if (!found || closed || found.call.phase !== "ONGOING" || found.call.failSent || found.side.media !== "DISCONNECTED") return;
      await requestFail(uuid, role, "media");
    });
  }

  /** A side without a socket in an ONGOING call: write it down once and start the clock. */
  function startDrop(uuid: string, role: CallSide, side: Side): void {
    if (!side.disconnectRecorded) {
      side.disconnectRecorded = true;
      write(uuid, role, "signaling disconnected", () => effects.recordSignalingDisconnected({ uuid, role }));
    }
    if (side.signalingTimer === null) armSignalingTimer(uuid, role, side);
  }

  // ---------------------------------------------------------------- status

  function setPhase(uuid: string, call: Call, next: Phase): void {
    if (call.phase === "FINISHED" || call.phase === next) return;
    if (call.phase === "ONGOING" && next === "WAITING") return; // never goes back
    call.phase = next;
    if (next === "FINISHED") {
      for (const side of call.sides.values()) clearTimers(side);
      forget(uuid, call);
      return;
    }
    // Became ONGOING: rule 4.
    for (const [role, side] of call.sides) if (side.everConnected && side.sockets === 0) startDrop(uuid, role, side);
  }

  // ---------------------------------------------------------------- public

  const tracker: CallConnections = {
    socketJoined(uuid, role, status) {
      let call = calls.get(uuid);
      if (!call) {
        call = { phase: phaseOf(status), sides: new Map(), failSent: false };
        calls.set(uuid, call);
      } else {
        setPhase(uuid, call, phaseOf(status));
      }
      const side = sideOf(call, role);
      const wasDown = side.signalingDown;
      side.sockets++;
      side.everConnected = true;
      if (call.phase === "FINISHED" || closed) return;

      if (wasDown) {
        side.signalingDown = false;
        if (side.signalingTimer !== null) timers.clearTimeout(side.signalingTimer);
        side.signalingTimer = null;
        if (side.disconnectRecorded) {
          side.disconnectRecorded = false;
          write(uuid, role, "signaling reconnected", () => effects.recordSignalingReconnected({ uuid, role }));
        }
      }
      report(uuid, role, side);
    },

    socketLeft(uuid, role) {
      const found = lookup(uuid, role);
      if (!found) return;
      const { call, side } = found;
      side.sockets = Math.max(0, side.sockets - 1);
      if (side.sockets > 0) return;
      if (call.phase === "FINISHED" || closed) {
        call.sides.delete(role);
        if (call.sides.size === 0) calls.delete(uuid);
        return;
      }
      side.signalingDown = true;
      if (call.phase === "ONGOING") startDrop(uuid, role, side);
      report(uuid, role, side);
    },

    release(uuid, role, removed) {
      const found = lookup(uuid, role);
      if (!found) return;
      const { call, side } = found;
      side.sockets = Math.max(0, side.sockets - removed);
      if (side.sockets > 0) return;
      clearTimers(side);
      call.sides.delete(role);
      if (call.sides.size === 0) calls.delete(uuid);
    },

    mediaConnected(uuid, role, candidateType) {
      const found = lookup(uuid, role);
      if (!found || closed) return;
      const { call, side } = found;
      if (call.phase === "FINISHED") return;
      setPhase(uuid, call, "ONGOING"); // the use case checked the database: the call is ongoing
      if (side.media === "CONNECTED" && side.candidate === candidateType) return;
      const reconnected = side.mediaEverUp;
      side.media = "CONNECTED";
      side.mediaEverUp = true;
      side.candidate = candidateType;
      if (side.mediaTimer !== null) timers.clearTimeout(side.mediaTimer);
      side.mediaTimer = null;
      write(uuid, role, "media connected", () => effects.recordMediaConnected({ uuid, role, candidateType, reconnected }));
      report(uuid, role, side);
    },

    mediaDisconnected(uuid, role) {
      const found = lookup(uuid, role);
      if (!found || closed) return;
      const { call, side } = found;
      if (call.phase === "FINISHED" || side.media === "DISCONNECTED") return;
      setPhase(uuid, call, "ONGOING");
      side.media = "DISCONNECTED";
      write(uuid, role, "media disconnected", () => effects.recordMediaDisconnected({ uuid, role }));
      if (side.mediaTimer === null) {
        side.mediaTimer = timers.setTimeout(() => {
          side.mediaTimer = null;
          onMediaGrace(uuid, role);
        }, graceMs);
      }
      report(uuid, role, side);
    },

    callStatus(uuid, status) {
      const call = calls.get(uuid);
      if (call && !closed) setPhase(uuid, call, phaseOf(status));
    },

    restore(restored) {
      if (closed) return;
      for (const { uuid } of restored) {
        let call = calls.get(uuid);
        if (!call) {
          call = { phase: "ONGOING", sides: new Map(), failSent: false };
          calls.set(uuid, call);
        } else {
          setPhase(uuid, call, "ONGOING");
        }
        if (call.phase !== "ONGOING") continue;
        for (const role of ROLES) {
          const side = sideOf(call, role);
          side.mediaEverUp = true; // candidate_type is set: the audio connected before the restart
          if (side.sockets > 0) continue; // already back before the database answered
          side.everConnected = true;
          side.signalingDown = true;
          startDrop(uuid, role, side);
          report(uuid, role, side);
        }
      }
    },

    peerState(uuid, role) {
      const side = lookup(uuid, role)?.side;
      return side ? stateOf(side) : { signaling: "DISCONNECTED", media: "UNKNOWN" };
    },

    hasSide(uuid, role) {
      return lookup(uuid, role) !== null;
    },

    tracked: (uuid) => calls.has(uuid),

    idle: () => writes.idle(),

    close() {
      closed = true;
      for (const call of calls.values()) for (const side of call.sides.values()) clearTimers(side);
    },
  };
  return Object.freeze(tracker);
}
