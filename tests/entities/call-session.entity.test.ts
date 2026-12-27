import { describe, expect, test } from "bun:test";
import { CALL_STATUSES, CallSession, CallUuid, canTransition, isFinal, isPriorityReason, parseCallContext, toCallSessionSummary } from "../../src/entities/call/call-session.entity";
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
} from "../../src/entities/call/call.errors";

const T0 = new Date("2026-12-02T08:00:00Z");
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);
const AGENT = 7;
const OTHER_AGENT = 9;

const authCall = () =>
  CallSession.startAuthenticated({ customerId: 1, deviceId: "dev-1", callReason: "GENERAL", now: T0 });
const guestCall = () =>
  CallSession.startGuest({ deviceId: "dev-2", guestName: "Nadia", callReason: "BLOCK_CARD", now: T0 });

/** Guest call already answered by AGENT. */
function ongoingGuest() {
  const call = guestCall();
  call.ring(AGENT, at(1));
  call.answer(AGENT, at(5));
  call.pullEvents();
  return call;
}

/** A guest who passed the three questions but not the transaction check. */
function verifiedGuest() {
  const call = ongoingGuest();
  call.recordVerificationSuccess(AGENT, 42, at(30));
  call.pullEvents();
  return call;
}

/** A guest who passed the transaction check too, so card and fraud actions are open. */
function checkedGuest() {
  const call = verifiedGuest();
  call.recordTransactionsViewed(AGENT, { via: "CARD", count: 3 }, at(35));
  call.recordTransactionDecision(AGENT, true, at(36));
  call.pullEvents();
  return call;
}

const eventTypes = (call: CallSession) => call.pullEvents().map((e) => e.type);

describe("creation", () => {
  test("authenticated call starts QUEUED + LOGGED_IN with a CREATED event by CALLER", () => {
    const call = authCall();
    expect(call.status).toBe("QUEUED");
    expect(call.verificationStatus).toBe("LOGGED_IN");
    expect(call.customerId).toBe(1);
    expect(call.id).toBeNull();
    expect(call.loadedVersion).toBeNull();
    const [created] = call.pullEvents();
    expect(created).toMatchObject({ type: "CREATED", actor: { type: "CALLER" }, occurredAt: T0 });
  });

  test("guest call starts UNVERIFIED with no customer", () => {
    const call = guestCall();
    expect(call.callerType).toBe("GUEST");
    expect(call.verificationStatus).toBe("UNVERIFIED");
    expect(call.customerId).toBeNull();
  });

  test("guest name is optional, blank means none, and it is length-checked (spec rule #3)", () => {
    expect(CallSession.startGuest({ deviceId: "d", callReason: "GENERAL", now: T0 }).snapshot()).toMatchObject({ guestName: null, guestPhone: null });
    expect(CallSession.startGuest({ deviceId: "d", guestName: "  ", callReason: "GENERAL", now: T0 }).snapshot().guestName).toBeNull();
    expect(CallSession.startGuest({ deviceId: "d", guestName: " Budi ", callReason: "GENERAL", now: T0 }).snapshot().guestName).toBe("Budi");
    expect(() =>
      CallSession.startGuest({ deviceId: "d", guestName: "x".repeat(101), callReason: "GENERAL", now: T0 }),
    ).toThrow(InvalidCallInput);
  });

  test("new calls get a 26-char ULID that fits call_uuid", () => {
    expect(authCall().uuid.value).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(CallUuid.of("SIM-CALL-01").value).toBe("SIM-CALL-01");
    expect(() => CallUuid.of("x".repeat(27))).toThrow(InvalidCallInput);
  });
});

