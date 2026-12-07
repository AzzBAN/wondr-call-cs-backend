import { describe, expect, test } from "bun:test";
import { CALL_STATUSES, CallSession, CallUuid, canTransition, isFinal, isPriorityReason } from "../../src/entities/call/call-session.entity";
import {
  AgentNotAssigned,
  CallerNotVerified,
  CallNotOngoing,
  InvalidCallInput,
  InvalidCallTransition,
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

  test("guest name is required and length-checked (spec rule #3)", () => {
    expect(() =>
      CallSession.startGuest({ deviceId: "d", guestName: "  ", callReason: "GENERAL", now: T0 }),
    ).toThrow(InvalidCallInput);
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
      "attempt 1 of 3",
      "attempt 2 of 3",
      "attempt 3 of 3",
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
    const call = ongoingGuest();
    call.recordVerificationSuccess(AGENT, 42, at(30));
    call.pullEvents();
    call.recordCardBlocked(AGENT, 501, "BLK-123", at(40));
    const [event] = call.pullEvents();
    expect(event).toMatchObject({ type: "CARD_BLOCKED", detail: "cardId=501 blockRef=BLK-123" });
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

describe("persistence hooks", () => {
  test("markSaved sets the id and the version used for the conditional update", () => {
    const call = authCall();
    call.ring(AGENT, at(1));
    call.markSaved(123);
    expect(call.id).toBe(123);
    expect(call.loadedVersion).toEqual({ status: "RINGING", verificationStatus: "LOGGED_IN" });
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
