import { AggregateRoot } from "../aggregate-root";
import {
  AgentNotAssigned,
  CallAlreadyEnded,
  CallAlreadyOnHold,
  CallerNotVerified,
  CallNotOngoing,
  CallNotOnHold,
  InvalidCallInput,
  InvalidCallTransition,
  TransactionCheckRequired,
  TransactionsNotViewed,
  VerificationLimitReached,
  VerificationNotRequired,
} from "./call.errors";
import { agent, CALLER, supervisor, SYSTEM, type Actor, type CallEvent, type CallEventType } from "./call-session.events";

// =============================================================================
// Value objects
// =============================================================================

// Every value list below must match the CHECK constraints in db/01-ddl.sql exactly.

export const CALLER_TYPES = ["AUTHENTICATED", "GUEST"] as const;
export type CallerType = (typeof CALLER_TYPES)[number];

export const CALL_REASONS = ["GENERAL", "LOGIN_ISSUE", "BLOCK_CARD", "FRAUD_REPORT", "FAILED_TRANSACTION"] as const;
export type CallReason = (typeof CALL_REASONS)[number];

/** Spec rule #13: these reasons jump the queue. */
export const PRIORITY_CALL_REASONS: readonly CallReason[] = ["BLOCK_CARD", "FRAUD_REPORT", "FAILED_TRANSACTION"];

export function isPriorityReason(reason: CallReason): boolean {
  return PRIORITY_CALL_REASONS.includes(reason);
}

export const VERIFICATION_STATUSES = ["LOGGED_IN", "UNVERIFIED", "VERIFIED", "FAILED"] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export const ENDED_BY = ["CALLER", "AGENT", "SYSTEM"] as const;
export type EndedBy = (typeof ENDED_BY)[number];

/** Which route the audio takes to the SFU (PRD §4.4.A). Matches ck_call_candidate. */
export const CANDIDATE_TYPES = ["DIRECT", "RELAY"] as const;
export type CandidateType = (typeof CANDIDATE_TYPES)[number];

/** The two participants of a call, for connection events. */
export const CALL_SIDES = ["CALLER", "AGENT"] as const;
export type CallSide = (typeof CALL_SIDES)[number];

export const CONSENT_DECISIONS = ["GIVEN", "DECLINED"] as const;
export type ConsentDecision = (typeof CONSENT_DECISIONS)[number];

/**
 * Non-sensitive hint a logged-in customer sends when calling from a transaction or card screen
 * (PRD §7.2). Stored in the CREATED event's detail as `txRef=…;type=…;status=…;cardLast4=…`.
 */
export type CallContext = { txRef?: string; txType?: string; txStatus?: string; cardLast4?: string };

// Detail key for each context field, in the order they are written.
const CONTEXT_KEYS: readonly (readonly [keyof CallContext, string])[] = [
  ["txRef", "txRef"],
  ["txType", "type"],
  ["txStatus", "status"],
  ["cardLast4", "cardLast4"],
];

const MAX_CONTEXT_VALUE = 40;

/**
 * One context value. The detail is `key=value;…`, so `;` and `=` would corrupt it, and a run of 13-19 digits
 * could be a card number that must never reach the audit trail (spec §17). Whitespace is ignored when looking
 * for the digit run, so "5264 1234 5678 9012" is refused too.
 */
function contextValue(value: string, field: string): string {
  const v = value.trim();
  if (v.length === 0) throw new InvalidCallInput(`context.${field} must not be empty`);
  if (v.length > MAX_CONTEXT_VALUE) throw new InvalidCallInput(`context.${field} must be at most ${MAX_CONTEXT_VALUE} characters`);
  if (/[;=]/.test(v) || /[\u0000-\u001f\u007f]/.test(v)) throw new InvalidCallInput(`context.${field} contains characters that are not allowed`);
  if (/\d{13,19}/.test(v.replace(/\s/g, ""))) throw new InvalidCallInput(`context.${field} looks like a card number`);
  return v;
}

/** Validates the context and renders the CREATED detail; null when there is nothing to store. */
export function formatCallContext(context: CallContext | undefined): string | null {
  if (!context) return null;
  const parts: string[] = [];
  for (const [field, key] of CONTEXT_KEYS) {
    const raw = context[field];
    if (raw === undefined) continue;
    const value = contextValue(raw, field);
    if (field === "cardLast4" && !/^\d{4}$/.test(value)) throw new InvalidCallInput("context.cardLast4 must be exactly 4 digits");
    parts.push(`${key}=${value}`);
  }
  return parts.length === 0 ? null : parts.join(";");
}