describe("status machine (spec §7)", () => {
  test("transition table matches the spec", () => {
    expect(canTransition("QUEUED", "RINGING")).toBe(true);
    expect(canTransition("RINGING", "QUEUED")).toBe(true);
    expect(canTransition("QUEUED", "ONGOING")).toBe(false);
    expect(canTransition("ONGOING", "CANCELLED")).toBe(false);
    for (const s of ["ENDED", "MISSED", "CANCELLED", "FAILED"] as const) {
      expect(isFinal(s)).toBe(true);
      for (const to of CALL_STATUSES) expect(canTransition(s, to)).toBe(false);
    }
  });

  test("happy path: ring → answer → end by agent", () => {
    const call = authCall();
    call.ring(AGENT, at(1));
    call.answer(AGENT, at(4));
    call.endByAgent(AGENT, at(304), "Customer asked about limits");
    const s = call.snapshot();
    expect(s.status).toBe("ENDED");
    expect(s.endedBy).toBe("AGENT");
    expect(s.answeredAt).toEqual(at(4));
    expect(s.durationSec).toBe(300);
    expect(s.agentNotes).toBe("Customer asked about limits");
    expect(eventTypes(call)).toEqual(["CREATED", "RINGING", "ANSWERED", "ENDED"]);
  });

  test("cannot answer a call that is not ringing", () => {
    expect(() => authCall().answer(AGENT, at(1))).toThrow(InvalidCallTransition);
  });

  test("only the ringing agent can answer, reject or end", () => {
    const call = authCall();
    call.ring(AGENT, at(1));
    expect(() => call.answer(OTHER_AGENT, at(2))).toThrow(AgentNotAssigned);
    expect(() => call.reject(OTHER_AGENT, at(2))).toThrow(AgentNotAssigned);
    call.answer(AGENT, at(2));
    expect(() => call.endByAgent(OTHER_AGENT, at(3))).toThrow(AgentNotAssigned);
  });

  test("reject puts the call back in the queue and clears the agent", () => {
    const call = authCall();
    call.ring(AGENT, at(1));
    call.reject(AGENT, at(3));
    expect(call.status).toBe("QUEUED");
    expect(call.agentId).toBeNull();
    const events = call.pullEvents();
    expect(events.at(-1)).toMatchObject({ type: "REJECTED", actor: { type: "AGENT", id: AGENT } });
  });

  test("ring timeout returns the agent to free and requeues (spec rule #11)", () => {
    const call = authCall();
    call.ring(AGENT, at(1));
    expect(call.ringTimeout(at(31))).toBe(AGENT);
    expect(call.status).toBe("QUEUED");
    expect(call.agentId).toBeNull();
  });

  test("missed: QUEUED → MISSED by SYSTEM with ended_at (spec rule #12)", () => {
    const call = authCall();
    call.markMissed(at(600));
    const s = call.snapshot();
    expect(s.status).toBe("MISSED");
    expect(s.endedBy).toBe("SYSTEM");
    expect(s.endedAt).toEqual(at(600));
    expect(s.durationSec).toBeNull();
  });

  test("caller cancel while ringing returns the agent to free", () => {
    const call = authCall();
    call.ring(AGENT, at(1));
    expect(call.cancelByCaller(at(2))).toBe(AGENT);
    expect(call.snapshot().endedBy).toBe("CALLER");
  });

  test("ongoing call can fail; a finished call cannot change", () => {
    const call = ongoingGuest();
    call.markFailed(at(60), "reconnect failed");
    expect(call.status).toBe("FAILED");
    expect(() => call.endByCaller(at(61))).toThrow(InvalidCallTransition);
  });
});

describe("guest verification (spec §8, rule #6)", () => {
  test("success links the customer and records who verified", () => {
    const call = ongoingGuest();
    call.recordVerificationSuccess(AGENT, 42, at(30));
    const s = call.snapshot();
    expect(s.verificationStatus).toBe("VERIFIED");
    expect(s.customerId).toBe(42);
    expect(s.verifiedBy).toBe(AGENT);
    expect(s.verifiedAt).toEqual(at(30));
    expect(eventTypes(call)).toEqual(["VERIFIED"]);
  });

  test("three failures lock verification", () => {
    const call = ongoingGuest();
    call.recordVerificationFailure(AGENT, at(10));
    call.recordVerificationFailure(AGENT, at(20));
    expect(call.verificationStatus).toBe("UNVERIFIED");
    call.recordVerificationFailure(AGENT, at(30));
    expect(call.verificationStatus).toBe("FAILED");
    expect(call.failedVerificationCount).toBe(3);
    expect(() => call.assertCanVerify(AGENT)).toThrow(VerificationLimitReached);
    expect(call.pullEvents().map((e) => e.detail)).toEqual([
      "attempt 1 of 3;step=IDENTITY",
      "attempt 2 of 3;step=IDENTITY",
      "attempt 3 of 3;step=IDENTITY",
    ]);
  });

  test("failure count survives a reload", () => {
    const loaded = ongoingGuest();
    const restored = CallSession.restore(loaded.snapshot(), 2);
    restored.recordVerificationFailure(AGENT, at(40));
    expect(restored.verificationStatus).toBe("FAILED");
  });

  test("authenticated callers and already-verified guests are not re-verified", () => {
    const auth = authCall();
    auth.ring(AGENT, at(1));
    auth.answer(AGENT, at(2));
    expect(() => auth.assertCanVerify(AGENT)).toThrow(VerificationNotRequired);

    const guest = ongoingGuest();
    guest.recordVerificationSuccess(AGENT, 42, at(30));
    expect(() => guest.recordVerificationSuccess(AGENT, 42, at(31))).toThrow(VerificationNotRequired);
  });

  test("verification needs an ongoing call with the assigned agent", () => {
    const queued = guestCall();
    expect(() => queued.assertCanVerify(AGENT)).toThrow(CallNotOngoing);
    expect(() => ongoingGuest().assertCanVerify(OTHER_AGENT)).toThrow(AgentNotAssigned);
  });
});

