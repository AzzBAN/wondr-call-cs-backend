import type { CallSessionRepository, ListCallSessionsParams } from "../repositories/call-sessions.repo";
import type { CustomerRepository } from "../repositories/customers.repo";
import type { StaffRepository } from "../repositories/staff.repo";
import type { Transaction, Tx } from "../repositories/types";
import { CallSession, CallUuid, MAX_VERIFICATION_ATTEMPTS, toCallSessionSummary, type CallReason, type CallSessionSummary, type CallStatus, type ProtectiveAction, type VerificationStatus } from "../entities/call/call-session.entity";
import type { CallEventView } from "../entities/call/call-session.events";
import { Cif } from "../entities/customer/customer.entity";
import type { CardBlockReason, CardSummary, CoreBankingClient } from "../gateways/core-banking/core-banking.client";
import { AppError, conflict, notFound } from "../shared/app-error";
import { logger } from "../shared/logger";
import type { Page } from "../shared/page";
import type { CustomerUseCases } from "./customer.use-cases";

// =============================================================================
// Types: what the call use cases take and return
// =============================================================================

/**
 * Who is placing the call, as established by a policy (policies/): a validated wondr token (AUTHENTICATED)
 * or a guest token (GUEST). Guest fields are unverified input (spec §17) until the call is VERIFIED.
 */
export type CallerIdentity =
  | {
      type: "AUTHENTICATED";
      cif: string;
      wondrUserId: string | null;
      fullName: string;
      phone: string | null;
      deviceId: string;
    }
  | { type: "GUEST"; deviceId: string; guestName: string; guestPhone: string | null };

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
};

export type CardBlocked = { cardId: number; blockRef: string; blockedAt: Date };

export interface CallUseCases {
  // ---- caller (wondr app)
  /** POST /api/calls: queues a new call. Authenticated callers are upserted into CUSTOMER first (spec §5). */
  startCall(input: { caller: CallerIdentity; callReason: CallReason }): Promise<CallSessionSummary>;
  /** The caller's place in the queue; null once the call left the queue. */
  getQueuePosition(input: CallerCallInput): Promise<QueuePosition>;
  /** Caller hangs up before an agent answered. */
  cancelCall(input: CallerCallInput): Promise<CallSessionSummary>;
  /** Caller hangs up during the conversation. */
  hangUpCall(input: CallerCallInput): Promise<CallSessionSummary>;

  // ---- agent (dashboard)
  /** The ringing agent picks up. */
  answerCall(input: AgentCallInput): Promise<CallSessionSummary>;
  /** The ringing agent declines; the call goes back to the queue. */
  rejectCall(input: AgentCallInput): Promise<CallSessionSummary>;
  /** The agent ends the conversation, optionally writing notes. */
  endCall(input: AgentCallInput & { notes?: string }): Promise<CallSessionSummary>;
  /** Agent notes, during the call or after it ended normally. */
  updateCallNotes(input: AgentCallInput & { notes: string }): Promise<CallSessionSummary>;
  /**
   * Guest verification (spec §8 steps 3-5). The answers go to core banking only; they are never
   * stored, logged or put in an event.
   */
  verifyCaller(input: AgentCallInput & { answers: VerificationAnswers }): Promise<VerificationOutcome>;
  /** Cards of the caller's CIF, for the agent to pick one to block. */
  listCallerCards(input: AgentCallInput): Promise<CardSummary[]>;
  /**
   * Spec §10: block in core banking first (outside the transaction), then record CARD_BLOCKED.
   * If recording fails the block still stands and is traceable via CB_CARD.source_ref = call uuid.
   */
  blockCard(input: AgentCallInput & { cardId: number; reason: CardBlockReason }): Promise<CardBlocked>;
  /** Records a fraud report (FRAUD_REPORTED event) for a logged-in or verified caller. */
  reportFraud(input: AgentCallInput & { summary: string }): Promise<CallSessionSummary>;

  // ---- staff reads
  /** GET /api/calls: paged list for the staff dashboard, newest first. */
  listCalls(params: ListCallSessionsParams): Promise<Page<CallSessionSummary>>;
  /** One call for the staff dashboard. Throws 404 when unknown. */
  getCall(input: { uuid: string }): Promise<CallSessionSummary>;
  /** Audit trail of one call, oldest first. Throws 404 when the call is unknown. */
  listCallEvents(input: { uuid: string }): Promise<CallEventView[]>;