/** Reads a CREATED event's detail back into a context (anything unknown is ignored). */
export function parseCallContext(detail: string | null): CallContext {
  const context: CallContext = {};
  if (!detail) return context;
  for (const part of detail.split(";")) {
    const at = part.indexOf("=");
    if (at < 0) continue;
    const key = part.slice(0, at);
    const value = part.slice(at + 1);
    const field = CONTEXT_KEYS.find(([, k]) => k === key)?.[0];
    if (field) context[field] = value;
  }
  return context;
}

/** Spec rule #6: after this many failed verifications the call's verification becomes FAILED. */
export const MAX_VERIFICATION_ATTEMPTS = 3;

/** What the agent asked for to find the account: its number, or the last 4 digits of a card. */
export type TransactionLookupVia = "ACCOUNT" | "CARD";

/** Which check a VERIFICATION_FAILED event is about: the three questions, the account or card, or the transactions. */
type VerificationStep = "IDENTITY" | "LOOKUP" | "TRANSACTIONS";

/** Protective actions a verified guest may trigger, after the transaction check (spec rule #9). */
export const PROTECTIVE_ACTIONS = ["BLOCK_CARD", "REPORT_FRAUD"] as const;
export type ProtectiveAction = (typeof PROTECTIVE_ACTIONS)[number];

// ---------------------------------------------------------------------------

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Public id of a call (CALL_SESSION.call_uuid, VARCHAR2(26)). New ids are ULIDs. */
export class CallUuid {
  private constructor(readonly value: string) {}

  /** Wraps an existing id (seed data uses ids like "SIM-CALL-01", so the format is not enforced). */
  static of(value: string): CallUuid {
    const v = value.trim();
    if (v.length === 0 || v.length > 26 || !/^[0-9A-Za-z-]+$/.test(v)) {
      throw new InvalidCallInput("Invalid call id");
    }
    return new CallUuid(v);
  }

  /** New ULID: 48-bit timestamp + 80 random bits, Crockford base32, sortable by time. */
  static generate(now: Date = new Date()): CallUuid {
    let time = now.getTime();
    let timePart = "";
    for (let i = 0; i < 10; i++) {
      timePart = CROCKFORD[time % 32] + timePart;
      time = Math.floor(time / 32);
    }
    const random = crypto.getRandomValues(new Uint8Array(16));
    let randomPart = "";
    for (let i = 0; i < 16; i++) randomPart += CROCKFORD[random[i]! % 32];
    return new CallUuid(timePart + randomPart);
  }

  equals(other: CallUuid): boolean {
    return this.value === other.value;
  }

  toString(): string {
    return this.value;
  }
}

/** Free text from the caller or agent, trimmed and length-checked against its column. */
export function boundedText(value: string, max: number, field: string): string {
  const v = value.trim();
  if (v.length === 0) throw new InvalidCallInput(`${field} is required`);
  if (v.length > max) throw new InvalidCallInput(`${field} must be at most ${max} characters`);
  return v;
}

export function optionalBoundedText(value: string | null | undefined, max: number, field: string): string | null {
  if (value == null || value.trim() === "") return null;
  return boundedText(value, max, field);
}

// =============================================================================
// Caller location
// =============================================================================

/** One position the caller's app sent. `accuracy` is in metres, null when the phone reports none. */
export type LocationInput = { latitude: number; longitude: number; accuracy: number | null; capturedAt: Date };
export type CallerLocation = LocationInput & { sharedAt: Date };

const LOCATION_COLUMNS: readonly CallColumn[] = [
  "locationLatitude",
  "locationLongitude",
  "locationAccuracy",
  "locationCapturedAt",
  "locationSharedAt",
];
/** The largest accuracy that fits location_accuracy NUMBER(8,1). */
const MAX_LOCATION_ACCURACY = 9_999_999;

const round = (value: number, decimals: number): number => Math.round(value * 10 ** decimals) / 10 ** decimals;

/** `value` must be a number in min..max (NaN and Infinity are refused). */
function inRange(value: number, min: number, max: number, field: string): number {
  if (!(value >= min && value <= max)) throw new InvalidCallInput(`${field} must be between ${min} and ${max}`);
  return value;
}

// =============================================================================
// Status machine (spec §7)
// =============================================================================

// Call status machine, spec §7. Values match ck_call_session_status.

export const CALL_STATUSES = ["QUEUED", "RINGING", "ONGOING", "ENDED", "MISSED", "CANCELLED", "FAILED"] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];

const TRANSITIONS: Record<CallStatus, readonly CallStatus[]> = {
  QUEUED: ["RINGING", "CANCELLED", "MISSED"],
  RINGING: ["ONGOING", "QUEUED", "CANCELLED"], // QUEUED = rejected or ring timeout
  ONGOING: ["ENDED", "FAILED"],
  ENDED: [],
  MISSED: [],
  CANCELLED: [],
  FAILED: [],
};