describe("protective actions (spec rules #7, #9)", () => {
  test("unverified guest cannot block a card", () => {
    expect(() => ongoingGuest().assertCanPerform(AGENT, "BLOCK_CARD")).toThrow(CallerNotVerified);
  });

  test("verified guest can block a card; the event carries refs, not card numbers", () => {
    const call = checkedGuest();
    call.recordCardBlocked(AGENT, { last4: "1234", reason: "LOST", blockRef: "BLK-123" }, at(40));
    const [event] = call.pullEvents();
    expect(event).toMatchObject({ type: "CARD_BLOCKED", detail: "last4=1234;reason=LOST;core_ref=BLK-123" });
  });

  test("only the last four digits of a card may be recorded", () => {
    const call = checkedGuest();
    expect(() => call.recordCardBlocked(AGENT, { last4: "5264123412341234", reason: "LOST", blockRef: "BLK-1" }, at(40))).toThrow(InvalidCallInput);
  });

  test("logged-in caller can report fraud", () => {
    const call = authCall();
    call.ring(AGENT, at(1));
    call.answer(AGENT, at(2));
    call.pullEvents();
    call.recordFraudReported(AGENT, "Unknown transfer reported by caller", at(10));
    expect(eventTypes(call)).toEqual(["FRAUD_REPORTED"]);
  });
});

describe("transaction check", () => {
  const VIEW = { via: "CARD", count: 3 } as const;

  test("a verified guest needs the check for cards and fraud", () => {
    const call = verifiedGuest();
    const refused = () => {
      for (const action of ["BLOCK_CARD", "REPORT_FRAUD"] as const) expect(() => call.assertCanPerform(AGENT, action)).toThrow(TransactionCheckRequired);
    };
    refused();
    call.recordTransactionsViewed(AGENT, VIEW, at(40));
    refused();
    expect(call.transactionCheckPassed).toBe(false);

    call.recordTransactionDecision(AGENT, true, at(50));
    expect(() => call.assertCanPerform(AGENT, "BLOCK_CARD")).not.toThrow();
    expect(() => call.assertCanPerform(AGENT, "REPORT_FRAUD")).not.toThrow();
    expect(call.transactionCheckPassed).toBe(true);
    expect(call.snapshot()).toMatchObject({ transactionsViewedAt: at(40), transactionsConfirmedAt: at(50) });
  });

  test("the call reason does not matter", () => {
    const call = CallSession.startGuest({ deviceId: "dev-3", callReason: "GENERAL", now: T0 });
    call.ring(AGENT, at(1));
    call.answer(AGENT, at(5));
    call.recordVerificationSuccess(AGENT, 42, at(30));
    expect(() => call.assertCanPerform(AGENT, "BLOCK_CARD")).toThrow(TransactionCheckRequired);
  });

  test("a logged-in caller needs no check", () => {
    const call = authCall();
    call.ring(AGENT, at(1));
    call.answer(AGENT, at(5));
    expect(() => call.assertCanPerform(AGENT, "BLOCK_CARD")).not.toThrow();
    expect(() => call.assertCanCheckTransactions(AGENT)).toThrow(VerificationNotRequired);
  });

  test("tickets need only the three questions", () => {
    expect(() => verifiedGuest().assertCanCreateStaffTicket()).not.toThrow();
  });

  test("events carry no values", () => {
    const call = verifiedGuest();
    call.recordTransactionsViewed(AGENT, VIEW, at(40));
    call.recordTransactionDecision(AGENT, true, at(50));
    expect(call.pullEvents()).toEqual([
      { type: "TRANSACTIONS_VIEWED", actor: { type: "AGENT", id: AGENT }, detail: "via=CARD;count=3", occurredAt: at(40) },
      { type: "TRANSACTIONS_CONFIRMED", actor: { type: "AGENT", id: AGENT }, detail: null, occurredAt: at(50) },
    ]);
  });

  test("failures share one limit", () => {
    const call = ongoingGuest();
    call.recordVerificationFailure(AGENT, at(10));
    call.recordVerificationSuccess(AGENT, 42, at(20));
    call.recordTransactionLookupFailure(AGENT, at(30));
    expect(call.verificationStatus).toBe("VERIFIED");
    call.recordTransactionsViewed(AGENT, VIEW, at(40));
    call.recordTransactionDecision(AGENT, false, at(50));

    expect(call.verificationStatus).toBe("FAILED");
    expect(call.failedVerificationCount).toBe(3);
    expect(call.pullEvents().filter((e) => e.type === "VERIFICATION_FAILED").map((e) => e.detail)).toEqual([
      "attempt 1 of 3;step=IDENTITY",
      "attempt 2 of 3;step=LOOKUP",
      "attempt 3 of 3;step=TRANSACTIONS",
    ]);
    expect(() => call.assertCanCheckTransactions(AGENT)).toThrow(VerificationLimitReached);
    expect(() => call.assertCanPerform(AGENT, "BLOCK_CARD")).toThrow(CallerNotVerified);
    expect(() => call.assertCanCreateStaffTicket()).toThrow(CallerNotVerified);
  });

  test("a decision needs a list", () => {
    const call = verifiedGuest();
    const decide = () => call.recordTransactionDecision(AGENT, true, at(60));
    expect(decide).toThrow(TransactionsNotViewed);

    call.recordTransactionsViewed(AGENT, VIEW, at(40));
    call.recordTransactionDecision(AGENT, false, at(45));
    expect(decide).toThrow(TransactionsNotViewed);

    call.recordTransactionsViewed(AGENT, VIEW, at(50));
    call.recordTransactionLookupFailure(AGENT, at(55));
    expect(decide).toThrow(TransactionsNotViewed);
    expect(call.transactionCheckPassed).toBe(false);
  });

  test("who and when", () => {
    expect(() => ongoingGuest().assertCanCheckTransactions(AGENT)).toThrow(CallerNotVerified);
    expect(() => verifiedGuest().assertCanCheckTransactions(OTHER_AGENT)).toThrow(AgentNotAssigned);

    const ended = verifiedGuest();
    ended.endByCaller(at(60));
    expect(() => ended.assertCanCheckTransactions(AGENT)).toThrow(CallNotOngoing);

    const confirmed = verifiedGuest();
    confirmed.recordTransactionsViewed(AGENT, VIEW, at(40));
    confirmed.recordTransactionDecision(AGENT, true, at(50));
    expect(() => confirmed.assertCanCheckTransactions(AGENT)).toThrow(VerificationNotRequired);
  });

  test("the summary says whether the check passed", () => {
    const call = CallSession.restore({ ...verifiedGuest().snapshot(), id: 1 }, 0);
    expect(toCallSessionSummary(call).transactionCheckPassed).toBe(false);
    call.recordTransactionsViewed(AGENT, VIEW, at(40));
    call.recordTransactionDecision(AGENT, true, at(50));
    expect(toCallSessionSummary(call).transactionCheckPassed).toBe(true);
    expect(call.changedColumns().sort()).toEqual(["transactionsConfirmedAt", "transactionsViewedAt"]);
  });
});

