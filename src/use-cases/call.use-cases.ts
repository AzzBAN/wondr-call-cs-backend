import type { ActiveCallRef, CallSessionRepository, ListCallSessionsParams, StaffCallSummary } from "../repositories/call-sessions.repo";

export type { StaffCallSummary } from "../repositories/call-sessions.repo";
import type { CustomerRepository } from "../repositories/customers.repo";
import type { StaffRepository } from "../repositories/staff.repo";
import type { Transaction, Tx } from "../repositories/types";
import {
  CallSession,
  CallUuid,
  isPriorityReason,
  MAX_VERIFICATION_ATTEMPTS,
  parseCallContext,
  toCallSessionSummary,
  type CallContext,
  type CallerLocation,
  type CallReason,
  type CallSessionSummary,
  type CallSide,
  type CallStatus,
  type CandidateType,
  type LocationInput,
  type ProtectiveAction,
  type VerificationStatus,
} from "../entities/call/call-session.entity";
import { AgentNotAssigned, CallAlreadyOnHold } from "../entities/call/call.errors";
import { staffActor, type CallEventView } from "../entities/call/call-session.events";
import { Cif, type CustomerSummary } from "../entities/customer/customer.entity";
import { toStaffSummary, type CallRelease, type StaffSummary } from "../entities/staff/staff.entity";
import type { CardBlockReason, CardSummary, CoreBankingClient, TransactionLookupKey, TransactionSummary } from "../gateways/core-banking/core-banking.client";
import type { MediaServerClient } from "../gateways/media-server/media-server.client";
import { AppError, badRequest, conflict, notFound, upstreamError } from "../shared/app-error";
import { logger } from "../shared/logger";
import type { Page } from "../shared/page";
import type { AgentPresence } from "../shared/agent-presence";
import type { AppEventBus } from "./app-events";
import type { CustomerUseCases } from "./customer.use-cases";
import { isConflictError, isUniqueViolation, makeUnitOfWork, saveCall, saveStaff, type Unit } from "./unit-of-work";

// =============================================================================
// Types: what the call use cases take and return
// =============================================================================

/** A logged-in wondr customer, from a validated wondr token. */
export type CustomerIdentity = {
  type: "AUTHENTICATED";
  cif: string;
  wondrUserId: string | null;
  fullName: string;
  phone: string | null;
  deviceId: string;
};

/**
 * Someone who cannot log in, from a guest token. The token is good for exactly one call: it carries the
 * `callUuid` that call will get, so a second call fails and no other guest can own it. Name and phone are optional,
 * unverified input (spec §17) until the call is VERIFIED.
 */
export type GuestIdentity = { type: "GUEST"; callUuid: string; deviceId: string; guestName: string | null; guestPhone: string | null };

/** The caller of one call, from its call token. Outlives the 15-minute guest token; can act on that call only. */
export type CallTokenIdentity = { type: "CALL_TOKEN"; callUuid: string; deviceId: string };

/** Who may place a call. */
export type StartingCaller = CustomerIdentity | GuestIdentity;

/** Who is calling, as established by a policy (policies/), never from the body. */
export type CallerIdentity = StartingCaller | CallTokenIdentity;

/** A caller acting on their own call (identity from a policy, never from the body). */
export type CallerCallInput = { caller: CallerIdentity; uuid: string };

/** A staff member acting on a call (`agentId` from a policy, never from the body). */
export type AgentCallInput = { agentId: number; uuid: string };

/** Answers the caller gave; forwarded to core banking, never stored or logged (spec §17). */
export type VerificationAnswers = {
  phone: string;
  birthDate: string; // YYYY-MM-DD
  motherMaidenName: string;
};

/** "You are number 3 in the queue". `position` is null once the call left the queue. */
export type QueuePosition = { status: CallStatus; position: number | null };

export type VerificationOutcome = {
  match: boolean;
  verificationStatus: VerificationStatus;
  attemptsLeft: number;
  customer: CustomerSummary | null;
};

/** `transactions` is null without a match. They are for the agent's screen only, never stored or logged. */
export type TransactionCheckOutcome = {
  match: boolean;
  verificationStatus: VerificationStatus;
  attemptsLeft: number;
  transactions: TransactionSummary[] | null;
};

export type TransactionDecisionOutcome = { transactionCheckPassed: boolean; verificationStatus: VerificationStatus; attemptsLeft: number };

export type CardBlocked = { cardId: number; blockRef: string; blockedAt: Date };

/** POST /api/calls. `context` is for logged-in customers only (PRD §7.2); a guest sending it is a 400. */
export type StartCallInput = { caller: StartingCaller; callReason: CallReason; context?: CallContext };

/** A staff member who is not the agent on the call (supervisor, admin). */
export type StaffActorInput = { staffId: number };

/** Supervisor/admin force-offline of an agent (PRD §5.3.4). */
export type ForceAgentOfflineInput = {
  actor: { staffId: number; role: "SUPERVISOR" | "ADMIN" };
  agentId: number;
  /** Needed to take an agent off an ONGOING call: the call then ends as FAILED. */
  endActiveCall: boolean;
};

/** A signaling/media fact about one side of an ONGOING call. */
export type CallSideInput = { uuid: string; role: CallSide };