export function canTransition(from: CallStatus, to: CallStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isFinal(status: CallStatus): boolean {
  return TRANSITIONS[status].length === 0;
}

/** Statuses that count as "active" for the one-active-call unique indexes (spec rule #1). */
export function isActive(status: CallStatus): boolean {
  return status === "QUEUED" || status === "RINGING" || status === "ONGOING";
}

// =============================================================================
// Aggregate root: CallSession (CALL_SESSION + its CALL_EVENT rows)
// =============================================================================

/** Full state of one CALL_SESSION row (camelCase). */
export type CallSessionState = {
  id: number | null; // null until first saved
  uuid: CallUuid;
  callerType: CallerType;
  customerId: number | null;
  deviceId: string;
  guestName: string | null;
  guestPhone: string | null;
  callReason: CallReason;
  verificationStatus: VerificationStatus;
  verifiedBy: number | null;
  verifiedAt: Date | null;
  agentId: number | null;
  status: CallStatus;
  queuedAt: Date;
  answeredAt: Date | null;
  endedAt: Date | null;
  durationSec: number | null;
  endedBy: EndedBy | null;
  agentNotes: string | null;
  candidateType: CandidateType | null;
  heldAt: Date | null;
  // Transaction check (guests): when the list was last shown, and when the agent confirmed it. Never the values.
  transactionsViewedAt: Date | null;
  transactionsConfirmedAt: Date | null;
  // The caller's last shared position: all null until the first share and again after cleanup.
  locationLatitude: number | null;
  locationLongitude: number | null;
  locationAccuracy: number | null;
  locationCapturedAt: Date | null;
  locationSharedAt: Date | null;
};

/**
 * What the row looked like when loaded; save() makes its UPDATE conditional on it. The agent is part of it
 * because a call can leave an agent and come back to another one while status stays RINGING (a sweep that
 * loaded the old state must not overwrite the new ring). `heldAt` is included so concurrent hold/resume
 * toggles cannot lose an event.
 */
export type LoadedVersion = { status: CallStatus; verificationStatus: VerificationStatus; agentId: number | null; heldAt: Date | null };

/** Columns the repository may UPDATE; the rest (uuid, caller type, device, reason, queued_at) never change. */
export type CallColumn = Exclude<keyof CallSessionState, "id" | "uuid" | "callerType" | "deviceId" | "callReason" | "queuedAt">;

const sameValue = (a: unknown, b: unknown): boolean => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);

/**
 * Aggregate root for one call: CALL_SESSION plus its CALL_EVENT audit trail.
 * Every state change goes through a method here, which enforces the rule and records an event.
 * Times are passed in (`now`) so the rules are deterministic and easy to unit-test.
 */
export class CallSession extends AggregateRoot<CallEvent> {
  private constructor(
    private state: CallSessionState,
    private failedVerifications: number,
    /** The state as stored; null for a call that was never saved. */
    private loadedState: CallSessionState | null,
  ) {
    super();
  }

  // ---------------------------------------------------------------- creation

  /** Logged-in wondr customer (identity comes from the wondr token). Spec rule #2. */
  static startAuthenticated(input: { customerId: number; deviceId: string; callReason: CallReason; context?: CallContext; now: Date }): CallSession {
    const contextDetail = formatCallContext(input.context);
    const call = new CallSession(
      {
        ...CallSession.blank(input.now),
        callerType: "AUTHENTICATED",
        customerId: input.customerId,
        deviceId: boundedText(input.deviceId, 64, "deviceId"),
        callReason: input.callReason,
        verificationStatus: "LOGGED_IN",
      },
      0,
      null,
    );
    call.emit("CREATED", CALLER, input.now, contextDetail);
    return call;
  }

  /**
   * Caller who cannot log in. Unverified until an agent verifies them; name and phone are optional. Spec §8, rule #3.
   * `uuid` is the id the guest token was issued for (one token, one call); omit it to generate one.
   */
  static startGuest(input: { uuid?: string; deviceId: string; guestName?: string | null; guestPhone?: string | null; callReason: CallReason; now: Date }): CallSession {
    const call = new CallSession(
      {
        ...CallSession.blank(input.now),
        ...(input.uuid === undefined ? {} : { uuid: CallUuid.of(input.uuid) }),
        callerType: "GUEST",
        customerId: null,
        deviceId: boundedText(input.deviceId, 64, "deviceId"),
        guestName: optionalBoundedText(input.guestName, 100, "guestName"),
        guestPhone: optionalBoundedText(input.guestPhone, 20, "guestPhone"),
        callReason: input.callReason,
        verificationStatus: "UNVERIFIED",
      },
      0,
      null,
    );
    call.emit("CREATED", CALLER, input.now);
    return call;
  }

