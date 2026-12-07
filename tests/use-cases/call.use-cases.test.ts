import { describe, expect, test } from "bun:test";
import type { Transaction, Tx } from "../../src/repositories/types";
import { CallSession, CallUuid } from "../../src/entities/call/call-session.entity";
import { AgentNotAssigned, CallerNotVerified, VerificationLimitReached } from "../../src/entities/call/call.errors";
import { Staff } from "../../src/entities/staff/staff.entity";
import type { CoreBankingClient, VerifyCustomerResult } from "../../src/gateways/core-banking/core-banking.client";
import { setupLogger } from "../../src/shared/logger";
import { makeCallUseCases, type CallerIdentity } from "../../src/use-cases/call.use-cases";
import { makeCustomerUseCases } from "../../src/use-cases/customer.use-cases";
import { FakeCallSessionRepository } from "../fakes/call-session-repository.fake";
import { FakeCustomerRepository } from "../fakes/customer-repository.fake";
import { FakeStaffRepository } from "../fakes/staff-repository.fake";

setupLogger("silent");

const T0 = new Date("2026-12-02T08:00:00Z");
const tx = {} as Tx; // fakes ignore it
const AGENT = 7;

class FakeCoreBanking implements CoreBankingClient {
  verifyResults: VerifyCustomerResult[] = [];
  calls: string[] = [];
  blockInputs: unknown[] = [];
  async verifyCustomer() {
    this.calls.push("verify");
    return this.verifyResults.shift() ?? { match: false };
  }
  async listCards(cif: string) {
    this.calls.push(`cards:${cif}`);
    return [{ id: 501, cardType: "DEBIT", maskedNumber: "**** 1234", status: "ACTIVE", maskedAccountNumber: "******5678" }];
  }
  async blockCard(input: Parameters<CoreBankingClient["blockCard"]>[0]) {
    this.calls.push("block");
    this.blockInputs.push(input);
    return { blockRef: "BLK-1", blockedAt: T0 };
  }
}

/** The call use cases built with fakes, the same way use-cases/index.ts builds the real ones. */
function make(opts: { now?: () => Date; ringTimeoutMs?: number; missedTimeoutMs?: number } = {}) {
  const callSessionRepository = new FakeCallSessionRepository();
  const customerRepository = new FakeCustomerRepository();
  const staffRepository = new FakeStaffRepository();
  const coreBanking = new FakeCoreBanking();
  const transaction: Transaction = async (fn) => {
    const savedCalls = new Map(
      [...callSessionRepository.rows.entries()].map(([k, v]) => [
        k,
        { call: CallSession.restore(v.call.snapshot(), v.failed), failed: v.failed },
      ]),
    );
    const savedEvents = [...callSessionRepository.events];
    const savedStaff = new Map([...staffRepository.rows.entries()].map(([k, v]) => [k, Staff.restore(v.snapshot())]));
    try {
      return await fn(tx);
    } catch (err) {
      callSessionRepository.rows = savedCalls;
      callSessionRepository.events = savedEvents;
      staffRepository.rows = savedStaff;
      throw err;
    }
  };
  const clock = opts.now ?? (() => T0);
  const { upsertCustomer } = makeCustomerUseCases({ customerRepository, callSessionRepository, transaction, clock });
  const callUseCases = makeCallUseCases({
    callSessionRepository,
    customerRepository,
    staffRepository,
    coreBanking,
    upsertCustomer,
    transaction,
    clock,
    ringTimeoutMs: opts.ringTimeoutMs,
    missedTimeoutMs: opts.missedTimeoutMs,
  });
  return { repo: callSessionRepository, customerRepository, staffRepository, core: coreBanking, upsertCustomer, ...callUseCases };
}

const NADIA: CallerIdentity = {
  type: "AUTHENTICATED",
  cif: "SIM-CIF-01",
  wondrUserId: "SIM-USER-01",
  fullName: "Nadia Putri",
  phone: "0811",
  deviceId: "dev-1",
};
const GUEST: CallerIdentity = { type: "GUEST", deviceId: "dev-2", guestName: "Budi", guestPhone: null };
const ANSWERS = { phone: "0812", birthDate: "1990-01-01", motherMaidenName: "Siti" };