/** What the agent's screen-pop needs when a call rings (PRD §5.2.B). Open tickets are not included. */
export type IncomingCall = {
  call: StaffCallSummary;
  /** Transaction hint the app sent (PRD §7.2); empty when none. */
  context: CallContext;
  /** BLOCK_CARD and FRAUD_REPORT calls jump the queue (rule #13). */
  priority: boolean;
  /** Known customer (logged-in or verified); null for an unverified guest. */
  customer: { cif: string; fullName: string; phone: string | null } | null;
};

/** One QUEUED call and its place in line, in dispatch order. */
export type QueuePositionEntry = { uuid: string; position: number };

/** An ONGOING call whose audio connected at least once, for recovery after a backend restart. */
export type OngoingMediaCall = { uuid: string; agentId: number };

export interface CallUseCases {
  // ---- caller (wondr app)
  /**
   * POST /api/calls: queues a new call. Authenticated callers are upserted into CUSTOMER first (spec §5).
   * A guest's call gets `caller.callUuid` as its id; reusing it is a 409. When the caller already has an active
   * call the 409 carries `details: { activeCallUuid }`, but only if that call is the same caller on the same
   * device (so the app can rejoin); never otherwise.
   */
  startCall(input: StartCallInput): Promise<CallSessionSummary>;
  /** The caller's place in the queue; null once the call left the queue. */
  getQueuePosition(input: CallerCallInput): Promise<QueuePosition>;
  /** The caller's own call after the ownership check (someone else's call is a 404). */
  getCallerCall(input: CallerCallInput): Promise<CallSessionSummary>;
  /** Caller hangs up before an agent answered. */
  cancelCall(input: CallerCallInput): Promise<CallSessionSummary>;
  /** Caller hangs up during the conversation. */
  hangUpCall(input: CallerCallInput): Promise<CallSessionSummary>;
  /** The caller sends where they are; a later share overwrites it. Refused once the call is over. */
  shareLocation(input: CallerCallInput & { location: LocationInput }): Promise<{ sharedAt: Date }>;

  // ---- agent (dashboard)
  /** The ringing agent picks up. */
  answerCall(input: AgentCallInput): Promise<StaffCallSummary>;
  /** The ringing agent declines; the call goes back to the queue. */
  rejectCall(input: AgentCallInput): Promise<StaffCallSummary>;
  /** The agent ends the conversation, optionally writing notes. The agent goes to WRAP_UP. */
  endCall(input: AgentCallInput & { notes?: string }): Promise<StaffCallSummary>;
  /** Pauses both SFU consumers first (privacy first), then marks the call held and emits HOLD_STARTED. */
  holdCall(input: AgentCallInput): Promise<StaffCallSummary>;
  /** Commits HOLD_ENDED first (idempotent if already resumed), then resumes the SFU room. */
  resumeCall(input: AgentCallInput): Promise<StaffCallSummary>;
  /** Agent notes, during the call or after it ended normally. */
  updateCallNotes(input: AgentCallInput & { notes: string }): Promise<StaffCallSummary>;
  /**
   * Guest verification (spec §8 steps 3-5). The answers go to core banking only; they are never
   * stored, logged or put in an event.
   */
  verifyCaller(input: AgentCallInput & { answers: VerificationAnswers }): Promise<VerificationOutcome>;
  /**
   * Transaction check, step 1 (verified guest, before card and fraud actions): find the caller's account by its
   * number or a card's last 4 digits. The view is recorded before the list is returned; no match uses one attempt.
   */
  checkTransactions(input: AgentCallInput & { key: TransactionLookupKey }): Promise<TransactionCheckOutcome>;
  /** Transaction check, step 2: the caller knew the transactions (`confirmed`), or did not, which uses one attempt. */
  decideTransactionCheck(input: AgentCallInput & { confirmed: boolean }): Promise<TransactionDecisionOutcome>;
  /** Cards of the caller's CIF, for the agent to pick one to block. */
  listCallerCards(input: AgentCallInput): Promise<CardSummary[]>;
  /**
   * Spec §10: looks the card up first (unknown 404, already BLOCKED 409), blocks it in core banking outside the
   * transaction, then records CARD_BLOCKED (`last4=…;reason=…;core_ref=…`) and publishes CARD_BLOCKED.
   * If recording fails the block still stands and is traceable via CB_CARD.source_ref = call uuid.
   */
  blockCard(input: AgentCallInput & { cardId: number; reason: CardBlockReason }): Promise<CardBlocked>;
  /** Records a fraud report (FRAUD_REPORTED event) for a logged-in caller, or a verified guest who passed the transaction check. */
  reportFraud(input: AgentCallInput & { summary: string }): Promise<StaffCallSummary>;

  // ---- supervisor / admin
  /** PRD §3.2: QUEUED or RINGING call -> CANCELLED by SYSTEM, event actor SUPERVISOR. A ringing agent is freed. */
  cancelCallAsSupervisor(input: StaffActorInput & { uuid: string }): Promise<StaffCallSummary>;
  /**
   * PRD §5.3.4, one transaction. No active call: the agent goes OFFLINE (BUSY included). Ringing call: back to
   * the queue, agent OFFLINE. Ongoing call: 409 unless `endActiveCall`, then the call is FAILED and the agent
   * OFFLINE. Unknown agent 404, not an agent 409. Returns the agent after the change.
   */
  forceAgentOffline(input: ForceAgentOfflineInput): Promise<StaffSummary>;