describe("persistence hooks", () => {
  test("markSaved sets the id and the version used for the conditional update", () => {
    const call = authCall();
    call.ring(AGENT, at(1));
    call.markSaved(123);
    expect(call.id).toBe(123);
    expect(call.loadedVersion).toEqual({ status: "RINGING", verificationStatus: "LOGGED_IN", agentId: AGENT, heldAt: null });
  });

  test("pullEvents empties the pending list", () => {
    const call = authCall();
    expect(call.pullEvents()).toHaveLength(1);
    expect(call.pullEvents()).toHaveLength(0);
  });
});

test("BLOCK_CARD and FRAUD_REPORT are priority reasons (spec rule #13)", () => {
  expect(isPriorityReason("BLOCK_CARD")).toBe(true);
  expect(isPriorityReason("FRAUD_REPORT")).toBe(true);
  expect(isPriorityReason("GENERAL")).toBe(false);
});

test("FAILED_TRANSACTION is a priority reason", () => {
  expect(isPriorityReason("FAILED_TRANSACTION")).toBe(true);
});

describe("call context (PRD §7.2)", () => {
  const withContext = (context: Parameters<typeof CallSession.startAuthenticated>[0]["context"]) =>
    CallSession.startAuthenticated({ customerId: 1, deviceId: "dev-1", callReason: "GENERAL", context, now: T0 });

  test("is stored as key=value pairs in the CREATED detail and read back", () => {
    const call = withContext({ txRef: "TRX-99812", txType: "QRIS", txStatus: "PENDING", cardLast4: "1234" });
    const [created] = call.pullEvents();
    expect(created!.detail).toBe("txRef=TRX-99812;type=QRIS;status=PENDING;cardLast4=1234");
    expect(parseCallContext(created!.detail)).toEqual({ txRef: "TRX-99812", txType: "QRIS", txStatus: "PENDING", cardLast4: "1234" });
  });

  test("no context means no detail; unknown keys are ignored when reading", () => {
    expect(withContext(undefined).pullEvents()[0]!.detail).toBeNull();
    expect(withContext({}).pullEvents()[0]!.detail).toBeNull();
    expect(parseCallContext("other=1;txRef=A")).toEqual({ txRef: "A" });
    expect(parseCallContext(null)).toEqual({});
  });

  test("values that could corrupt the detail or hide a card number are rejected", () => {
    for (const bad of ["a;b", "a=b", "a\nb", "x".repeat(41), "5264123412341234", "1234567890123", "5264 1234 5678 9012", "  "]) {
      expect(() => withContext({ txRef: bad })).toThrow(InvalidCallInput);
    }
    expect(() => withContext({ cardLast4: "12345" })).toThrow(InvalidCallInput);
    expect(() => withContext({ cardLast4: "12ab" })).toThrow(InvalidCallInput);
    expect(withContext({ txRef: "TRX-123456789012" }).status).toBe("QUEUED"); // 12 digits is not a card number
    expect(withContext({ txRef: "x".repeat(40) }).status).toBe("QUEUED");
  });
});