describe("startCall", () => {
  test("authenticated call upserts the customer and saves a QUEUED call + CREATED event", async () => {
    const { startCall, repo, customerRepository } = make();
    const call = await startCall({ caller: NADIA, callReason: "GENERAL" });
    expect(call).toMatchObject({ status: "QUEUED", verificationStatus: "LOGGED_IN", customerId: 1, deviceId: "dev-1" });
    expect(customerRepository.rows.get("SIM-CIF-01")?.fullName).toBe("Nadia Putri");
    expect(repo.eventTypes()).toEqual(["CREATED"]);
  });

  test("second active call for the same customer or device is a 409 (spec rule #1)", async () => {
    const { startCall } = make();
    await startCall({ caller: NADIA, callReason: "GENERAL" });
    await expect(startCall({ caller: { ...NADIA, deviceId: "other" }, callReason: "GENERAL" })).rejects.toMatchObject({ status: 409 });
    await startCall({ caller: GUEST, callReason: "BLOCK_CARD" });
    await expect(startCall({ caller: { ...GUEST, guestName: "X" }, callReason: "GENERAL" })).rejects.toMatchObject({ status: 409 });
  });

  test("a finished call does not block a new one", async () => {
    const { startCall, cancelCall } = make();
    const first = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await cancelCall({ caller: GUEST, uuid: first.uuid });
    expect((await startCall({ caller: GUEST, callReason: "GENERAL" })).status).toBe("QUEUED");
  });
});

describe("caller actions", () => {
  test("another caller's call looks missing (404) and stays unchanged", async () => {
    const { startCall, cancelCall, repo } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await expect(cancelCall({ caller: { ...GUEST, deviceId: "dev-x" }, uuid: call.uuid })).rejects.toMatchObject({ status: 404 });
    const other: CallerIdentity = { ...NADIA, deviceId: "dev-2" }; // same device, wrong caller type
    await expect(cancelCall({ caller: other, uuid: call.uuid })).rejects.toMatchObject({ status: 404 });
    expect(repo.rows.get(call.uuid)!.call.status).toBe("QUEUED");
  });

  test("authenticated ownership is checked by customer, not only device", async () => {
    const { startCall, getQueuePosition, upsertCustomer } = make();
    const call = await startCall({ caller: NADIA, callReason: "GENERAL" });
    await upsertCustomer(tx, { cif: "SIM-CIF-02", fullName: "Andi" });
    await expect(getQueuePosition({ caller: { ...NADIA, cif: "SIM-CIF-02" }, uuid: call.uuid })).rejects.toMatchObject({ status: 404 });
    expect(await getQueuePosition({ caller: NADIA, uuid: call.uuid })).toEqual({ status: "QUEUED", position: 1 });
  });

  test("queue position is null once the call left the queue", async () => {
    const { startCall, getQueuePosition, repo } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    repo.ring(call.uuid, AGENT);
    expect(await getQueuePosition({ caller: GUEST, uuid: call.uuid })).toEqual({ status: "RINGING", position: null });
  });

  test("hang-up during the call ends it by the caller", async () => {
    const { startCall, hangUpCall, repo } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    repo.answered(call.uuid, AGENT);
    expect(await hangUpCall({ caller: GUEST, uuid: call.uuid })).toMatchObject({ status: "ENDED", endedBy: "CALLER" });
  });
});

describe("agent actions", () => {
  test("answer and end with notes, events saved in order", async () => {
    const { startCall, answerCall, endCall, repo } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    repo.ring(call.uuid, AGENT);
    await answerCall({ agentId: AGENT, uuid: call.uuid });
    const ended = await endCall({ agentId: AGENT, uuid: call.uuid, notes: "Kartu diblokir" });
    expect(ended).toMatchObject({ status: "ENDED", endedBy: "AGENT", agentNotes: "Kartu diblokir" });
    expect(repo.eventTypes()).toEqual(["CREATED", "ANSWERED", "ENDED"]);
  });

  test("unknown call is 404", async () => {
    const { answerCall, getCall } = make();
    await expect(answerCall({ agentId: AGENT, uuid: "NOPE" })).rejects.toMatchObject({ status: 404 });
    await expect(getCall({ uuid: "NOPE" })).rejects.toMatchObject({ status: 404 });
  });

  test("a change based on a stale load is a 409 conflict", async () => {
    const { startCall, answerCall, repo } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    repo.ring(call.uuid, AGENT);
    const original = repo.save.bind(repo);
    // Another request cancels the call between our load and our save.
    repo.save = async (t, c) => {
      repo.rows.get(c.uuid.value)!.call.cancelByCaller(T0);
      repo.save = original;
      return original(t, c);
    };
    await expect(answerCall({ agentId: AGENT, uuid: call.uuid })).rejects.toMatchObject({ status: 409 });
  });
});