  // ---- staff reads
  /** GET /api/calls: paged list for the staff dashboard, newest first. */
  listCalls(params: ListCallSessionsParams): Promise<Page<StaffCallSummary>>;
  /** One call for the staff dashboard. Throws 404 when unknown. */
  getCall(input: { uuid: string }): Promise<StaffCallSummary>;
  /** Audit trail of one call, oldest first. Throws 404 when the call is unknown. */
  listCallEvents(input: { uuid: string }): Promise<CallEventView[]>;

  // ---- internal: used by signaling, the sweep and the app wiring (not HTTP routes)
  /** Screen-pop data for a ringing call. 404 when unknown. */
  getIncomingCall(input: { uuid: string }): Promise<IncomingCall>;
  /** The caller's last shared position, or null. Only signaling may show it, to the call's agent. */
  getCallerLocation(input: { uuid: string }): Promise<CallerLocation | null>;
  /** Every QUEUED call with its position, in dispatch order (one query). */
  listQueuePositions(): Promise<QueuePositionEntry[]>;
  /** ONGOING calls that have a candidate type (audio connected before), for restart recovery. */
  listOngoingWithMedia(): Promise<OngoingMediaCall[]>;
  /**
   * ONGOING -> FAILED by SYSTEM (connection lost for good); the agent is released. A call that is not ONGOING
   * (or unknown) is not an error: returns null.
   */
  failCall(input: { uuid: string; reason: string }): Promise<CallSessionSummary | null>;
  /**
   * Connection events (PRD §4.4.C). Recorded for ONGOING calls only; for any other call they are ignored.
   * The actor is the caller, or the call's agent. Returns whether an event was recorded.
   */
  recordMediaConnected(input: CallSideInput & { candidateType: CandidateType; reconnected: boolean }): Promise<boolean>;
  recordMediaDisconnected(input: CallSideInput): Promise<boolean>;
  recordSignalingDisconnected(input: CallSideInput): Promise<boolean>;
  recordSignalingReconnected(input: CallSideInput): Promise<boolean>;

  // ---- internal dispatch & background sweeps
  /**
   * Pairs the highest-priority oldest QUEUED call with the longest-idle AVAILABLE agent in one transaction. An agent
   * is not offered a call they rejected less than `rejectCooldownMs` ago; such a call waits for another agent.
   */
  dispatchNextCall(): Promise<CallSessionSummary | null>;
  /** Returns RINGING calls older than `ringTimeoutMs` to QUEUED (queued_at kept) and sends their agents AWAY. */
  timeOutRingingCalls(): Promise<number>;
  /** Marks QUEUED calls MISSED after `missedEmergencyMs` (BLOCK_CARD, FRAUD_REPORT) or `missedStandardMs`. */
  markMissedCalls(): Promise<number>;
  /** Emits HOLD_REMINDER for ONGOING calls held for at least `holdRemindMs` (repeated every `holdRemindMs`). No DB write. */
  remindHeldCalls(): Promise<number>;
}

export type CallUseCaseDeps = {
  callSessionRepository: CallSessionRepository;
  customerRepository: CustomerRepository;
  staffRepository: StaffRepository;
  coreBanking: CoreBankingClient;
  mediaServer?: Pick<MediaServerClient, "holdRoom" | "resumeRoom">;
  upsertCustomer: CustomerUseCases["upsertCustomer"];
  transaction: Transaction;
  clock: () => Date;
  /** After-commit announcements: one CALL_CHANGED per CALL_EVENT, one AGENT_CHANGED per availability change. */
  bus: AppEventBus;
  /** Which agents have a browser connected: an agent without one is released OFFLINE. */
  presence: Pick<AgentPresence, "isGone">;
  ringTimeoutMs?: number;
  missedEmergencyMs?: number;
  missedStandardMs?: number;
  /** How long a call an agent rejected is not offered back to that agent (0 = offer again at once). */
  rejectCooldownMs?: number;
  /** Repeat interval for agent hold reminders (ms). */
  holdRemindMs?: number;
};

const MAX_DISPATCH_ATTEMPTS = 3;
const MAX_CONFLICT_RETRIES = 3;
const DEFAULT_RING_TIMEOUT_MS = 30_000;
const DEFAULT_MISSED_EMERGENCY_MS = 180_000;
const DEFAULT_MISSED_STANDARD_MS = 300_000;
const DEFAULT_REJECT_COOLDOWN_MS = 30_000;
const DEFAULT_HOLD_REMIND_MS = 60_000;
const MAX_FAILURE_REASON = 500;

// =============================================================================
// Use cases
// =============================================================================

/**
 * Each write opens its own transaction (load → entity method → save) through the unit of work, which
 * announces the result on the bus only after the commit. Verification and card actions call core banking
 * OUTSIDE the DB transaction (spec §10): check in one transaction (readCall), call core banking, then record
 * the result in a second one (changeCall).
 *
 * Lock order (deadlock-free): whenever one transaction changes both an agent and a call, it saves the agent
 * (STAFF_USER/AGENT rows) first and the call (CALL_SESSION row) last. Every path here does: releaseAgent runs
 * before saveCall, dispatch and forceAgentOffline save the agent first. Loading takes no lock.
 */