describe("guest uuid", () => {
  test("a guest call can be created with the id its token carries", () => {
    const call = CallSession.startGuest({ uuid: "GUEST-TOKEN-UUID", deviceId: "d", guestName: "Budi", callReason: "GENERAL", now: T0 });
    expect(call.uuid.value).toBe("GUEST-TOKEN-UUID");
    expect(() => CallSession.startGuest({ uuid: "x".repeat(27), deviceId: "d", guestName: "Budi", callReason: "GENERAL", now: T0 })).toThrow(InvalidCallInput);
  });
});

describe("supervisor cancel and forced return to the queue", () => {
  test("a supervisor cancels a queued call: CANCELLED by SYSTEM, event actor SUPERVISOR", () => {
    const call = authCall();
    call.pullEvents();
    expect(call.cancelBySupervisor(12, at(5))).toBeNull();
    expect(call.snapshot()).toMatchObject({ status: "CANCELLED", endedBy: "SYSTEM", endedAt: at(5) });
    expect(call.pullEvents()).toEqual([{ type: "CANCELLED", actor: { type: "SUPERVISOR", id: 12 }, detail: null, occurredAt: at(5) }]);
  });

  test("a supervisor cancels a ringing call and learns which agent to free; ongoing calls cannot be cancelled", () => {
    const ringing = authCall();
    ringing.ring(AGENT, at(1));
    expect(ringing.cancelBySupervisor(12, at(2))).toBe(AGENT);
    expect(() => ongoingGuest().cancelBySupervisor(12, at(10))).toThrow(InvalidCallTransition);
  });

  test("returnToQueue keeps queued_at, clears the agent and names who forced it", () => {
    const call = authCall();
    call.ring(AGENT, at(1));
    call.pullEvents();
    expect(call.returnToQueue({ type: "ADMIN", id: 3 }, at(9), "forced offline")).toBe(AGENT);
    expect(call.snapshot()).toMatchObject({ status: "QUEUED", agentId: null, queuedAt: T0 });
    expect(call.pullEvents()).toEqual([{ type: "REJECTED", actor: { type: "ADMIN", id: 3 }, detail: `forced offline;agentId=${AGENT}`, occurredAt: at(9) }]);
    expect(() => call.returnToQueue({ type: "ADMIN", id: 3 }, at(10), "again")).toThrow(InvalidCallTransition);
  });
});

describe("connection events (PRD §4.4.C)", () => {
  test("media connected records the side and candidate; the caller's latest value wins, the agent's only fills a gap", () => {
    const call = ongoingGuest();
    call.recordMediaConnected("AGENT", "DIRECT", false, at(10));
    expect(call.candidateType).toBe("DIRECT");
    call.recordMediaConnected("CALLER", "RELAY", false, at(11));
    expect(call.candidateType).toBe("RELAY");
    call.recordMediaConnected("AGENT", "DIRECT", true, at(12));
    expect(call.candidateType).toBe("RELAY");
    call.recordMediaConnected("CALLER", "DIRECT", true, at(13));
    expect(call.candidateType).toBe("DIRECT");
    expect(call.pullEvents()).toEqual([
      { type: "MEDIA_CONNECTED", actor: { type: "AGENT", id: AGENT }, detail: "side=AGENT;candidate=DIRECT", occurredAt: at(10) },
      { type: "MEDIA_CONNECTED", actor: { type: "CALLER" }, detail: "side=CALLER;candidate=RELAY", occurredAt: at(11) },
      { type: "MEDIA_RECONNECTED", actor: { type: "AGENT", id: AGENT }, detail: "side=AGENT;candidate=DIRECT", occurredAt: at(12) },
      { type: "MEDIA_RECONNECTED", actor: { type: "CALLER" }, detail: "side=CALLER;candidate=DIRECT", occurredAt: at(13) },
    ]);
  });

  test("disconnect and reconnect events carry the side only", () => {
    const call = ongoingGuest();
    call.recordMediaDisconnected("CALLER", at(10));
    call.recordSignalingDisconnected("AGENT", at(11));
    call.recordSignalingReconnected("AGENT", at(12));
    expect(call.pullEvents().map((e) => [e.type, e.actor.type, e.detail])).toEqual([
      ["MEDIA_DISCONNECTED", "CALLER", "side=CALLER"],
      ["SIGNALING_DISCONNECTED", "AGENT", "side=AGENT"],
      ["SIGNALING_RECONNECTED", "AGENT", "side=AGENT"],
    ]);
  });

  test("only an ONGOING call records them", () => {
    expect(() => guestCall().recordMediaDisconnected("CALLER", at(1))).toThrow(CallNotOngoing);
    const ended = ongoingGuest();
    ended.endByCaller(at(20));
    expect(() => ended.recordSignalingDisconnected("CALLER", at(21))).toThrow(CallNotOngoing);
  });
});