  // ---- internal dispatch & background sweeps (not exposed as HTTP routes)
  /** Pairs the highest-priority oldest QUEUED call with the longest-idle AVAILABLE agent in one transaction. */
  dispatchNextCall(): Promise<CallSessionSummary | null>;
  /** Returns RINGING calls older than `ringTimeoutMs` to QUEUED and frees their ringing agents. */
  timeOutRingingCalls(): Promise<number>;
  /** Marks QUEUED calls older than `missedTimeoutMs` as MISSED. */
  markMissedCalls(): Promise<number>;
}

export type CallUseCaseDeps = {
  callSessionRepository: CallSessionRepository;
  customerRepository: CustomerRepository;
  staffRepository: StaffRepository;
  coreBanking: CoreBankingClient;
  upsertCustomer: CustomerUseCases["upsertCustomer"];
  transaction: Transaction;
  clock: () => Date;
  ringTimeoutMs?: number;
  missedTimeoutMs?: number;
};

const MAX_DISPATCH_ATTEMPTS = 3;
const DEFAULT_RING_TIMEOUT_MS = 30_000;
const DEFAULT_MISSED_TIMEOUT_MS = 300_000;

function isRetryableConflict(err: unknown): boolean {
  if (err instanceof AppError && err.code === "CONFLICT") return true;
  if (typeof err === "object" && err !== null) {
    const code = "code" in err ? err.code : undefined;
    const errorNum = "errorNum" in err ? err.errorNum : undefined;
    if (code === "ORA-00001" || errorNum === 1) return true;
  }
  return false;
}

// =============================================================================
// Use cases
// =============================================================================

/**
 * Each write opens its own transaction (load → entity method → save). Verification and card actions call
 * core banking OUTSIDE the DB transaction (spec §10): check in one transaction (readCall), call core
 * banking, then record the result in a second one (changeCall).
 */