  /** Rebuilds a stored call. Only the repository should call this. */
  static restore(state: CallSessionState, failedVerifications: number): CallSession {
    return new CallSession({ ...state }, failedVerifications, { ...state });
  }

  private static blank(now: Date): Omit<CallSessionState, "callerType" | "callReason" | "verificationStatus" | "deviceId"> {
    return {
      id: null,
      uuid: CallUuid.generate(now),
      customerId: null,
      guestName: null,
      guestPhone: null,
      verifiedBy: null,
      verifiedAt: null,
      agentId: null,
      status: "QUEUED",
      queuedAt: now,
      answeredAt: null,
      endedAt: null,
      durationSec: null,
      endedBy: null,
      agentNotes: null,
      candidateType: null,
      heldAt: null,
      transactionsViewedAt: null,
      transactionsConfirmedAt: null,
      locationLatitude: null,
      locationLongitude: null,
      locationAccuracy: null,
      locationCapturedAt: null,
      locationSharedAt: null,
    };
  }

  // ---------------------------------------------------------------- routing (dispatch)

  /** Offer the call to an agent (longest-idle AVAILABLE agent, chosen by dispatch). */
  ring(agentId: number, now: Date): void {
    this.moveTo("RINGING");
    this.state.agentId = agentId;
    this.emit("RINGING", SYSTEM, now, `agentId=${agentId}`);
  }

  /** Agent declines. Back to the queue; the agent's id stays only in the event trail. */
  reject(agentId: number, now: Date): void {
    this.assertCanMove("QUEUED");
    this.assertAssigned(agentId);
    this.moveTo("QUEUED");
    this.state.agentId = null;
    this.emit("REJECTED", agent(agentId), now);
  }

  /** Spec rule #11: RINGING too long. Returns the agent who missed it (to free them in staff). */
  ringTimeout(now: Date): number {
    const timedOutAgent = this.state.agentId!;
    this.moveTo("QUEUED");
    this.state.agentId = null;
    this.emit("RING_TIMEOUT", SYSTEM, now, `agentId=${timedOutAgent}`);
    return timedOutAgent;
  }

  /**
   * A supervisor or admin takes the ringing agent offline: the call goes back to the queue (queued_at kept).
   * The event reuses REJECTED with the forcing staff member as actor. Returns the agent who was ringing.
   */
  returnToQueue(by: Actor, now: Date, why: string): number {
    const ringingAgent = this.state.agentId;
    this.moveTo("QUEUED");
    this.state.agentId = null;
    this.emit("REJECTED", by, now, `${boundedText(why, 200, "why")};agentId=${ringingAgent}`);
    return ringingAgent!;
  }

  /** Spec rule #12: nobody picked it up in time. */
  markMissed(now: Date): void {
    this.moveTo("MISSED");
    this.finish("SYSTEM", now);
    this.emit("MISSED", SYSTEM, now);
  }

  // ---------------------------------------------------------------- conversation

  answer(agentId: number, now: Date): void {
    this.assertCanMove("ONGOING");
    this.assertAssigned(agentId);
    this.moveTo("ONGOING");
    this.state.answeredAt = now;
    this.emit("ANSWERED", agent(agentId), now);
  }

  /** Caller hangs up before an agent answers. Returns the ringing agent to free, if any. */
  cancelByCaller(now: Date): number | null {
    return this.cancel("CALLER", CALLER, now);
  }

  /** PRD §3.2: a supervisor removes a waiting or ringing call. Returns the ringing agent to free, if any. */
  cancelBySupervisor(supervisorId: number, now: Date): number | null {
    return this.cancel("SYSTEM", supervisor(supervisorId), now);
  }

  private cancel(endedBy: EndedBy, actor: Actor, now: Date): number | null {
    const ringingAgent = this.state.agentId;
    this.moveTo("CANCELLED");
    this.finish(endedBy, now);
    this.emit("CANCELLED", actor, now);
    return ringingAgent;
  }

  /** Check before pausing the SFU room so a disallowed request never touches media. */
  assertCanHold(agentId: number): void {
    this.assertOngoingWith(agentId);
    if (this.state.heldAt !== null) throw new CallAlreadyOnHold();
  }

  /** Check that this agent owns an ongoing call (used before idempotent resume). */
  assertCanResume(agentId: number): void {
    this.assertOngoingWith(agentId);
  }

  /** Put the caller on hold during an ONGOING call. Only the assigned agent may hold. */
  hold(agentId: number, now: Date): void {
    this.assertCanHold(agentId);
    this.state.heldAt = now;
    this.emit("HOLD_STARTED", agent(agentId), now);
  }