describe("consent and ticket events", () => {
  test("consent is recorded for an ongoing call only, by the caller, with the text version", () => {
    const call = ongoingGuest();
    call.recordRecordingConsent("DECLINED", "v1.0", at(10));
    expect(call.pullEvents()).toEqual([{ type: "RECORDING_CONSENT_DECLINED", actor: { type: "CALLER" }, detail: "textVersion=v1.0", occurredAt: at(10) }]);
    expect(call.status).toBe("ONGOING"); // declining never ends the call
    expect(() => guestCall().recordRecordingConsent("GIVEN", "v1.0", at(1))).toThrow(CallNotOngoing);
  });

  test("a ticket can be recorded in every status, including after the call ended", () => {
    for (const call of [authCall(), ongoingGuest()]) {
      call.pullEvents();
      call.recordTicketCreated({ type: "AGENT", id: AGENT }, "TKT-20261207-0042", at(50));
      expect(call.pullEvents()).toEqual([{ type: "TICKET_CREATED", actor: { type: "AGENT", id: AGENT }, detail: "ticket=TKT-20261207-0042", occurredAt: at(50) }]);
    }
    const ended = ongoingGuest();
    ended.endByAgent(AGENT, at(30));
    ended.pullEvents();
    ended.recordTicketCreated({ type: "SUPERVISOR", id: 4 }, "TKT-1", at(40));
    expect(ended.pullEvents()[0]).toMatchObject({ type: "TICKET_CREATED", actor: { type: "SUPERVISOR", id: 4 } });
  });
});

describe("staff tickets need a known caller", () => {
  test("an answered guest must be verified first; LOGGED_IN and VERIFIED pass, also after the call ended", () => {
    const unverified = ongoingGuest();
    expect(() => unverified.assertCanCreateStaffTicket()).toThrow(CallerNotVerified);

    const locked = ongoingGuest();
    for (let i = 0; i < 3; i++) locked.recordVerificationFailure(AGENT, at(10 + i));
    expect(() => locked.assertCanCreateStaffTicket()).toThrow(CallerNotVerified);

    const verified = ongoingGuest();
    verified.recordVerificationSuccess(AGENT, 42, at(10));
    verified.endByAgent(AGENT, at(20));
    expect(() => verified.assertCanCreateStaffTicket()).not.toThrow();

    const logged = authCall();
    logged.ring(AGENT, at(1));
    logged.answer(AGENT, at(5));
    expect(() => logged.assertCanCreateStaffTicket()).not.toThrow();
  });

  test("a call nobody answered had nobody to verify: a callback ticket is allowed", () => {
    const missed = guestCall();
    missed.markMissed(at(30));
    expect(() => missed.assertCanCreateStaffTicket()).not.toThrow();
    expect(() => guestCall().assertCanCreateStaffTicket()).not.toThrow(); // still QUEUED
  });
});

describe("changed columns (what the repository may UPDATE)", () => {
  const stored = () => CallSession.restore(ongoingGuest().snapshot(), 0);

  test("a new call has none (it is an INSERT)", () => {
    expect(authCall().changedColumns()).toEqual([]);
  });

  test("only the columns that differ are reported, so unrelated updates do not overwrite each other", () => {
    const notes = stored();
    notes.updateNotes(AGENT, "catatan");
    expect(notes.changedColumns()).toEqual(["agentNotes"]);

    const media = stored();
    media.recordMediaConnected("CALLER", "RELAY", false, at(40));
    expect(media.changedColumns()).toEqual(["candidateType"]);

    const events = stored();
    events.recordMediaDisconnected("CALLER", at(41));
    expect(events.changedColumns()).toEqual([]);

    const ended = stored();
    ended.endByAgent(AGENT, at(60));
    expect(ended.changedColumns().sort()).toEqual(["durationSec", "endedAt", "endedBy", "status"]);
  });

  test("markSaved resets the baseline", () => {
    const call = stored();
    call.updateNotes(AGENT, "x");
    call.markSaved(1);
    expect(call.changedColumns()).toEqual([]);
  });
});