describe("verifyCaller (spec §8)", () => {
  test("rejected before core banking when the agent is not on the call", async () => {
    const { startCall, verifyCaller, repo, core } = make();
    const call = await startCall({ caller: GUEST, callReason: "BLOCK_CARD" });
    repo.answered(call.uuid, AGENT);
    await expect(verifyCaller({ agentId: 99, uuid: call.uuid, answers: ANSWERS })).rejects.toBeInstanceOf(AgentNotAssigned);
    expect(core.calls).toEqual([]);
  });

  test("match links the call to the upserted customer", async () => {
    const { startCall, verifyCaller, repo, core, customerRepository } = make();
    const call = await startCall({ caller: GUEST, callReason: "BLOCK_CARD" });
    repo.answered(call.uuid, AGENT);
    core.verifyResults = [{ match: true, cif: "SIM-CIF-02", wondrUserId: null, fullName: "Andi Pratama", phone: "0812" }];

    expect(await verifyCaller({ agentId: AGENT, uuid: call.uuid, answers: ANSWERS })).toEqual({
      match: true,
      verificationStatus: "VERIFIED",
      attemptsLeft: 3,
    });
    const stored = repo.rows.get(call.uuid)!.call;
    expect(stored.customerId).toBe(customerRepository.rows.get("SIM-CIF-02")!.id);
    expect(stored.snapshot()).toMatchObject({ verifiedBy: AGENT, verifiedAt: T0 });
  });

  test("3 failures lock verification; the 4th attempt never reaches core banking", async () => {
    const { startCall, verifyCaller, repo, core } = make();
    const call = await startCall({ caller: GUEST, callReason: "BLOCK_CARD" });
    repo.answered(call.uuid, AGENT);
    const attempt = () => verifyCaller({ agentId: AGENT, uuid: call.uuid, answers: ANSWERS });

    expect(await attempt()).toEqual({ match: false, verificationStatus: "UNVERIFIED", attemptsLeft: 2 });
    await attempt();
    expect(await attempt()).toEqual({ match: false, verificationStatus: "FAILED", attemptsLeft: 0 });
    await expect(attempt()).rejects.toBeInstanceOf(VerificationLimitReached);
    expect(core.calls).toEqual(["verify", "verify", "verify"]);
    expect(repo.events.filter((e) => e.event.type === "VERIFICATION_FAILED")).toHaveLength(3);
  });

  test("verification answers are not stored in events", async () => {
    const { startCall, verifyCaller, repo } = make();
    const call = await startCall({ caller: GUEST, callReason: "BLOCK_CARD" });
    repo.answered(call.uuid, AGENT);
    await verifyCaller({ agentId: AGENT, uuid: call.uuid, answers: ANSWERS });
    const details = JSON.stringify(repo.events.map((e) => e.event.detail));
    expect(details).not.toContain("1990-01-01");
    expect(details).not.toContain("Siti");
  });
});