  /** Take the caller off hold. Records how many seconds the call stayed held. */
  resume(agentId: number, now: Date): void {
    this.assertOngoingWith(agentId);
    if (this.state.heldAt === null) throw new CallNotOnHold();
    const heldSec = Math.max(0, Math.round((now.getTime() - this.state.heldAt.getTime()) / 1000));
    this.state.heldAt = null;
    this.emit("HOLD_ENDED", agent(agentId), now, `heldSec=${heldSec}`);
  }

  endByCaller(now: Date): void {
    this.moveTo("ENDED");
    this.finish("CALLER", now);
    this.closeHoldOnEnd(CALLER, now);
    this.emit("ENDED", CALLER, now);
  }

  endByAgent(agentId: number, now: Date, notes?: string | null): void {
    this.assertCanMove("ENDED");
    this.assertAssigned(agentId);
    const validatedNotes = notes != null ? optionalBoundedText(notes, 1000, "agentNotes") : undefined;
    this.moveTo("ENDED");
    this.finish("AGENT", now);
    if (validatedNotes !== undefined) this.state.agentNotes = validatedNotes;
    this.closeHoldOnEnd(agent(agentId), now);
    this.emit("ENDED", agent(agentId), now);
  }

  /** Connection dropped and reconnect failed. */
  markFailed(now: Date, reason?: string): void {
    const validatedReason = optionalBoundedText(reason, 500, "reason");
    this.moveTo("FAILED");
    this.finish("SYSTEM", now);
    this.closeHoldOnEnd(SYSTEM, now);
    this.emit("FAILED", SYSTEM, now, validatedReason);
  }

  /** Agent notes can be written during the call or after it ended normally. */
  updateNotes(agentId: number, notes: string): void {
    this.assertAssigned(agentId);
    if (this.state.status !== "ONGOING" && this.state.status !== "ENDED") throw new CallNotOngoing();
    this.state.agentNotes = optionalBoundedText(notes, 1000, "agentNotes");
  }

  // ---------------------------------------------------------------- caller location

  /**
   * The caller says where they are, at any point before the call is over; a new share replaces the old one.
   * Only the first share is recorded, without coordinates: those live only on CALL_SESSION.
   * A phone clock that runs ahead is replaced by the server's time.
   */
  shareLocation(input: LocationInput, now: Date): void {
    if (!isActive(this.state.status)) throw new CallAlreadyEnded();
    const latitude = inRange(input.latitude, -90, 90, "latitude");
    const longitude = inRange(input.longitude, -180, 180, "longitude");
    const accuracy = input.accuracy === null ? null : inRange(input.accuracy, 0, MAX_LOCATION_ACCURACY, "accuracy");
    if (Number.isNaN(input.capturedAt.getTime())) throw new InvalidCallInput("capturedAt must be a date");

    const first = this.state.locationSharedAt === null;
    this.state.locationLatitude = round(latitude, 6);
    this.state.locationLongitude = round(longitude, 6);
    this.state.locationAccuracy = accuracy === null ? null : round(accuracy, 1);
    this.state.locationCapturedAt = input.capturedAt > now ? now : input.capturedAt;
    this.state.locationSharedAt = now;
    if (first) this.emit("LOCATION_SHARED", CALLER, now);
  }

  // ---------------------------------------------------------------- connection and consent events (ONGOING only)

  /**
   * The audio reached the SFU (or came back after a drop). The caller's latest candidate type wins; the
   * agent's is kept only while nothing is known yet, because the caller's network is the one that varies.
   */
  recordMediaConnected(side: CallSide, candidate: CandidateType, reconnected: boolean, now: Date): void {
    const actor = this.connectionActor(side);
    if (side === "CALLER" || this.state.candidateType === null) this.state.candidateType = candidate;
    this.emit(reconnected ? "MEDIA_RECONNECTED" : "MEDIA_CONNECTED", actor, now, `side=${side};candidate=${candidate}`);
  }

  recordMediaDisconnected(side: CallSide, now: Date): void {
    this.emit("MEDIA_DISCONNECTED", this.connectionActor(side), now, `side=${side}`);
  }

  recordSignalingDisconnected(side: CallSide, now: Date): void {
    this.emit("SIGNALING_DISCONNECTED", this.connectionActor(side), now, `side=${side}`);
  }

  recordSignalingReconnected(side: CallSide, now: Date): void {
    this.emit("SIGNALING_RECONNECTED", this.connectionActor(side), now, `side=${side}`);
  }

  /** The caller answered the recording prompt (PRD §4.4.B). Declining changes nothing else about the call. */
  recordRecordingConsent(decision: ConsentDecision, textVersion: string, now: Date): void {
    if (this.state.status !== "ONGOING") throw new CallNotOngoing();
    this.emit(decision === "GIVEN" ? "RECORDING_CONSENT_GIVEN" : "RECORDING_CONSENT_DECLINED", CALLER, now, `textVersion=${boundedText(textVersion, 20, "textVersion")}`);
  }