describe("recording events", () => {
  test("recordRecordingStarted on an ongoing call records RECORDING_STARTED by SYSTEM", () => {
    const call = ongoingGuest();
    call.recordRecordingStarted(at(10));
    expect(call.pullEvents()).toEqual([{ type: "RECORDING_STARTED", actor: { type: "SYSTEM" }, detail: null, occurredAt: at(10) }]);
  });

  test("recordRecordingStarted is refused unless the call is ONGOING", () => {
    expect(() => authCall().recordRecordingStarted(at(1))).toThrow(CallNotOngoing);
    const ended = ongoingGuest();
    ended.endByAgent(AGENT, at(20));
    expect(() => ended.recordRecordingStarted(at(21))).toThrow(CallNotOngoing);
  });

  test("recordRecordingStopped records the result and a bounded detail, in any status", () => {
    const call = ongoingGuest();
    call.endByAgent(AGENT, at(20));
    call.pullEvents();
    call.recordRecordingStopped("STORED", "  ok  ", at(25));
    call.recordRecordingStopped("FAILED", "x".repeat(500), at(26));
    call.recordRecordingStopped("EMPTY", null, at(27));
    const [stored, failed, empty] = call.pullEvents();
    expect(stored).toMatchObject({ type: "RECORDING_STOPPED", actor: { type: "SYSTEM" }, detail: "result=STORED;ok" });
    expect(failed!.detail).toBe(`result=FAILED;${"x".repeat(200)}`);
    expect(empty!.detail).toBe("result=EMPTY");
  });
});

describe("hold and resume", () => {
  test("hold and resume happy path emit HOLD_STARTED and HOLD_ENDED with heldSec", () => {
    const call = ongoingGuest();
    expect(call.isOnHold).toBe(false);
    expect(call.heldAt).toBeNull();

    call.hold(AGENT, at(20));
    expect(call.isOnHold).toBe(true);
    expect(call.heldAt).toEqual(at(20));
    expect(call.status).toBe("ONGOING");
    expect(call.pullEvents()).toEqual([{ type: "HOLD_STARTED", actor: { type: "AGENT", id: AGENT }, detail: null, occurredAt: at(20) }]);

    call.resume(AGENT, at(55));
    expect(call.isOnHold).toBe(false);
    expect(call.heldAt).toBeNull();
    expect(call.pullEvents()).toEqual([{ type: "HOLD_ENDED", actor: { type: "AGENT", id: AGENT }, detail: "heldSec=35", occurredAt: at(55) }]);
  });

  test("hold and resume enforce status, assigned agent, and hold flag", () => {
    const queued = authCall();
    expect(() => queued.hold(AGENT, at(1))).toThrow(CallNotOngoing);
    expect(() => queued.assertCanHold(AGENT)).toThrow(CallNotOngoing);
    expect(() => queued.resume(AGENT, at(1))).toThrow(CallNotOngoing);
    expect(() => queued.assertCanResume(AGENT)).toThrow(CallNotOngoing);

    const call = ongoingGuest();
    expect(() => call.hold(OTHER_AGENT, at(10))).toThrow(AgentNotAssigned);
    expect(() => call.resume(OTHER_AGENT, at(10))).toThrow(AgentNotAssigned);
    expect(() => call.resume(AGENT, at(10))).toThrow(CallNotOnHold);

    call.hold(AGENT, at(10));
    expect(() => call.hold(AGENT, at(15))).toThrow(CallAlreadyOnHold);
    expect(() => call.assertCanHold(AGENT)).toThrow(CallAlreadyOnHold);
    expect(() => call.resume(OTHER_AGENT, at(15))).toThrow(AgentNotAssigned);
  });

  test("ending or failing a held call closes the hold before the final event", () => {
    const byAgent = ongoingGuest();
    byAgent.hold(AGENT, at(20));
    byAgent.pullEvents();
    byAgent.endByAgent(AGENT, at(50), "done");
    expect(byAgent.isOnHold).toBe(false);
    expect(byAgent.heldAt).toBeNull();
    expect(byAgent.pullEvents()).toEqual([
      { type: "HOLD_ENDED", actor: { type: "AGENT", id: AGENT }, detail: "heldSec=30;reason=CALL_ENDED", occurredAt: at(50) },
      { type: "ENDED", actor: { type: "AGENT", id: AGENT }, detail: null, occurredAt: at(50) },
    ]);

    const byCaller = ongoingGuest();
    byCaller.hold(AGENT, at(20));
    byCaller.pullEvents();
    byCaller.endByCaller(at(32));
    expect(byCaller.isOnHold).toBe(false);
    expect(byCaller.pullEvents()).toEqual([
      { type: "HOLD_ENDED", actor: { type: "CALLER" }, detail: "heldSec=12;reason=CALL_ENDED", occurredAt: at(32) },
      { type: "ENDED", actor: { type: "CALLER" }, detail: null, occurredAt: at(32) },
    ]);

    const failed = ongoingGuest();
    failed.hold(AGENT, at(20));
    failed.pullEvents();
    failed.markFailed(at(65), "grace expired");
    expect(failed.isOnHold).toBe(false);
    expect(failed.pullEvents()).toEqual([
      { type: "HOLD_ENDED", actor: { type: "SYSTEM" }, detail: "heldSec=45;reason=CALL_ENDED", occurredAt: at(65) },
      { type: "FAILED", actor: { type: "SYSTEM" }, detail: "grace expired", occurredAt: at(65) },
    ]);
  });

  test("heldSec clamps at 0 if clock skews backward, and heldAt participates in loadedVersion and changedColumns", () => {
    const call = CallSession.restore(ongoingGuest().snapshot(), 0);
    expect(call.loadedVersion?.heldAt).toBeNull();
    call.hold(AGENT, at(20));
    expect(call.changedColumns()).toEqual(["heldAt"]);
    call.pullEvents();
    call.markSaved(1);
    expect(call.loadedVersion?.heldAt).toEqual(at(20));
    expect(call.changedColumns()).toEqual([]);

    call.resume(AGENT, at(15));
    expect(call.pullEvents()[0]?.detail).toBe("heldSec=0");
    expect(call.changedColumns()).toEqual(["heldAt"]);
  });

  test("agent actions remain allowed while the call is on hold", () => {
    const call = ongoingGuest();
    call.hold(AGENT, at(10));
    expect(() => call.assertCanVerify(AGENT)).not.toThrow();
    call.recordVerificationSuccess(AGENT, 42, at(15));
    call.recordTransactionsViewed(AGENT, { via: "ACCOUNT", count: 1 }, at(16));
    call.recordTransactionDecision(AGENT, true, at(17));
    expect(() => call.assertCanPerform(AGENT, "BLOCK_CARD")).not.toThrow();
    call.updateNotes(AGENT, "checking card");
    expect(call.isOnHold).toBe(true);
  });
});