export function makeCallUseCases({
  callSessionRepository,
  customerRepository,
  staffRepository,
  coreBanking,
  mediaServer,
  upsertCustomer,
  transaction,
  clock,
  bus,
  presence,
  ringTimeoutMs = DEFAULT_RING_TIMEOUT_MS,
  missedEmergencyMs = DEFAULT_MISSED_EMERGENCY_MS,
  missedStandardMs = DEFAULT_MISSED_STANDARD_MS,
  rejectCooldownMs = DEFAULT_REJECT_COOLDOWN_MS,
  holdRemindMs = DEFAULT_HOLD_REMIND_MS,
}: CallUseCaseDeps): CallUseCases {
  const unitOfWork = makeUnitOfWork({ transaction, bus, dispatch: () => useCases.dispatchNextCall() });

  /** Calls with a verification step in progress (one process, PRD stage 1). See oneAttemptAtATime. */
  const verifying = new Set<string>();
  /** Tracks when each held call was last reminded so reminders repeat every `holdRemindMs`, not every sweep tick. */
  const lastHoldReminder = new Map<string, { heldAtMs: number; remindedAtMs: number }>();

  /** Map SFU unavailability to 502 UPSTREAM_ERROR for REST hold/resume endpoints; NOT_FOUND means no room exists yet. */
  async function callSfuHoldOp(op: () => Promise<void>): Promise<boolean> {
    if (!mediaServer) return false;
    try {
      await op();
      return true;
    } catch (err) {
      if (err instanceof AppError && err.code === "NOT_FOUND") return false;
      if (err instanceof AppError && err.code === "SERVICE_UNAVAILABLE") {
        throw upstreamError("Media server is unavailable", { cause: err });
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------- shared steps

  async function loadCall(tx: Tx, uuid: string): Promise<CallSession> {
    const call = await callSessionRepository.findByUuid(tx, CallUuid.of(uuid));
    if (!call) throw notFound("Call not found");
    return call;
  }

  /** Load the call in a transaction, run a check/read on it, save nothing. */
  function readCall<T>(uuid: string, fn: (call: CallSession, tx: Tx) => T | Promise<T>): Promise<T> {
    return transaction(async (tx) => fn(await loadCall(tx, uuid), tx));
  }

  /** Load, change through the entity, save (session + new events) in one transaction (spec rule #14). */
  function changeCall(uuid: string, fn: (call: CallSession, tx: Tx, unit: Unit) => void | Promise<void>): Promise<CallSessionSummary> {
    return unitOfWork.run(async (tx, unit) => {
      const call = await loadCall(tx, uuid);
      await fn(call, tx, unit);
      return saveCall(tx, unit, callSessionRepository, call);
    });
  }

  /** Runs a change that another request may beat us to; tries again on the fresh state a few times. */
  async function retryOnConflict<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (attempt >= MAX_CONFLICT_RETRIES || !isConflictError(err)) throw err;
      }
    }
  }

  /**
   * One verification step at a time per call: parallel requests would all pass the entity's check before any of them
   * is counted, and so guess more than 3 times (spec rule #6).
   */
  async function oneAttemptAtATime<T>(uuid: string, fn: () => Promise<T>): Promise<T> {
    if (verifying.has(uuid)) throw conflict("A verification for this call is already in progress");
    verifying.add(uuid);
    try {
      return await fn();
    } finally {
      verifying.delete(uuid);
    }
  }

  const attemptsLeft = (call: CallSessionSummary): number => Math.max(0, MAX_VERIFICATION_ATTEMPTS - call.failedVerifications);

  /** A 409 for rule #1. The uuid of the active call is offered only to the caller it belongs to (so the app can rejoin). */
  function activeCallConflict(active: ActiveCallRef, isSameCaller: boolean): AppError {
    return conflict("There is already an active call for this customer or device", isSameCaller ? { details: { activeCallUuid: active.uuid } } : undefined);
  }

  /** Someone else's call looks like a missing one (404), so call ids cannot be probed. */
  async function assertOwnedBy(tx: Tx, call: CallSession, caller: CallerIdentity): Promise<void> {
    const notYours = notFound("Call not found");
    if (call.deviceId !== caller.deviceId) throw notYours;
    switch (caller.type) {
      case "AUTHENTICATED": {
        if (call.callerType !== "AUTHENTICATED") throw notYours;
        const customer = await customerRepository.findByCif(tx, Cif.of(caller.cif));
        if (!customer || customer.id !== call.customerId) throw notYours;
        return;
      }
      case "GUEST":
        // A guest token is good for the one call it was issued for.
        if (call.callerType !== "GUEST" || call.uuid.value !== caller.callUuid) throw notYours;
        return;
      case "CALL_TOKEN":
        if (call.uuid.value !== caller.callUuid) throw notYours;
        return;
    }
  }

  /** Checks the action is allowed (spec rules #7, #9) and returns the CIF and agent reference it applies to. */
  async function protectiveTarget(tx: Tx, call: CallSession, agentId: number, action: ProtectiveAction): Promise<{ cif: string; callUuid: string; employeeCode: string }> {
    call.assertCanPerform(agentId, action);
    // LOGGED_IN and VERIFIED calls always have a customer (ck_call_session_auth_cust, recordVerificationSuccess).
    const customer = await customerRepository.findById(tx, call.customerId!);
    const staff = await staffRepository.findById(tx, agentId);
    const employeeCode = staff?.snapshot().agent?.employeeCode;
    if (!employeeCode) throw new AgentNotAssigned();
    return { cif: customer!.cif.value, callUuid: call.uuid.value, employeeCode };
  }

  async function getCall({ uuid }: { uuid: string }): Promise<StaffCallSummary> {
    const call = await callSessionRepository.findSummaryByUuid(CallUuid.of(uuid).value);
    if (!call) throw notFound("Call not found");
    return call;
  }

  /** Attaches the linked customer summary outside the write transaction (0 queries for unverified guests). */
  async function withCustomer(call: CallSessionSummary): Promise<StaffCallSummary> {
    const customer = call.customerId === null ? null : await customerRepository.findSummaryById(call.customerId);
    return { ...call, customer };
  }

  /**
   * Spec rule #15: free the assigned/ringing agent in the same transaction when a call leaves them. Where the agent
   * goes (WRAP_UP, AVAILABLE, AWAY, OFFLINE) is the Staff entity's rule; this only tells it why and whether the
   * browser is gone. Call it BEFORE saving the call (lock order).
   */
  async function releaseAgent(tx: Tx, unit: Unit, agentId: number | null, reason: CallRelease, now: Date): Promise<void> {
    if (agentId === null) return;
    const staff = await staffRepository.findById(tx, agentId);
    if (!staff) return;
    staff.releaseFromCall(reason, now, { gone: presence.isGone(agentId) });
    if (staff.availability !== staff.availabilityWhenLoaded) await saveStaff(tx, unit, staffRepository, staff);
  }

  /** A connection fact about one side of an ONGOING call. Anything else (call over, unknown) is ignored. */
  function recordConnection(uuid: string, record: (call: CallSession, now: Date) => void): Promise<boolean> {
    return retryOnConflict(() =>
      unitOfWork.run(async (tx, unit) => {
        const call = await callSessionRepository.findByUuid(tx, CallUuid.of(uuid));
        if (!call || call.status !== "ONGOING") return false;
        record(call, clock());
        await saveCall(tx, unit, callSessionRepository, call);
        return true;
      }),
    );
  }

  // ---------------------------------------------------------------- use cases

  const useCases: CallUseCases = {
    // ---- caller (wondr app)

    async startCall({ caller, callReason, context }) {
      if (caller.type === "GUEST" && context !== undefined) throw badRequest("context is only for logged-in customers");
      try {
        return await unitOfWork.run(async (tx, unit) => {
          const now = clock();
          let call: CallSession;

          if (caller.type === "AUTHENTICATED") {
            const customer = await upsertCustomer(tx, {
              cif: caller.cif,
              wondrUserId: caller.wondrUserId,
              fullName: caller.fullName,
              phone: caller.phone,
            });
            const active = await callSessionRepository.findActiveCall(tx, { customerId: customer.id, deviceId: caller.deviceId });
            if (active) throw activeCallConflict(active, active.callerType === "AUTHENTICATED" && active.customerId === customer.id && active.deviceId === caller.deviceId);
            call = CallSession.startAuthenticated({ customerId: customer.id, deviceId: caller.deviceId, callReason, context, now });
          } else {
            const active = await callSessionRepository.findActiveCall(tx, { customerId: null, deviceId: caller.deviceId });
            if (active) throw activeCallConflict(active, active.uuid === caller.callUuid && active.deviceId === caller.deviceId);
            // One guest token, one call: its id is taken once the call exists, finished or not.
            if (await callSessionRepository.findByUuid(tx, CallUuid.of(caller.callUuid))) throw conflict("This guest session was already used for a call");
            call = CallSession.startGuest({
              uuid: caller.callUuid,
              deviceId: caller.deviceId,
              guestName: caller.guestName,
              guestPhone: caller.guestPhone,
              callReason,
              now,
            });
          }

          return saveCall(tx, unit, callSessionRepository, call);
        });
      } catch (err) {
        // Two requests at once: the unique indexes (one active call per customer/device, one call per id) decide.
        if (isUniqueViolation(err)) throw conflict("There is already an active call for this customer or device, or this session was already used");
        throw err;
      }
    },

    getQueuePosition({ caller, uuid }) {
      return transaction(async (tx) => {
        const call = await loadCall(tx, uuid);
        await assertOwnedBy(tx, call, caller);
        const position = call.status === "QUEUED" ? await callSessionRepository.queuePosition(call.id!) : null;
        return { status: call.status, position };
      });
    },

    getCallerCall({ caller, uuid }) {
      return transaction(async (tx) => {
        const call = await loadCall(tx, uuid);
        await assertOwnedBy(tx, call, caller);
        return toCallSessionSummary(call);
      });
    },

    cancelCall({ caller, uuid }) {
      return changeCall(uuid, async (call, tx, unit) => {
        await assertOwnedBy(tx, call, caller);
        const now = clock();
        const ringingAgent = call.cancelByCaller(now);
        await releaseAgent(tx, unit, ringingAgent, "RING_ENDED", now);
      });
    },

    hangUpCall({ caller, uuid }) {
      return changeCall(uuid, async (call, tx, unit) => {
        await assertOwnedBy(tx, call, caller);
        const now = clock();
        const assignedAgent = call.agentId;
        call.endByCaller(now);
        await releaseAgent(tx, unit, assignedAgent, "CONVERSATION_OVER", now);
      });
    },

    async shareLocation({ caller, uuid, location }) {
      // The agent may answer (or dispatch ring) between our load and save: the share must still get through.
      return retryOnConflict(() =>
        unitOfWork.run(async (tx, unit) => {
          const call = await loadCall(tx, uuid);
          await assertOwnedBy(tx, call, caller);
          const now = clock();
          call.shareLocation(location, now);
          const { status, agentId } = await saveCall(tx, unit, callSessionRepository, call);
          unit.publish({ type: "LOCATION_UPDATED", callUuid: call.uuid.value, agentId, status, location: call.location! });
          return { sharedAt: now };
        }),
      );
    },

    // ---- agent (dashboard)

    async answerCall({ agentId, uuid }) {
      return withCustomer(await changeCall(uuid, (call) => call.answer(agentId, clock())));
    },

    async rejectCall({ agentId, uuid }) {
      return withCustomer(
        await changeCall(uuid, async (call, tx, unit) => {
          const now = clock();
          call.reject(agentId, now);
          await releaseAgent(tx, unit, agentId, "RING_ENDED", now);
        }),
      );
    },

    async endCall({ agentId, uuid, notes }) {
      return withCustomer(
        await changeCall(uuid, async (call, tx, unit) => {
          const now = clock();
          call.endByAgent(agentId, now, notes);
          await releaseAgent(tx, unit, agentId, "CONVERSATION_OVER", now);
        }),
      );
    },

    async holdCall({ agentId, uuid }) {
      await readCall(uuid, (call) => call.assertCanHold(agentId));

      // Privacy first: pause the SFU room before committing HOLD_STARTED.
      const pausedSfu = await callSfuHoldOp(() => mediaServer!.holdRoom(uuid));
      let updated: CallSessionSummary;
      try {
        updated = await changeCall(uuid, (call) => call.hold(agentId, clock()));
      } catch (err) {
        // Roll back the SFU pause only if the call is not held in the DB (never open a line that another hold won).
        if (pausedSfu && mediaServer && !(err instanceof CallAlreadyOnHold)) {
          const latest = await callSessionRepository.findSummaryByUuid(uuid).catch(() => null);
          if (latest === null || latest.heldAt === null) {
            await mediaServer.resumeRoom(uuid).catch((resumeErr) => {
              logger.warn(`Rolling back SFU hold after commit failure failed for call ${uuid}`, resumeErr);
            });
          }
        }
        throw err;
      }
      return withCustomer(updated);
    },

    async resumeCall({ agentId, uuid }) {
      // Privacy first: commit HOLD_ENDED before opening the SFU room. Idempotent when already resumed so a
      // retry after an SFU 502 skips the DB commit and only resumes the room.
      const updated = await unitOfWork.run(async (tx, unit) => {
        const call = await loadCall(tx, uuid);
        call.assertCanResume(agentId);
        if (!call.isOnHold) return toCallSessionSummary(call);
        call.resume(agentId, clock());
        return saveCall(tx, unit, callSessionRepository, call);
      });

      await callSfuHoldOp(() => mediaServer!.resumeRoom(uuid));
      return withCustomer(updated);
    },

    async updateCallNotes({ agentId, uuid, notes }) {
      return withCustomer(await changeCall(uuid, (call) => call.updateNotes(agentId, notes)));
    },

    verifyCaller({ agentId, uuid, answers }) {
      return oneAttemptAtATime(uuid, async () => {
        // A disallowed attempt (wrong agent, not ongoing, already verified, limit reached) never reaches core banking.
        await readCall(uuid, (call) => call.assertCanVerify(agentId));

        const result = await coreBanking.verifyCustomer({
          phone: answers.phone,
          birthDate: answers.birthDate,
          motherMaidenName: answers.motherMaidenName,
        });

        let matchedCustomer: CustomerSummary | null = null;
        // A conflict must not lose the count of an attempt core banking already answered.
        const updated = await retryOnConflict(() =>
          changeCall(uuid, async (call, tx) => {
            const now = clock();
            if (result.match) {
              const customer = await upsertCustomer(tx, {
                cif: result.cif,
                wondrUserId: result.wondrUserId,
                fullName: result.fullName,
                phone: result.phone,
              });
              call.recordVerificationSuccess(agentId, customer.id, now);
              matchedCustomer = customer;
            } else {
              call.recordVerificationFailure(agentId, now);
            }
          }),
        );

        return {
          match: result.match,
          verificationStatus: updated.verificationStatus,
          attemptsLeft: attemptsLeft(updated),
          customer: matchedCustomer,
        };
      });
    },

    checkTransactions({ agentId, uuid, key }) {
      return oneAttemptAtATime(uuid, async () => {
        const cif = await readCall(uuid, async (call, tx) => {
          call.assertCanCheckTransactions(agentId);
          return (await customerRepository.findById(tx, call.customerId!))!.cif.value; // a VERIFIED call has a customer
        });

        const result = await coreBanking.lookupTransactions({ cif, key });

        // Saved before the list is returned, so every list an agent saw is in the audit trail.
        const updated = await retryOnConflict(() =>
          changeCall(uuid, (call) => {
            if (!result.match) return call.recordTransactionLookupFailure(agentId, clock());
            const via = "accountNumber" in key ? "ACCOUNT" : "CARD";
            call.recordTransactionsViewed(agentId, { via, count: result.transactions.length }, clock());
          }),
        );

        return {
          match: result.match,
          verificationStatus: updated.verificationStatus,
          attemptsLeft: attemptsLeft(updated),
          transactions: result.match ? result.transactions : null,
        };
      });
    },

    decideTransactionCheck({ agentId, uuid, confirmed }) {
      return oneAttemptAtATime(uuid, async () => {
        const updated = await retryOnConflict(() => changeCall(uuid, (call) => call.recordTransactionDecision(agentId, confirmed, clock())));
        return {
          transactionCheckPassed: updated.transactionCheckPassed,
          verificationStatus: updated.verificationStatus,
          attemptsLeft: attemptsLeft(updated),
        };
      });
    },

    async listCallerCards({ agentId, uuid }) {
      const { cif } = await readCall(uuid, (call, tx) => protectiveTarget(tx, call, agentId, "BLOCK_CARD"));
      return coreBanking.listCards(cif);
    },

    async blockCard({ agentId, uuid, cardId, reason }) {
      const { cif, callUuid, employeeCode } = await readCall(uuid, (call, tx) => protectiveTarget(tx, call, agentId, "BLOCK_CARD"));

      // Look the card up first: an unknown or already blocked card must not reach the block call.
      const card = (await coreBanking.listCards(cif)).find((c) => c.id === cardId);
      if (!card) throw notFound("Card not found");
      if (card.status === "BLOCKED") throw conflict("The card is already blocked");
      const last4 = /(\d{4})\s*$/.exec(card.maskedNumber)?.[1];
      if (!last4) throw upstreamError("Core banking returned a card number that cannot be masked");

      const block = await coreBanking.blockCard({ cardId, cif, reason, blockedByRef: employeeCode, sourceRef: callUuid });

      try {
        await unitOfWork.run(async (tx, unit) => {
          const call = await loadCall(tx, uuid);
          call.recordCardBlocked(agentId, { last4, reason, blockRef: block.blockRef }, clock());
          await saveCall(tx, unit, callSessionRepository, call);
          unit.publish({ type: "CARD_BLOCKED", callUuid, maskedNumber: card.maskedNumber, blockRef: block.blockRef, blockedAt: block.blockedAt });
        });
      } catch (err) {
        logger.error(`Card blocked in core banking but CARD_BLOCKED not recorded (call=${callUuid} cardId=${cardId} blockRef=${block.blockRef})`, err);
        throw err;
      }
      return { cardId, blockRef: block.blockRef, blockedAt: block.blockedAt };
    },

    async reportFraud({ agentId, uuid, summary }) {
      return withCustomer(await changeCall(uuid, (call) => call.recordFraudReported(agentId, summary, clock())));
    },

    // ---- supervisor / admin

    async cancelCallAsSupervisor({ staffId, uuid }) {
      return withCustomer(
        await changeCall(uuid, async (call, tx, unit) => {
          const now = clock();
          const ringingAgent = call.cancelBySupervisor(staffId, now);
          await releaseAgent(tx, unit, ringingAgent, "RING_ENDED", now);
        }),
      );
    },

    forceAgentOffline({ actor, agentId, endActiveCall }) {
      return unitOfWork.run(async (tx, unit) => {
        const now = clock();
        const staff = await staffRepository.findById(tx, agentId);
        if (!staff) throw notFound("Agent not found");
        const call = await callSessionRepository.findActiveByAgent(tx, agentId);

        staff.forceOffline(now); // a non-agent is refused here, before anything is touched
        if (call?.status === "RINGING") {
          call.returnToQueue(staffActor(actor.role, actor.staffId), now, "forced offline");
        } else if (call) {
          if (!endActiveCall) throw conflict("The agent is on an ongoing call; end it first or pass endActiveCall");
          call.markFailed(now, `forced release by ${actor.role} ${actor.staffId}`);
        }

        // Agent first, call last (lock order).
        if (staff.availability !== staff.availabilityWhenLoaded) await saveStaff(tx, unit, staffRepository, staff);
        if (call) await saveCall(tx, unit, callSessionRepository, call);
        return toStaffSummary(staff);
      });
    },

    // ---- staff reads

    listCalls(params) {
      return callSessionRepository.list(params);
    },

    getCall,

    async listCallEvents({ uuid }) {
      const call = await getCall({ uuid });
      return callSessionRepository.listEvents(call.id);
    },

    // ---- internal: signaling, sweeps and wiring

    async getIncomingCall({ uuid }) {
      const call = await getCall({ uuid });
      const events = await callSessionRepository.listEvents(call.id);
      const customer = call.customer;
      return {
        call,
        context: parseCallContext(events.find((e) => e.type === "CREATED")?.detail ?? null),
        priority: isPriorityReason(call.callReason),
        customer: customer && { cif: customer.cif, fullName: customer.fullName, phone: customer.phone },
      };
    },

    getCallerLocation({ uuid }) {
      return callSessionRepository.findLocation(uuid);
    },

    listQueuePositions() {
      return callSessionRepository.listQueuePositions();
    },

    listOngoingWithMedia() {
      return callSessionRepository.listOngoingWithMedia();
    },

    failCall({ uuid, reason }) {
      return retryOnConflict(() =>
        unitOfWork.run(async (tx, unit) => {
          const call = await callSessionRepository.findByUuid(tx, CallUuid.of(uuid));
          if (!call || call.status !== "ONGOING") return null;
          const now = clock();
          const agentId = call.agentId;
          call.markFailed(now, reason.slice(0, MAX_FAILURE_REASON));
          await releaseAgent(tx, unit, agentId, "CONVERSATION_OVER", now);
          return saveCall(tx, unit, callSessionRepository, call);
        }),
      );
    },

    recordMediaConnected({ uuid, role, candidateType, reconnected }) {
      return recordConnection(uuid, (call, now) => call.recordMediaConnected(role, candidateType, reconnected, now));
    },

    recordMediaDisconnected({ uuid, role }) {
      return recordConnection(uuid, (call, now) => call.recordMediaDisconnected(role, now));
    },

    recordSignalingDisconnected({ uuid, role }) {
      return recordConnection(uuid, (call, now) => call.recordSignalingDisconnected(role, now));
    },

    recordSignalingReconnected({ uuid, role }) {
      return recordConnection(uuid, (call, now) => call.recordSignalingReconnected(role, now));
    },

    // ---- internal dispatch & background sweeps

    async dispatchNextCall() {
      for (let attempt = 0; attempt < MAX_DISPATCH_ATTEMPTS; attempt++) {
        try {
          return await unitOfWork.run(async (tx, unit) => {
            const now = clock();
            // PRD §5.2: a rejected call goes to the NEXT agent. The agent who rejected it is skipped for
            // rejectCooldownMs; with nobody else free it waits QUEUED and a later sweep offers it again.
            const rejectedSince = new Date(now.getTime() - rejectCooldownMs);
            const call = await callSessionRepository.findNextQueued(tx, { rejectedSince });
            if (!call) return null;
            const agent = await staffRepository.findIdlestAvailableAgent(tx, { callId: call.id!, since: rejectedSince });
            if (!agent) return null;

            call.ring(agent.id!, now);
            agent.claimForCall(now);
            // Agent first, call last (lock order).
            await saveStaff(tx, unit, staffRepository, agent);
            return saveCall(tx, unit, callSessionRepository, call);
          });
        } catch (err) {
          if (isConflictError(err)) continue;
          throw err;
        }
      }
      return null;
    },

    async timeOutRingingCalls() {
      const cutoff = new Date(clock().getTime() - ringTimeoutMs);
      const candidates = await transaction((tx) => callSessionRepository.findRingingSince(tx, cutoff));
      let count = 0;
      for (const candidate of candidates) {
        try {
          const timedOut = await unitOfWork.run(async (tx, unit) => {
            // Look again inside the transaction: since the list was read, the agent may have answered or
            // rejected, and the call may even have been offered to someone else.
            const call = (await callSessionRepository.findRingingSince(tx, cutoff)).find((c) => c.uuid.equals(candidate.uuid));
            if (!call) return false;
            const now = clock();
            const missedBy = call.ringTimeout(now);
            await releaseAgent(tx, unit, missedBy, "RING_TIMEOUT", now);
            await saveCall(tx, unit, callSessionRepository, call);
            return true;
          });
          if (timedOut) count++;
        } catch (err) {
          if (isConflictError(err)) continue;
          throw err;
        }
      }
      return count;
    },

    async markMissedCalls() {
      const now = clock();
      const candidates = await transaction((tx) =>
        callSessionRepository.findQueuedSince(tx, {
          emergency: new Date(now.getTime() - missedEmergencyMs),
          standard: new Date(now.getTime() - missedStandardMs),
        }),
      );
      let count = 0;
      for (const candidate of candidates) {
        try {
          const missed = await unitOfWork.run(async (tx, unit) => {
            // queued_at and the reason never change, so a call that is still QUEUED is still overdue.
            const call = await callSessionRepository.findByUuid(tx, candidate.uuid);
            if (!call || call.status !== "QUEUED") return false;
            call.markMissed(clock());
            await saveCall(tx, unit, callSessionRepository, call);
            return true;
          });
          if (missed) count++;
        } catch (err) {
          if (isConflictError(err)) continue;
          throw err;
        }
      }
      return count;
    },

    async remindHeldCalls() {
      const nowMs = clock().getTime();
      const cutoff = new Date(nowMs - holdRemindMs);
      const held = await callSessionRepository.listHeldSince(cutoff);
      const active = new Set<string>();
      let count = 0;
      for (const row of held) {
        active.add(row.uuid);
        const heldAtMs = row.heldAt.getTime();
        const prev = lastHoldReminder.get(row.uuid);
        if (prev && prev.heldAtMs === heldAtMs && nowMs - prev.remindedAtMs < holdRemindMs) continue;
        lastHoldReminder.set(row.uuid, { heldAtMs, remindedAtMs: nowMs });
        const heldSec = Math.max(0, Math.round((nowMs - heldAtMs) / 1000));
        bus.publish({ type: "HOLD_REMINDER", callUuid: row.uuid, agentId: row.agentId, heldSec });
        count++;
      }
      for (const uuid of lastHoldReminder.keys()) {
        if (!active.has(uuid)) lastHoldReminder.delete(uuid);
      }
      return count;
    },
  };
  return Object.freeze(useCases);
}