  /** The SFU began recording this call (the caller gave consent). Only while the call is ongoing. */
  recordRecordingStarted(now: Date): void {
    if (this.state.status !== "ONGOING") throw new CallNotOngoing();
    this.emit("RECORDING_STARTED", SYSTEM, now);
  }

  /**
   * The recording ended: STORED (saved), EMPTY (no audio) or FAILED. Allowed in every status, because the file
   * arrives after the call ended. `detail` is cut to fit CALL_EVENT.detail.
   */
  recordRecordingStopped(result: "STORED" | "FAILED" | "EMPTY", detail: string | null, now: Date): void {
    const text = detail?.trim().slice(0, 200);
    this.emit("RECORDING_STOPPED", SYSTEM, now, text ? `result=${result};${text}` : `result=${result}`);
  }

  /**
   * Staff write a ticket about a conversation only for a known customer, so the ticket always names one: once the call
   * was answered, the caller must be LOGGED_IN or VERIFIED. A call nobody answered (a callback) had nobody to verify.
   */
  assertCanCreateStaffTicket(): void {
    if (this.state.answeredAt === null) return;
    const v = this.state.verificationStatus;
    if ((v !== "LOGGED_IN" && v !== "VERIFIED") || this.state.customerId === null) {
      throw new CallerNotVerified("Verify the caller before creating a ticket for this call");
    }
  }

  /** A follow-up ticket was created for this call. Allowed in every status: agents also write tickets during wrap-up. */
  recordTicketCreated(by: Actor, ticketNumber: string, now: Date): void {
    this.emit("TICKET_CREATED", by, now, `ticket=${boundedText(ticketNumber, 30, "ticketNumber")}`);
  }

  private connectionActor(side: CallSide): Actor {
    if (this.state.status !== "ONGOING") throw new CallNotOngoing();
    if (side === "CALLER") return CALLER;
    if (this.state.agentId === null) throw new AgentNotAssigned();
    return agent(this.state.agentId);
  }

  // ---------------------------------------------------------------- verification (guest only)

  /** Call before asking core banking, so a disallowed attempt never reaches it. */
  assertCanVerify(agentId: number): void {
    this.assertOngoingWith(agentId);
    switch (this.state.verificationStatus) {
      case "UNVERIFIED":
        return;
      case "FAILED":
        throw new VerificationLimitReached();
      default:
        throw new VerificationNotRequired(); // LOGGED_IN or already VERIFIED
    }
  }

  /** Core banking said the answers match. Links the call to the customer. Spec §8 step 4. */
  recordVerificationSuccess(agentId: number, customerId: number, now: Date): void {
    this.assertCanVerify(agentId);
    this.state.verificationStatus = "VERIFIED";
    this.state.verifiedBy = agentId;
    this.state.verifiedAt = now;
    this.state.customerId = customerId;
    this.emit("VERIFIED", agent(agentId), now);
  }

  /** Core banking said no match. The 3rd failure locks verification. Spec rule #6. */
  recordVerificationFailure(agentId: number, now: Date): void {
    this.assertCanVerify(agentId);
    this.failVerification(agentId, "IDENTITY", now);
  }

  // ---------------------------------------------------------------- transaction check (verified guest only)

  /** Call before asking core banking, so a disallowed lookup never reaches it. */
  assertCanCheckTransactions(agentId: number): void {
    this.assertOngoingWith(agentId);
    switch (this.state.verificationStatus) {
      case "VERIFIED":
        if (this.transactionCheckPassed) throw new VerificationNotRequired();
        return;
      case "UNVERIFIED":
        throw new CallerNotVerified("Verify the caller before checking their transactions");
      case "FAILED":
        throw new VerificationLimitReached();
      default:
        throw new VerificationNotRequired(); // LOGGED_IN
    }
  }

  /** The account or card is the caller's, so the agent may see the list. Only how it was found and its size are recorded. */
  recordTransactionsViewed(agentId: number, view: { via: TransactionLookupVia; count: number }, now: Date): void {
    this.assertCanCheckTransactions(agentId);
    this.state.transactionsViewedAt = now;
    this.emit("TRANSACTIONS_VIEWED", agent(agentId), now, `via=${view.via};count=${view.count}`);
  }

  /** The account or card is not the caller's. */
  recordTransactionLookupFailure(agentId: number, now: Date): void {
    this.assertCanCheckTransactions(agentId);
    this.failVerification(agentId, "LOOKUP", now);
  }