describe("shareLocation", () => {
  const POS = { latitude: -6.2023456789, longitude: 106.8186, accuracy: 12.34, capturedAt: T0 };

  test("works while QUEUED, RINGING and ONGOING", () => {
    const queued = authCall();
    const ringing = authCall();
    ringing.ring(AGENT, at(1));
    const ongoing = ongoingGuest();

    for (const call of [queued, ringing, ongoing]) {
      expect(call.location).toBeNull();
      call.shareLocation(POS, at(10));
      expect(call.location).toEqual({ latitude: -6.202346, longitude: 106.8186, accuracy: 12.3, capturedAt: T0, sharedAt: at(10) });
    }
  });

  test("records LOCATION_SHARED once, without coordinates", () => {
    const call = authCall();
    call.pullEvents();
    call.shareLocation(POS, at(10));
    call.shareLocation({ latitude: 1, longitude: 2, accuracy: null, capturedAt: at(19) }, at(20));

    expect(call.pullEvents()).toEqual([{ type: "LOCATION_SHARED", actor: { type: "CALLER" }, detail: null, occurredAt: at(10) }]);
    expect(call.location).toEqual({ latitude: 1, longitude: 2, accuracy: null, capturedAt: at(19), sharedAt: at(20) });
  });

  test("a capturedAt in the future becomes the server time", () => {
    const call = authCall();
    call.shareLocation({ ...POS, capturedAt: at(3600) }, at(10));
    expect(call.location?.capturedAt).toEqual(at(10));
  });

  test("refuses a call that is over", () => {
    const ended = ongoingGuest();
    ended.endByCaller(at(30));
    const cancelled = authCall();
    cancelled.cancelByCaller(at(30));
    const missed = authCall();
    missed.markMissed(at(30));
    const failed = ongoingGuest();
    failed.markFailed(at(30));

    for (const call of [ended, cancelled, missed, failed]) {
      expect(() => call.shareLocation(POS, at(40))).toThrow(CallAlreadyEnded);
      expect(call.location).toBeNull();
    }
  });

  test("refuses impossible values", () => {
    const bad = [
      { latitude: 90.1 },
      { longitude: -180.1 },
      { latitude: Number.NaN },
      { accuracy: -1 },
      { accuracy: 10_000_000 }, // does not fit location_accuracy NUMBER(8,1)
      { capturedAt: new Date("nonsense") },
    ];
    for (const change of bad) {
      const call = authCall();
      expect(() => call.shareLocation({ ...POS, ...change }, at(10))).toThrow(InvalidCallInput);
      expect(call.location).toBeNull();
    }
  });

  test("never reaches the summary", () => {
    const call = CallSession.restore({ ...ongoingGuest().snapshot(), id: 1 }, 0);
    call.shareLocation(POS, at(10));
    const leaked = Object.keys(toCallSessionSummary(call)).filter((key) => /location|latitude|longitude/i.test(key));
    expect(leaked).toEqual([]);
  });
});