describe("card actions", () => {
  test("unverified guest cannot list or block cards; core banking is not called", async () => {
    const { startCall, listCallerCards, blockCard, repo, core } = make();
    const call = await startCall({ caller: GUEST, callReason: "BLOCK_CARD" });
    repo.answered(call.uuid, AGENT);
    await expect(listCallerCards({ agentId: AGENT, uuid: call.uuid })).rejects.toBeInstanceOf(CallerNotVerified);
    await expect(blockCard({ agentId: AGENT, uuid: call.uuid, cardId: 501, reason: "LOST" })).rejects.toBeInstanceOf(CallerNotVerified);
    expect(core.calls).toEqual([]);
  });

  test("logged-in caller: block goes to core banking with the call's CIF and uuid, then CARD_BLOCKED is recorded", async () => {
    const { startCall, listCallerCards, blockCard, repo, core } = make();
    const call = await startCall({ caller: NADIA, callReason: "BLOCK_CARD" });
    repo.answered(call.uuid, AGENT);

    expect(await listCallerCards({ agentId: AGENT, uuid: call.uuid })).toHaveLength(1);
    expect(await blockCard({ agentId: AGENT, uuid: call.uuid, cardId: 501, reason: "LOST" })).toEqual({
      cardId: 501,
      blockRef: "BLK-1",
      blockedAt: T0,
    });
    expect(core.calls).toEqual(["cards:SIM-CIF-01", "block"]);
    expect(core.blockInputs[0]).toEqual({ cardId: 501, cif: "SIM-CIF-01", reason: "LOST", blockedByRef: "CS-AGENT-7", sourceRef: call.uuid });
    expect(repo.events.at(-1)?.event).toMatchObject({ type: "CARD_BLOCKED", detail: "cardId=501 blockRef=BLK-1" });
  });

  test("fraud report is recorded as an event", async () => {
    const { startCall, reportFraud, repo } = make();
    const call = await startCall({ caller: NADIA, callReason: "FRAUD_REPORT" });
    repo.answered(call.uuid, AGENT);
    await reportFraud({ agentId: AGENT, uuid: call.uuid, summary: "Transfer tidak dikenal" });
    expect(repo.events.at(-1)?.event).toMatchObject({ type: "FRAUD_REPORTED", detail: "Transfer tidak dikenal" });
  });
});