  /** The agent's decision about the list on screen. "Doesn't match" needs a new lookup before the next decision. */
  recordTransactionDecision(agentId: number, confirmed: boolean, now: Date): void {
    this.assertCanCheckTransactions(agentId);
    if (this.state.transactionsViewedAt === null) throw new TransactionsNotViewed();
    if (!confirmed) return this.failVerification(agentId, "TRANSACTIONS", now);
    this.state.transactionsConfirmedAt = now;
    this.emit("TRANSACTIONS_CONFIRMED", agent(agentId), now);
  }

  /** One failed attempt. Every step shares the limit of the call, and a list on screen no longer counts. */
  private failVerification(agentId: number, step: VerificationStep, now: Date): void {
    this.failedVerifications += 1;
    this.state.transactionsViewedAt = null;
    this.emit("VERIFICATION_FAILED", agent(agentId), now, `attempt ${this.failedVerifications} of ${MAX_VERIFICATION_ATTEMPTS};step=${step}`);
    if (this.failedVerifications >= MAX_VERIFICATION_ATTEMPTS) this.state.verificationStatus = "FAILED";
  }

  // ---------------------------------------------------------------- protective actions

  /**
   * Spec rules #7 and #9: card/fraud actions need a LOGGED_IN caller, or a VERIFIED one who passed the transaction
   * check, during the call, by the assigned agent. Call before contacting core banking.
   */
  assertCanPerform(agentId: number, _action: ProtectiveAction): void {
    this.assertOngoingWith(agentId);
    const v = this.state.verificationStatus;
    if (v !== "LOGGED_IN" && v !== "VERIFIED") throw new CallerNotVerified();
    if (v === "VERIFIED" && !this.transactionCheckPassed) throw new TransactionCheckRequired();
    // Every ProtectiveAction is allowed for a verified guest. Non-protective actions (unblock card,
    // change phone, transactions) must NOT be added to ProtectiveAction: they need LOGGED_IN.
  }

  /**
   * Record a block that core banking already confirmed (PRD §5.2.D): `last4=1234;reason=LOST;core_ref=BLK-…`.
   * Only the last four digits of the card are ever stored.
   */
  recordCardBlocked(agentId: number, block: { last4: string; reason: string; blockRef: string }, now: Date): void {
    this.assertCanPerform(agentId, "BLOCK_CARD");
    if (!/^\d{4}$/.test(block.last4)) throw new InvalidCallInput("last4 must be exactly 4 digits");
    const reason = boundedText(block.reason, 20, "reason");
    const blockRef = boundedText(block.blockRef, 60, "blockRef");
    this.emit("CARD_BLOCKED", agent(agentId), now, `last4=${block.last4};reason=${reason};core_ref=${blockRef}`);
  }

  recordFraudReported(agentId: number, summary: string, now: Date): void {
    this.assertCanPerform(agentId, "REPORT_FRAUD");
    this.emit("FRAUD_REPORTED", agent(agentId), now, boundedText(summary, 500, "summary"));
  }

  // ---------------------------------------------------------------- read access

  get id(): number | null {
    return this.state.id;
  }
  get uuid(): CallUuid {
    return this.state.uuid;
  }
  get status(): CallStatus {
    return this.state.status;
  }
  get verificationStatus(): VerificationStatus {
    return this.state.verificationStatus;
  }
  get agentId(): number | null {
    return this.state.agentId;
  }
  get customerId(): number | null {
    return this.state.customerId;
  }
  get callerType(): CallerType {
    return this.state.callerType;
  }
  get deviceId(): string {
    return this.state.deviceId;
  }
  get callReason(): CallReason {
    return this.state.callReason;
  }
  get failedVerificationCount(): number {
    return this.failedVerifications;
  }
  /** The agent confirmed the caller's recent transactions. Always false for a logged-in caller, who needs no check. */
  get transactionCheckPassed(): boolean {
    return this.state.transactionsConfirmedAt !== null;
  }
  get candidateType(): CandidateType | null {
    return this.state.candidateType;
  }
  get isOnHold(): boolean {
    return this.state.heldAt !== null;
  }
  get heldAt(): Date | null {
    return this.state.heldAt;
  }
  /** The last shared position, or null. Deliberately not part of CallSessionSummary. */
  get location(): CallerLocation | null {
    const s = this.state;
    if (s.locationSharedAt === null) return null;
    return {
      latitude: s.locationLatitude!,
      longitude: s.locationLongitude!,
      accuracy: s.locationAccuracy,
      capturedAt: s.locationCapturedAt!,
      sharedAt: s.locationSharedAt,
    };
  }
  /** The CALL_EVENT rows that save() will write, without taking them. */
  pendingEvents(): readonly CallEvent[] {
    return this.peek();
  }

  /** Copy of the full state, for the repository and response mappers. */
  snapshot(): Readonly<CallSessionState> {
    return { ...this.state };
  }

