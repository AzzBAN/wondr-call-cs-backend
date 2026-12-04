import { describe, expect, test } from "bun:test";
import type { CallSessionRepository } from "../../src/repositories/call-sessions.repo";
import type { Transaction, Tx } from "../../src/repositories/types";
import { CallSession, CallUuid, isActive, toCallSessionSummary } from "../../src/entities/call-session.entity";
import type { CallEvent } from "../../src/entities/call-session.events";
import { AgentNotAssigned, CallerNotVerified, VerificationLimitReached } from "../../src/entities/call.errors";
import type { CoreBankingClient, VerifyCustomerResult } from "../../src/gateways/core-banking/core-banking.client";
import { conflict } from "../../src/shared/app-error";
import { setupLogger } from "../../src/shared/logger";
import { makeCallUseCases, type CallerIdentity } from "../../src/use-cases/call.use-cases";
import { makeCustomerUseCases } from "../../src/use-cases/customer.use-cases";
import { FakeCustomerRepository } from "../fakes/customer-repository.fake";

setupLogger("silent");

const T0 = new Date("2026-12-02T08:00:00Z");
const tx = {} as Tx; // fakes ignore it
const AGENT = 7;

/** In-memory stand-in for the Oracle callSessionRepository, with the same conditional-update semantics. */
class FakeCallSessionRepository implements CallSessionRepository {
  rows = new Map<string, { call: CallSession; failed: number }>();
  events: { callId: number; event: CallEvent }[] = [];
  nextId = 1;

  async findByUuid(_tx: Tx, uuid: CallUuid) {
    const row = this.rows.get(uuid.value);
    return row ? CallSession.restore(row.call.snapshot(), row.failed) : null;
  }
  async findNextQueued() {
    return null;
  }
  async findRingingSince() {
    return [];
  }
  async findQueuedSince() {
    return [];
  }
  async hasActiveCall(_tx: Tx, { customerId, deviceId }: { customerId: number | null; deviceId: string }) {
    return [...this.rows.values()].some(({ call }) => isActive(call.status) && (call.deviceId === deviceId || (customerId !== null && call.customerId === customerId)));
  }
  async save(_tx: Tx, call: CallSession) {
    const loaded = call.loadedVersion;
    const stored = this.rows.get(call.uuid.value);
    if (loaded && (stored?.call.status !== loaded.status || stored.call.verificationStatus !== loaded.verificationStatus)) {
      throw conflict("changed");
    }
    const id = call.id ?? this.nextId++;
    for (const event of call.pullEvents()) this.events.push({ callId: id, event });
    call.markSaved(id);
    this.rows.set(call.uuid.value, { call: CallSession.restore(call.snapshot(), call.failedVerificationCount), failed: call.failedVerificationCount });
  }
  async list({ page, pageSize }: { page: number; pageSize: number }) {
    return { items: [], page, pageSize, total: 0 };
  }
  async findSummaryByUuid(uuid: string) {
    const row = this.rows.get(uuid);
    return row ? toCallSessionSummary(row.call) : null;
  }
  async listEvents() {
    return [];
  }
  async queuePosition() {
    return 3;
  }

  /** Simulates dispatch: put a stored call in RINGING at `agentId`. */
  ring(uuid: string, agentId: number) {
    const row = this.rows.get(uuid)!;
    row.call.ring(agentId, T0);
    row.call.pullEvents();
  }
  answered(uuid: string, agentId: number) {
    this.ring(uuid, agentId);
    this.rows.get(uuid)!.call.answer(agentId, T0);
  }
  eventTypes() {
    return this.events.map((e) => e.event.type);
  }
}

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
function make() {
  const callSessionRepository = new FakeCallSessionRepository();
  const customerRepository = new FakeCustomerRepository();
  const coreBanking = new FakeCoreBanking();
  const transaction: Transaction = (fn) => fn(tx);
  const clock = () => T0;
  const { upsertCustomer } = makeCustomerUseCases({ customerRepository, clock });
  const callUseCases = makeCallUseCases({ callSessionRepository, customerRepository, coreBanking, upsertCustomer, transaction, clock });
  return { repo: callSessionRepository, customerRepository, core: coreBanking, upsertCustomer, ...callUseCases };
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
    expect(await getQueuePosition({ caller: NADIA, uuid: call.uuid })).toEqual({ status: "QUEUED", position: 3 });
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