export function makeCallUseCases({
  callSessionRepository,
  customerRepository,
  staffRepository,
  coreBanking,
  upsertCustomer,
  transaction,
  clock,
  ringTimeoutMs = DEFAULT_RING_TIMEOUT_MS,
  missedTimeoutMs = DEFAULT_MISSED_TIMEOUT_MS,
}: CallUseCaseDeps): CallUseCases {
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
  function changeCall(uuid: string, fn: (call: CallSession, tx: Tx) => void | Promise<void>): Promise<CallSessionSummary> {
    return transaction(async (tx) => {
      const call = await loadCall(tx, uuid);
      await fn(call, tx);
      await callSessionRepository.save(tx, call);
      return toCallSessionSummary(call);
    });
  }

  /** Spec rule #1: one active call per customer and per device. */
  async function assertNoActiveCall(tx: Tx, customerId: number | null, deviceId: string): Promise<void> {
    if (await callSessionRepository.hasActiveCall(tx, { customerId, deviceId })) {
      throw conflict("There is already an active call for this customer or device");
    }
  }

  /** Someone else's call looks like a missing one (404), so call ids cannot be probed. */
  async function assertOwnedBy(tx: Tx, call: CallSession, caller: CallerIdentity): Promise<void> {
    if (call.callerType !== caller.type || call.deviceId !== caller.deviceId) throw notFound("Call not found");
    if (caller.type === "AUTHENTICATED") {
      const customer = await customerRepository.findByCif(tx, Cif.of(caller.cif));
      if (!customer || customer.id !== call.customerId) throw notFound("Call not found");
    }
  }

  /** Checks the action is allowed (spec rules #7, #9) and returns the CIF it applies to. */
  async function protectiveTarget(tx: Tx, call: CallSession, agentId: number, action: ProtectiveAction): Promise<{ cif: string; callUuid: string }> {
    call.assertCanPerform(agentId, action);
    // LOGGED_IN and VERIFIED calls always have a customer (ck_call_session_auth_cust, recordVerificationSuccess).
    const customer = await customerRepository.findById(tx, call.customerId!);
    return { cif: customer!.cif.value, callUuid: call.uuid.value };
  }

  async function getCall({ uuid }: { uuid: string }): Promise<CallSessionSummary> {
    const call = await callSessionRepository.findSummaryByUuid(CallUuid.of(uuid).value);
    if (!call) throw notFound("Call not found");
    return call;
  }

  /** Spec rule #15: free the assigned/ringing agent in the same transaction when a call leaves them. */
  async function releaseAgent(tx: Tx, agentId: number | null, now: Date): Promise<void> {
    if (agentId === null) return;
    const staff = await staffRepository.findById(tx, agentId);
    if (!staff) return;
    staff.releaseFromCall(now);
    if (staff.snapshot().agent?.availability !== staff.availabilityWhenLoaded) {
      await staffRepository.save(tx, staff);
    }
  }

  /** Best-effort post-commit dispatch trigger; never fails the caller's or agent's request. */
  async function tryDispatch(): Promise<void> {
    try {
      await useCases.dispatchNextCall();
    } catch (err) {
      logger.error("Dispatch after call change failed", err);
    }
  }

  // ---------------------------------------------------------------- use cases

  const useCases: CallUseCases = {
    // ---- caller (wondr app)

    async startCall({ caller, callReason }) {
      const summary = await transaction(async (tx) => {
        const now = clock();
        let call: CallSession;

        if (caller.type === "AUTHENTICATED") {
          const customer = await upsertCustomer(tx, {
            cif: caller.cif,
            wondrUserId: caller.wondrUserId,
            fullName: caller.fullName,
            phone: caller.phone,
          });
          await assertNoActiveCall(tx, customer.id, caller.deviceId);
          call = CallSession.startAuthenticated({ customerId: customer.id, deviceId: caller.deviceId, callReason, now });
        } else {
          await assertNoActiveCall(tx, null, caller.deviceId);
          call = CallSession.startGuest({
            deviceId: caller.deviceId,
            guestName: caller.guestName,
            guestPhone: caller.guestPhone,
            callReason,
            now,
          });
        }

        await callSessionRepository.save(tx, call);
        return toCallSessionSummary(call);
      });
      await tryDispatch();
      return summary;
    },

    getQueuePosition({ caller, uuid }) {
      return transaction(async (tx) => {
        const call = await loadCall(tx, uuid);
        await assertOwnedBy(tx, call, caller);
        const position = call.status === "QUEUED" ? await callSessionRepository.queuePosition(call.id!) : null;
        return { status: call.status, position };
      });
    },

    async cancelCall({ caller, uuid }) {
      let releasedAgent: number | null = null;
      const summary = await changeCall(uuid, async (call, tx) => {
        await assertOwnedBy(tx, call, caller);
        const now = clock();
        releasedAgent = call.cancelByCaller(now);
        await releaseAgent(tx, releasedAgent, now);
      });
      if (releasedAgent !== null) await tryDispatch();
      return summary;
    },

    async hangUpCall({ caller, uuid }) {
      const summary = await changeCall(uuid, async (call, tx) => {
        await assertOwnedBy(tx, call, caller);
        const now = clock();
        const assignedAgent = call.agentId;
        call.endByCaller(now);
        await releaseAgent(tx, assignedAgent, now);
      });
      await tryDispatch();
      return summary;
    },

    // ---- agent (dashboard)

    answerCall({ agentId, uuid }) {
      return changeCall(uuid, (call) => call.answer(agentId, clock()));
    },

    async rejectCall({ agentId, uuid }) {
      const summary = await changeCall(uuid, async (call, tx) => {
        const now = clock();
        call.reject(agentId, now);
        await releaseAgent(tx, agentId, now);
      });
      await tryDispatch();
      return summary;
    },

    async endCall({ agentId, uuid, notes }) {
      const summary = await changeCall(uuid, async (call, tx) => {
        const now = clock();
        call.endByAgent(agentId, now, notes);
        await releaseAgent(tx, agentId, now);
      });
      await tryDispatch();
      return summary;
    },

    updateCallNotes({ agentId, uuid, notes }) {
      return changeCall(uuid, (call) => call.updateNotes(agentId, notes));
    },

    async verifyCaller({ agentId, uuid, answers }) {
      // A disallowed attempt (wrong agent, not ongoing, already verified, limit reached) never reaches core banking.
      await readCall(uuid, (call) => call.assertCanVerify(agentId));

      const result = await coreBanking.verifyCustomer({
        phone: answers.phone,
        birthDate: answers.birthDate,
        motherMaidenName: answers.motherMaidenName,
      });

      const updated = await changeCall(uuid, async (call, tx) => {
        const now = clock();
        if (result.match) {
          const customer = await upsertCustomer(tx, {
            cif: result.cif,
            wondrUserId: result.wondrUserId,
            fullName: result.fullName,
            phone: result.phone,
          });
          call.recordVerificationSuccess(agentId, customer.id, now);
        } else {
          call.recordVerificationFailure(agentId, now);
        }
      });

      return {
        match: result.match,
        verificationStatus: updated.verificationStatus,
        attemptsLeft: Math.max(0, MAX_VERIFICATION_ATTEMPTS - updated.failedVerifications),
      };
    },

    async listCallerCards({ agentId, uuid }) {
      const { cif } = await readCall(uuid, (call, tx) => protectiveTarget(tx, call, agentId, "BLOCK_CARD"));
      return coreBanking.listCards(cif);
    },

    async blockCard({ agentId, uuid, cardId, reason }) {
      const { cif, callUuid } = await readCall(uuid, (call, tx) => protectiveTarget(tx, call, agentId, "BLOCK_CARD"));

      const block = await coreBanking.blockCard({
        cardId,
        cif,
        reason,
        blockedByRef: `CS-AGENT-${agentId}`,
        sourceRef: callUuid,
      });

      try {
        await changeCall(uuid, (call) => call.recordCardBlocked(agentId, cardId, block.blockRef, clock()));
      } catch (err) {
        logger.error(`Card blocked in core banking but CARD_BLOCKED not recorded (call=${callUuid} cardId=${cardId} blockRef=${block.blockRef})`, err);
        throw err;
      }
      return { cardId, blockRef: block.blockRef, blockedAt: block.blockedAt };
    },

    reportFraud({ agentId, uuid, summary }) {
      return changeCall(uuid, (call) => call.recordFraudReported(agentId, summary, clock()));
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

    // ---- internal dispatch & background sweeps

    async dispatchNextCall() {
      for (let attempt = 0; attempt < MAX_DISPATCH_ATTEMPTS; attempt++) {
        try {
          return await transaction(async (tx) => {
            const call = await callSessionRepository.findNextQueued(tx);
            if (!call) return null;
            const agent = await staffRepository.findIdlestAvailableAgent(tx);
            if (!agent) return null;

            const now = clock();
            call.ring(agent.id!, now);
            agent.claimForCall(now);
            await staffRepository.save(tx, agent);
            await callSessionRepository.save(tx, call);
            return toCallSessionSummary(call);
          });
        } catch (err) {
          if (isRetryableConflict(err)) continue;
          throw err;
        }
      }
      return null;
    },

    async timeOutRingingCalls() {
      const cutoff = new Date(clock().getTime() - ringTimeoutMs);
      const candidates = await transaction((tx) => callSessionRepository.findRingingSince(tx, cutoff));
      let count = 0;
      for (const call of candidates) {
        try {
          await transaction(async (tx) => {
            const now = clock();
            const timedOutAgent = call.ringTimeout(now);
            await releaseAgent(tx, timedOutAgent, now);
            await callSessionRepository.save(tx, call);
          });
          count++;
        } catch (err) {
          if (isRetryableConflict(err)) continue;
          throw err;
        }
      }
      return count;
    },

    async markMissedCalls() {
      const cutoff = new Date(clock().getTime() - missedTimeoutMs);
      const candidates = await transaction((tx) => callSessionRepository.findQueuedSince(tx, cutoff));
      let count = 0;
      for (const call of candidates) {
        try {
          await transaction(async (tx) => {
            call.markMissed(clock());
            await callSessionRepository.save(tx, call);
          });
          count++;
        } catch (err) {
          if (isRetryableConflict(err)) continue;
          throw err;
        }
      }
      return count;
    },
  };
  return Object.freeze(useCases);
}
