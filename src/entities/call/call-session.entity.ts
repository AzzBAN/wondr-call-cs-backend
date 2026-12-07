import { AggregateRoot } from "../aggregate-root";
import { AgentNotAssigned, CallerNotVerified, CallNotOngoing, InvalidCallInput, InvalidCallTransition, VerificationLimitReached, VerificationNotRequired } from "./call.errors";
import { agent, CALLER, SYSTEM, type Actor, type CallEvent, type CallEventType } from "./call-session.events";

// =============================================================================
// Value objects
// =============================================================================

// Every value list below must match the CHECK constraints in db/01-ddl.sql exactly.

export const CALLER_TYPES = ["AUTHENTICATED", "GUEST"] as const;
export type CallerType = (typeof CALLER_TYPES)[number];

export const CALL_REASONS = ["GENERAL", "LOGIN_ISSUE", "BLOCK_CARD", "FRAUD_REPORT"] as const;
export type CallReason = (typeof CALL_REASONS)[number];

/** Spec rule #13: these reasons jump the queue. */
export function isPriorityReason(reason: CallReason): boolean {
  return reason === "BLOCK_CARD" || reason === "FRAUD_REPORT";
}

export const VERIFICATION_STATUSES = ["LOGGED_IN", "UNVERIFIED", "VERIFIED", "FAILED"] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export const ENDED_BY = ["CALLER", "AGENT", "SYSTEM"] as const;
export type EndedBy = (typeof ENDED_BY)[number];

/** Spec rule #6: after this many failed verifications the call's verification becomes FAILED. */
export const MAX_VERIFICATION_ATTEMPTS = 3;

/** Protective actions a verified guest may trigger (spec rule #9). */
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
};

/** What the row looked like when loaded; save() uses it for the conditional UPDATE. */
export type LoadedVersion = { status: CallStatus; verificationStatus: VerificationStatus };

/**
 * Aggregate root for one call: CALL_SESSION plus its CALL_EVENT audit trail.
 * Every state change goes through a method here, which enforces the rule and records an event.
 * Times are passed in (`now`) so the rules are deterministic and easy to unit-test.
 */
export class CallSession extends AggregateRoot<CallEvent> {
  private constructor(
    private state: CallSessionState,
    private failedVerifications: number,
    private loaded: LoadedVersion | null,
  ) {
    super();
  }

  // ---------------------------------------------------------------- creation

  /** Logged-in wondr customer (identity comes from the wondr token). Spec rule #2. */
  static startAuthenticated(input: { customerId: number; deviceId: string; callReason: CallReason; now: Date }): CallSession {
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
    call.emit("CREATED", CALLER, input.now);
    return call;
  }

  /** Caller who cannot log in. Unverified until an agent verifies them. Spec §8, rule #3. */
  static startGuest(input: { deviceId: string; guestName: string; guestPhone?: string | null; callReason: CallReason; now: Date }): CallSession {
    const call = new CallSession(
      {
        ...CallSession.blank(input.now),
        callerType: "GUEST",
        customerId: null,
        deviceId: boundedText(input.deviceId, 64, "deviceId"),
        guestName: boundedText(input.guestName, 100, "guestName"),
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
    return new CallSession({ ...state }, failedVerifications, { status: state.status, verificationStatus: state.verificationStatus });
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
    const ringingAgent = this.state.agentId;
    this.moveTo("CANCELLED");
    this.finish("CALLER", now);
    this.emit("CANCELLED", CALLER, now);
    return ringingAgent;
  }

  endByCaller(now: Date): void {
    this.moveTo("ENDED");
    this.finish("CALLER", now);
    this.emit("ENDED", CALLER, now);
  }

  endByAgent(agentId: number, now: Date, notes?: string | null): void {
    this.assertCanMove("ENDED");
    this.assertAssigned(agentId);
    this.moveTo("ENDED");
    this.finish("AGENT", now);
    if (notes != null) this.state.agentNotes = optionalBoundedText(notes, 1000, "agentNotes");
    this.emit("ENDED", agent(agentId), now);
  }

  /** Connection dropped and reconnect failed. */
  markFailed(now: Date, reason?: string): void {
    this.moveTo("FAILED");
    this.finish("SYSTEM", now);
    this.emit("FAILED", SYSTEM, now, optionalBoundedText(reason, 500, "reason"));
  }

  /** Agent notes can be written during the call or after it ended normally. */
  updateNotes(agentId: number, notes: string): void {
    this.assertAssigned(agentId);
    if (this.state.status !== "ONGOING" && this.state.status !== "ENDED") throw new CallNotOngoing();
    this.state.agentNotes = optionalBoundedText(notes, 1000, "agentNotes");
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
    this.failedVerifications += 1;
    this.emit("VERIFICATION_FAILED", agent(agentId), now, `attempt ${this.failedVerifications} of ${MAX_VERIFICATION_ATTEMPTS}`);
    if (this.failedVerifications >= MAX_VERIFICATION_ATTEMPTS) {
      this.state.verificationStatus = "FAILED";
    }
  }

  // ---------------------------------------------------------------- protective actions

  /**
   * Spec rules #7 and #9: card/fraud actions need a LOGGED_IN or VERIFIED caller, during the call,
   * by the assigned agent. Call before contacting core banking.
   */
  assertCanPerform(agentId: number, _action: ProtectiveAction): void {
    this.assertOngoingWith(agentId);
    const v = this.state.verificationStatus;
    if (v !== "LOGGED_IN" && v !== "VERIFIED") throw new CallerNotVerified();
    // Every ProtectiveAction is allowed for a verified guest. Non-protective actions (unblock card,
    // change phone, transactions) must NOT be added to ProtectiveAction: they need LOGGED_IN.
  }

  /** Record a block that core banking already confirmed. `blockRef` comes from core banking. */
  recordCardBlocked(agentId: number, cardId: number, blockRef: string, now: Date): void {
    this.assertCanPerform(agentId, "BLOCK_CARD");
    this.emit("CARD_BLOCKED", agent(agentId), now, `cardId=${cardId} blockRef=${blockRef}`);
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

  /** Copy of the full state, for the repository and response mappers. */
  snapshot(): Readonly<CallSessionState> {
    return { ...this.state };
  }

  /** null for a new call (INSERT); otherwise the values the UPDATE must still match. */
  get loadedVersion(): LoadedVersion | null {
    return this.loaded;
  }

  /** Repository calls this after a successful save. */
  markSaved(id: number): void {
    this.state.id = id;
    this.loaded = { status: this.state.status, verificationStatus: this.state.verificationStatus };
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
  };
}