describe("dispatchNextCall, agent release (rule #15), and timeout sweeps", () => {
  async function seedAgent(staffRepository: FakeStaffRepository, email: string, code: string, availableAt: Date | null) {
    const s = Staff.register({ fullName: code, email, passwordHash: "$2b$10$hash", role: "AGENT", employeeCode: code, now: T0 });
    if (availableAt) s.setAvailability("AVAILABLE", availableAt);
    await staffRepository.save(tx, s);
    return s.id!;
  }

  test("dispatches priority reasons ahead of older general calls and picks longest-idle AVAILABLE agent", async () => {
    let now = T0;
    const { startCall, dispatchNextCall, staffRepository, repo } = make({ now: () => now });

    // Queue two calls while no agents are online yet
    const general = await startCall({ caller: GUEST, callReason: "GENERAL" });
    now = new Date(T0.getTime() + 10_000);
    const urgent = await startCall({ caller: NADIA, callReason: "BLOCK_CARD" });

    // Bring two agents online: agent2 has been idle longer than agent1
    const agent1 = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", new Date(T0.getTime() + 5_000));
    const agent2 = await seedAgent(staffRepository, "a2@bni.co.id", "EMP-02", new Date(T0.getTime() + 1_000));

    now = new Date(T0.getTime() + 20_000);
    const first = await dispatchNextCall();
    expect(first).toMatchObject({ uuid: urgent.uuid, status: "RINGING", agentId: agent2 });
    expect(staffRepository.rows.get(agent2)!.snapshot().agent?.availability).toBe("BUSY");

    const second = await dispatchNextCall();
    expect(second).toMatchObject({ uuid: general.uuid, status: "RINGING", agentId: agent1 });
    expect(staffRepository.rows.get(agent1)!.snapshot().agent?.availability).toBe("BUSY");

    expect(await dispatchNextCall()).toBeNull();
    expect(repo.events.filter((e) => e.event.type === "RINGING")).toHaveLength(2);
  });

  test("retries optimistic-lock conflicts during dispatch and rolls back partial writes", async () => {
    const { startCall, dispatchNextCall, staffRepository, repo } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);

    // First save fails with 409 conflict; second attempt succeeds cleanly
    repo.conflictOnNextSave = true;
    const dispatched = await dispatchNextCall();
    expect(dispatched).toMatchObject({ uuid: call.uuid, status: "RINGING", agentId });
    expect(staffRepository.rows.get(agentId)!.snapshot().agent?.availability).toBe("BUSY");
  });

  test("startCall auto-dispatches when an agent is AVAILABLE; reject/cancel/hangUp/end free the agent and trigger next dispatch", async () => {
    let now = T0;
    const { startCall, rejectCall, cancelCall, answerCall, hangUpCall, endCall, getCall, staffRepository } = make({
      now: () => now,
    });
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);

    // 1. startCall returns QUEUED from creation and immediately dispatches to RINGING
    const c1 = await startCall({ caller: GUEST, callReason: "GENERAL" });
    expect(c1.status).toBe("QUEUED");
    expect(await getCall({ uuid: c1.uuid })).toMatchObject({ status: "RINGING", agentId });
    expect(staffRepository.rows.get(agentId)!.snapshot().agent?.availability).toBe("BUSY");

    // Queue a second urgent call while agent is BUSY
    now = new Date(T0.getTime() + 1_000);
    const c2 = await startCall({ caller: NADIA, callReason: "FRAUD_REPORT" });
    expect((await getCall({ uuid: c2.uuid })).status).toBe("QUEUED");

    // 2. rejectCall frees agent, returns c1 to QUEUED, and post-commit dispatches higher-priority c2!
    now = new Date(T0.getTime() + 2_000);
    await rejectCall({ agentId, uuid: c1.uuid });
    expect((await getCall({ uuid: c1.uuid })).status).toBe("QUEUED");
    expect(await getCall({ uuid: c2.uuid })).toMatchObject({ status: "RINGING", agentId });

    // 3. cancelCall while RINGING frees agent and dispatches waiting c1
    now = new Date(T0.getTime() + 3_000);
    await cancelCall({ caller: NADIA, uuid: c2.uuid });
    expect(await getCall({ uuid: c1.uuid })).toMatchObject({ status: "RINGING", agentId });

    // 4. answerCall + hangUpCall frees agent back to AVAILABLE
    now = new Date(T0.getTime() + 4_000);
    await answerCall({ agentId, uuid: c1.uuid });
    now = new Date(T0.getTime() + 10_000);
    await hangUpCall({ caller: GUEST, uuid: c1.uuid });
    expect(staffRepository.rows.get(agentId)!.snapshot().agent?.availability).toBe("AVAILABLE");

    // 5. answerCall + endCall frees agent back to AVAILABLE
    now = new Date(T0.getTime() + 11_000);
    const c3 = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await answerCall({ agentId, uuid: c3.uuid });
    now = new Date(T0.getTime() + 20_000);
    await endCall({ agentId, uuid: c3.uuid, notes: "Resolved" });
    expect(staffRepository.rows.get(agentId)!.snapshot().agent?.availability).toBe("AVAILABLE");
  });

  test("timeOutRingingCalls returns expired RINGING calls to QUEUED and frees agents; markMissedCalls marks stale QUEUED calls MISSED", async () => {
    let now = T0;
    const { startCall, timeOutRingingCalls, markMissedCalls, getCall, staffRepository } = make({
      now: () => now,
      ringTimeoutMs: 30_000,
      missedTimeoutMs: 300_000,
    });
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);

    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    expect((await getCall({ uuid: call.uuid })).status).toBe("RINGING");

    // Before 30s cutoff: nothing times out
    now = new Date(T0.getTime() + 20_000);
    expect(await timeOutRingingCalls()).toBe(0);

    // Past 30s cutoff: RINGING -> QUEUED and agent -> AVAILABLE
    now = new Date(T0.getTime() + 31_000);
    expect(await timeOutRingingCalls()).toBe(1);
    expect(await getCall({ uuid: call.uuid })).toMatchObject({ status: "QUEUED", agentId: null });
    expect(staffRepository.rows.get(agentId)!.snapshot().agent?.availability).toBe("AVAILABLE");

    // Past 5m missed cutoff: QUEUED -> MISSED
    now = new Date(T0.getTime() + 301_000);
    expect(await markMissedCalls()).toBe(1);
    expect(await getCall({ uuid: call.uuid })).toMatchObject({ status: "MISSED", endedBy: "SYSTEM" });
  });
});