  /** null for a new call (INSERT); otherwise the values the UPDATE must still match. */
  get loadedVersion(): LoadedVersion | null {
    const l = this.loadedState;
    return l && { status: l.status, verificationStatus: l.verificationStatus, agentId: l.agentId, heldAt: l.heldAt };
  }

  /**
   * Columns that differ from what was loaded. The repository updates only these, so two requests that touch
   * different columns (agent notes vs a media event) do not overwrite each other with stale values.
   */
  changedColumns(): CallColumn[] {
    const before = this.loadedState;
    if (before === null) return [];
    const after = this.state;
    const columns: CallColumn[] = [];
    for (const key of Object.keys(after) as (keyof CallSessionState)[]) {
      if (key === "id" || key === "uuid" || key === "callerType" || key === "deviceId" || key === "callReason" || key === "queuedAt") continue;
      if (!sameValue(before[key], after[key])) columns.push(key);
    }
    // A position is one value: writing only what differs would mix it with a share saved since this one loaded.
    if (columns.some((column) => LOCATION_COLUMNS.includes(column))) {
      columns.push(...LOCATION_COLUMNS.filter((column) => !columns.includes(column)));
    }
    return columns;
  }

  /** Repository calls this after a successful save. */
  markSaved(id: number): void {
    this.state.id = id;
    this.loadedState = { ...this.state };
  }

  // ---------------------------------------------------------------- helpers

  /** Status is checked before "is this your call", so the error says what is actually wrong. */
  private assertCanMove(next: CallStatus): void {
    if (!canTransition(this.state.status, next)) {
      throw new InvalidCallTransition(this.state.status, next);
    }
  }

  private moveTo(next: CallStatus): void {
    this.assertCanMove(next);
    this.state.status = next;
  }

  private finish(by: EndedBy, now: Date): void {
    this.state.endedAt = now;
    this.state.endedBy = by;
    if (this.state.answeredAt) {
      this.state.durationSec = Math.max(0, Math.round((now.getTime() - this.state.answeredAt.getTime()) / 1000));
    }
  }

  /** Closes an open hold before a final status event, keeping ck_call_session_held satisfied. */
  private closeHoldOnEnd(actor: Actor, now: Date): void {
    if (this.state.heldAt === null) return;
    const heldSec = Math.max(0, Math.round((now.getTime() - this.state.heldAt.getTime()) / 1000));
    this.state.heldAt = null;
    this.emit("HOLD_ENDED", actor, now, `heldSec=${heldSec};reason=CALL_ENDED`);
  }

  private assertAssigned(agentId: number): void {
    if (this.state.agentId !== agentId) throw new AgentNotAssigned();
  }

  private assertOngoingWith(agentId: number): void {
    if (this.state.status !== "ONGOING") throw new CallNotOngoing();
    this.assertAssigned(agentId);
  }

  private emit(type: CallEventType, actor: Actor, now: Date, detail: string | null = null): void {
    this.record({ type, actor, detail, occurredAt: now });
  }
}

// =============================================================================
// Plain read shape (what repository read queries and use cases return, never the entity)
// =============================================================================

export type CallSessionSummary = {
  id: number;
  uuid: string;
  callerType: CallerType;
  customerId: number | null;
  deviceId: string;
  guestName: string | null;
  guestPhone: string | null;
  callReason: CallReason;
  verificationStatus: VerificationStatus;
  failedVerifications: number;
  /** A VERIFIED guest needs it for card and fraud actions; a logged-in caller does not. */
  transactionCheckPassed: boolean;
  verifiedBy: number | null;
  verifiedAt: Date | null;
  agentId: number | null;
  status: CallStatus;
  queuedAt: Date;
  answeredAt: Date | null;
  endedAt: Date | null;
  durationSec: number | null;
  endedBy: EndedBy | null;
  agentNotes: string | null;
  candidateType: CandidateType | null;
  heldAt: Date | null;
};

export function toCallSessionSummary(call: CallSession): CallSessionSummary {
  const s = call.snapshot();
  return {
    id: s.id!,
    uuid: s.uuid.value,
    callerType: s.callerType,
    customerId: s.customerId,
    deviceId: s.deviceId,
    guestName: s.guestName,
    guestPhone: s.guestPhone,
    callReason: s.callReason,
    verificationStatus: s.verificationStatus,
    failedVerifications: call.failedVerificationCount,
    transactionCheckPassed: call.transactionCheckPassed,
    verifiedBy: s.verifiedBy,
    verifiedAt: s.verifiedAt,
    agentId: s.agentId,
    status: s.status,
    queuedAt: s.queuedAt,
    answeredAt: s.answeredAt,
    endedAt: s.endedAt,
    durationSec: s.durationSec,
    endedBy: s.endedBy,
    agentNotes: s.agentNotes,
    candidateType: s.candidateType,
    heldAt: s.heldAt,
  };
}

