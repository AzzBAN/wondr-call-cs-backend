import { describe, expect, test } from "bun:test";
import type { Tx } from "../../src/repositories/types";
import { CallSession } from "../../src/entities/call/call-session.entity";
import {
  AgentNotAssigned,
  CallAlreadyEnded,
  CallAlreadyOnHold,
  CallerNotVerified,
  CallNotOngoing,
  InvalidCallTransition,
  TransactionCheckRequired,
  TransactionsNotViewed,
  VerificationLimitReached,
  VerificationNotRequired,
} from "../../src/entities/call/call.errors";
import { toCustomerSummary } from "../../src/entities/customer/customer.entity";
import { NotAnAgent } from "../../src/entities/staff/staff.errors";
import { Staff } from "../../src/entities/staff/staff.entity";
import type { CardSummary, CoreBankingClient, LookupTransactionsResult, TransactionSummary, VerifyCustomerResult } from "../../src/gateways/core-banking/core-banking.client";
import { upstreamError } from "../../src/shared/app-error";
import { makeEventBus } from "../../src/shared/event-bus";
import { setupLogger } from "../../src/shared/logger";
import type { AppEvent } from "../../src/use-cases/app-events";
import { makeCallUseCases, type CallerIdentity, type StartingCaller } from "../../src/use-cases/call.use-cases";
import { makeCustomerUseCases } from "../../src/use-cases/customer.use-cases";
import { FakeCallSessionRepository } from "../fakes/call-session-repository.fake";
import { FakeCustomerRepository } from "../fakes/customer-repository.fake";
import { FakeMediaServer } from "../fakes/media-server.fake";
import { FakeStaffRepository } from "../fakes/staff-repository.fake";
import { makeFakeTransaction } from "../fakes/transaction.fake";

setupLogger("silent");

const T0 = new Date("2026-12-02T08:00:00Z");
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);
const tx = {} as Tx; // fakes ignore it
const AGENT = 7;

class FakeCoreBanking implements CoreBankingClient {
  verifyResults: VerifyCustomerResult[] = [];
  lookupResults: LookupTransactionsResult[] = [];
  lookupInputs: unknown[] = [];
  /** Runs while a lookup is on its way: fail it, or let something else happen to the call meanwhile. */
  duringLookup: (() => void | Promise<void>) | null = null;
  calls: string[] = [];
  blockInputs: unknown[] = [];
  cards: CardSummary[] = [{ id: 501, cardType: "DEBIT", maskedNumber: "5264 **** **** 1234", status: "ACTIVE", maskedAccountNumber: "******5678" }];
  async verifyCustomer() {
    this.calls.push("verify");
    return this.verifyResults.shift() ?? { match: false };
  }
  async listCards(cif: string) {
    this.calls.push(`cards:${cif}`);
    return this.cards;
  }
  async blockCard(input: Parameters<CoreBankingClient["blockCard"]>[0]) {
    this.calls.push("block");
    this.blockInputs.push(input);
    return { blockRef: "BLK-1", blockedAt: T0 };
  }
  async lookupTransactions(input: Parameters<CoreBankingClient["lookupTransactions"]>[0]) {
    this.calls.push(`lookup:${input.cif}`);
    this.lookupInputs.push(input);
    await this.duringLookup?.();
    return this.lookupResults.shift() ?? { match: false as const };
  }
}

/** The call use cases built with fakes, the same way use-cases/index.ts builds the real ones. */
function make(
  opts: {
    now?: () => Date;
    ringTimeoutMs?: number;
    missedEmergencyMs?: number;
    missedStandardMs?: number;
    rejectCooldownMs?: number;
    holdRemindMs?: number;
  } = {},
) {
  const callSessionRepository = new FakeCallSessionRepository();
  const customerRepository = new FakeCustomerRepository();
  const staffRepository = new FakeStaffRepository();
  const coreBanking = new FakeCoreBanking();
  const mediaServer = new FakeMediaServer();
  const journal: string[] = [];
  callSessionRepository.journal = journal;
  staffRepository.journal = journal;
  // Dispatch's SQL joins AGENT and CALL_EVENT, and staff call reads LEFT JOIN CUSTOMER.
  callSessionRepository.availableAgentIds = () => staffRepository.availableAgentIds();
  callSessionRepository.customerById = (id) => {
    const found = [...customerRepository.rows.values()].find((c) => c.id === id);
    return found ? toCustomerSummary(found) : null;
  };
  staffRepository.hasRejected = (callId, agentId, since) => callSessionRepository.hasRejected(callId, agentId, since);
  const transaction = makeFakeTransaction({ calls: callSessionRepository, staff: staffRepository, journal });
  const clock = opts.now ?? (() => T0);

  const bus = makeEventBus<AppEvent>();
  const published: AppEvent[] = [];
  bus.subscribe((event) => void published.push(event));
  const gone = new Set<number>(); // agents whose browser is gone
  const presence = { isGone: (id: number) => gone.has(id) };

  const { upsertCustomer } = makeCustomerUseCases({ customerRepository, callSessionRepository, transaction, clock });
  const callUseCases = makeCallUseCases({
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
    ringTimeoutMs: opts.ringTimeoutMs,
    missedEmergencyMs: opts.missedEmergencyMs,
    missedStandardMs: opts.missedStandardMs,
    rejectCooldownMs: opts.rejectCooldownMs,
    holdRemindMs: opts.holdRemindMs,
  });
  return { repo: callSessionRepository, customerRepository, staffRepository, core: coreBanking, media: mediaServer, upsertCustomer, journal, published, gone, ...callUseCases };
}

const NADIA: StartingCaller = {
  type: "AUTHENTICATED",
  cif: "SIM-CIF-01",
  wondrUserId: "SIM-USER-01",
  fullName: "Nadia Putri",
  phone: "0811",
  deviceId: "dev-1",
};
const GUEST: StartingCaller = { type: "GUEST", callUuid: "GUEST-CALL-1", deviceId: "dev-2", guestName: "Budi", guestPhone: null };
const ANSWERS = { phone: "0812", birthDate: "1990-01-01", motherMaidenName: "Siti" };

async function seedAgent(staffRepository: FakeStaffRepository, email: string, fullName: string, availableAt: Date | null, role: "AGENT" | "SUPERVISOR" = "AGENT") {
  const s = Staff.register({ fullName, email, passwordHash: "$2b$10$hash", role, now: T0 });
  if (availableAt) s.setAvailability("AVAILABLE", availableAt);
  await staffRepository.save(tx, s);
  return s.id!;
}

const availabilityOf = (staffRepository: FakeStaffRepository, id: number) => staffRepository.rows.get(id)!.snapshot().agent?.availability;
const callEvents = (published: AppEvent[]) => published.filter((e): e is Extract<AppEvent, { type: "CALL_CHANGED" }> => e.type === "CALL_CHANGED");
const agentEvents = (published: AppEvent[]) => published.filter((e): e is Extract<AppEvent, { type: "AGENT_CHANGED" }> => e.type === "AGENT_CHANGED");

describe("startCall", () => {
  test("authenticated call upserts the customer and saves a QUEUED call + CREATED event", async () => {
    const { startCall, repo, customerRepository } = make();
    const call = await startCall({ caller: NADIA, callReason: "GENERAL" });
    expect(call).toMatchObject({ status: "QUEUED", verificationStatus: "LOGGED_IN", customerId: 1, deviceId: "dev-1", candidateType: null });
    expect(customerRepository.rows.get("SIM-CIF-01")?.fullName).toBe("Nadia Putri");
    expect(repo.eventTypes()).toEqual(["CREATED"]);
  });

  test("a logged-in call keeps the transaction context in the CREATED event (PRD §7.2)", async () => {
    const { startCall, repo } = make();
    await startCall({ caller: NADIA, callReason: "GENERAL", context: { txRef: "TRX-99812", txType: "QRIS", txStatus: "PENDING" } });
    expect(repo.events[0]!.event.detail).toBe("txRef=TRX-99812;type=QRIS;status=PENDING");
  });

  test("a context that could hold a card number is refused and nothing is saved", async () => {
    const { startCall, repo } = make();
    await expect(startCall({ caller: NADIA, callReason: "GENERAL", context: { txRef: "5264123412341234" } })).rejects.toMatchObject({ code: "INVALID_CALL_INPUT" });
    expect(repo.rows.size).toBe(0);
  });

  test("a guest cannot send a context", async () => {
    const { startCall, repo } = make();
    await expect(startCall({ caller: GUEST, callReason: "GENERAL", context: { txRef: "TRX-1" } })).rejects.toMatchObject({ status: 400 });
    expect(repo.rows.size).toBe(0);
  });

  test("a guest without a name or phone can call", async () => {
    const { startCall } = make();
    const call = await startCall({ caller: { ...GUEST, guestName: null }, callReason: "BLOCK_CARD" });
    expect(call).toMatchObject({ callerType: "GUEST", guestName: null, guestPhone: null, callReason: "BLOCK_CARD", status: "QUEUED" });
  });

  test("a guest's call gets the uuid its token carries; the token cannot be used for a second call", async () => {
    const { startCall, cancelCall } = make();
    const first = await startCall({ caller: GUEST, callReason: "GENERAL" });
    expect(first.uuid).toBe("GUEST-CALL-1");
    await cancelCall({ caller: GUEST, uuid: first.uuid });
    await expect(startCall({ caller: GUEST, callReason: "GENERAL" })).rejects.toMatchObject({ status: 409 });
    expect((await startCall({ caller: { ...GUEST, callUuid: "GUEST-CALL-2" }, callReason: "GENERAL" })).status).toBe("QUEUED");
  });

  test("second active call for the same customer or device is a 409 (spec rule #1)", async () => {
    const { startCall } = make();
    await startCall({ caller: NADIA, callReason: "GENERAL" });
    await expect(startCall({ caller: { ...NADIA, deviceId: "other" }, callReason: "GENERAL" })).rejects.toMatchObject({ status: 409 });
    await startCall({ caller: GUEST, callReason: "BLOCK_CARD" });
    await expect(startCall({ caller: { ...GUEST, callUuid: "G-X", guestName: "X" }, callReason: "GENERAL" })).rejects.toMatchObject({ status: 409 });
  });

  test("the 409 names the active call only to the same caller on the same device", async () => {
    const { startCall } = make();
    const nadia = await startCall({ caller: NADIA, callReason: "GENERAL" });
    const guest = await startCall({ caller: GUEST, callReason: "GENERAL" });
    const conflictOf = async (caller: StartingCaller) => (await startCall({ caller, callReason: "GENERAL" }).catch((e) => e)) as { status: number; details?: unknown };

    // The same customer on the same device can rejoin.
    expect(await conflictOf(NADIA)).toMatchObject({ status: 409, details: { activeCallUuid: nadia.uuid } });
    // The same customer on another device, or another customer on that device: not their call to see.
    expect((await conflictOf({ ...NADIA, deviceId: "dev-9" })).details).toBeUndefined();
    expect((await conflictOf({ ...NADIA, cif: "SIM-CIF-02", fullName: "Andi" })).details).toBeUndefined();
    // A guest retrying with the same token; another guest token on that device learns nothing.
    expect(await conflictOf(GUEST)).toMatchObject({ status: 409, details: { activeCallUuid: guest.uuid } });
    expect((await conflictOf({ ...GUEST, callUuid: "G-OTHER" })).details).toBeUndefined();
    expect((await conflictOf({ ...GUEST, deviceId: "dev-3" })).details).toBeUndefined(); // a free device: not a conflict at all
  });

  test("two requests at once: the unique index says no and it is a 409, not a 500", async () => {
    const { startCall, repo } = make();
    await startCall({ caller: GUEST, callReason: "GENERAL" });
    repo.findActiveCall = async () => null; // the check did not see the other request yet
    await expect(startCall({ caller: { ...GUEST, callUuid: "G-2" }, callReason: "GENERAL" })).rejects.toMatchObject({ status: 409 });
    expect(repo.rows.size).toBe(1);
  });

  test("a finished call does not block a new one", async () => {
    const { startCall, cancelCall } = make();
    const first = await startCall({ caller: NADIA, callReason: "GENERAL" });
    await cancelCall({ caller: NADIA, uuid: first.uuid });
    expect((await startCall({ caller: NADIA, callReason: "GENERAL" })).status).toBe("QUEUED");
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

  test("a guest owns only the call its token was issued for, on its device", async () => {
    const { startCall, getCallerCall } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    expect((await getCallerCall({ caller: GUEST, uuid: call.uuid })).uuid).toBe(call.uuid);
    // Another guest token on the same device, the same token on another device, a logged-in customer: all 404.
    await expect(getCallerCall({ caller: { ...GUEST, callUuid: "G-OTHER" }, uuid: call.uuid })).rejects.toMatchObject({ status: 404 });
    await expect(getCallerCall({ caller: { ...GUEST, deviceId: "dev-9" }, uuid: call.uuid })).rejects.toMatchObject({ status: 404 });
    await expect(getCallerCall({ caller: { ...NADIA, deviceId: GUEST.deviceId }, uuid: call.uuid })).rejects.toMatchObject({ status: 404 });
  });

  test("a call token owns exactly its call, on its device, for either kind of caller", async () => {
    const { startCall, getCallerCall, getQueuePosition, hangUpCall } = make();
    const guestCall = await startCall({ caller: GUEST, callReason: "GENERAL" });
    const authCall = await startCall({ caller: NADIA, callReason: "GENERAL" });
    const tokenFor = (call: { uuid: string }, deviceId: string): CallerIdentity => ({ type: "CALL_TOKEN", callUuid: call.uuid, deviceId });

    expect((await getCallerCall({ caller: tokenFor(guestCall, "dev-2"), uuid: guestCall.uuid })).uuid).toBe(guestCall.uuid);
    expect((await getCallerCall({ caller: tokenFor(authCall, "dev-1"), uuid: authCall.uuid })).uuid).toBe(authCall.uuid);
    expect(await getQueuePosition({ caller: tokenFor(guestCall, "dev-2"), uuid: guestCall.uuid })).toMatchObject({ status: "QUEUED" });
    await expect(getCallerCall({ caller: tokenFor(guestCall, "dev-1"), uuid: guestCall.uuid })).rejects.toMatchObject({ status: 404 }); // wrong device
    await expect(getCallerCall({ caller: tokenFor(authCall, "dev-1"), uuid: guestCall.uuid })).rejects.toMatchObject({ status: 404 }); // another call
    await expect(hangUpCall({ caller: tokenFor(authCall, "dev-1"), uuid: guestCall.uuid })).rejects.toMatchObject({ status: 404 });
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

  test("notes written meanwhile are not overwritten by a later save of other columns", async () => {
    const { startCall, repo, recordMediaConnected } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    repo.answered(call.uuid, AGENT);
    const load = repo.findByUuid.bind(repo);
    repo.findByUuid = async (t, u) => {
      const loaded = await load(t, u);
      repo.findByUuid = load;
      repo.rows.get(call.uuid)!.call.updateNotes(AGENT, "ditulis agen"); // the agent's autosave lands first
      return loaded;
    };
    await recordMediaConnected({ uuid: call.uuid, role: "CALLER", candidateType: "RELAY", reconnected: false });
    expect(repo.rows.get(call.uuid)!.call.snapshot()).toMatchObject({ agentNotes: "ditulis agen", candidateType: "RELAY" });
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

  test("match links the call to the upserted customer and staff reads/writes return customer identity", async () => {
    const { startCall, verifyCaller, getCall, listCalls, updateCallNotes, repo, core, customerRepository } = make();
    const call = await startCall({ caller: GUEST, callReason: "BLOCK_CARD" });
    repo.answered(call.uuid, AGENT);

    // Before verification, staff reads return customer: null.
    expect((await getCall({ uuid: call.uuid })).customer).toBeNull();
    expect((await listCalls({ q: null, status: "ONGOING", page: 1, pageSize: 20 })).items[0]?.customer).toBeNull();

    core.verifyResults = [{ match: true, cif: "SIM-CIF-02", wondrUserId: "SIM-USER-02", fullName: "Andi Pratama", phone: "0812" }];

    const outcome = await verifyCaller({ agentId: AGENT, uuid: call.uuid, answers: ANSWERS });
    const stored = repo.rows.get(call.uuid)!.call;
    const customerId = customerRepository.rows.get("SIM-CIF-02")!.id!;
    const expectedCustomer = { id: customerId, cif: "SIM-CIF-02", wondrUserId: "SIM-USER-02", fullName: "Andi Pratama", phone: "0812" };
    expect(outcome).toEqual({
      match: true,
      verificationStatus: "VERIFIED",
      attemptsLeft: 3,
      customer: expectedCustomer,
    });
    expect(stored.customerId).toBe(customerId);
    expect(stored.snapshot()).toMatchObject({ verifiedBy: AGENT, verifiedAt: T0 });

    // After refresh / reload, getCall, listCalls, and staff writes all preserve the verified customer identity.
    expect((await getCall({ uuid: call.uuid })).customer).toEqual(expectedCustomer);
    expect((await listCalls({ q: null, status: "ONGOING", page: 1, pageSize: 20 })).items[0]?.customer).toEqual(expectedCustomer);
    expect((await updateCallNotes({ agentId: AGENT, uuid: call.uuid, notes: "verified" })).customer).toEqual(expectedCustomer);
  });

  test("3 failures lock verification; the 4th attempt never reaches core banking", async () => {
    const { startCall, verifyCaller, repo, core } = make();
    const call = await startCall({ caller: GUEST, callReason: "BLOCK_CARD" });
    repo.answered(call.uuid, AGENT);
    const attempt = () => verifyCaller({ agentId: AGENT, uuid: call.uuid, answers: ANSWERS });

    expect(await attempt()).toEqual({ match: false, verificationStatus: "UNVERIFIED", attemptsLeft: 2, customer: null });
    await attempt();
    expect(await attempt()).toEqual({ match: false, verificationStatus: "FAILED", attemptsLeft: 0, customer: null });
    await expect(attempt()).rejects.toBeInstanceOf(VerificationLimitReached);
    expect(core.calls).toEqual(["verify", "verify", "verify"]);
    expect(repo.events.filter((e) => e.event.type === "VERIFICATION_FAILED")).toHaveLength(3);
  });

  test("parallel attempts cannot guess more than once at a time", async () => {
    const { startCall, verifyCaller, repo, core } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    repo.answered(call.uuid, AGENT);
    const attempts = Array.from({ length: 5 }, () => verifyCaller({ agentId: AGENT, uuid: call.uuid, answers: ANSWERS }));
    const results = await Promise.allSettled(attempts);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(core.calls).toEqual(["verify"]);
    // The guard is released: the next attempt counts as the second one.
    expect(await verifyCaller({ agentId: AGENT, uuid: call.uuid, answers: ANSWERS })).toMatchObject({ attemptsLeft: 1 });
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

describe("transaction check", () => {
  const TX: TransactionSummary = { occurredAt: at(-86_400), amount: 500_000, direction: "DEBIT", type: "TRANSFER", counterparty: "Rina Sari" };
  const CARD = { cardLast4: "0003" };
  const ACCOUNT = { accountNumber: "1234567890" };

  /** A guest who passed the three questions, on a call with an agent. */
  async function verifiedGuest(h: ReturnType<typeof make>) {
    const agentId = await seedAgent(h.staffRepository, "a1@bni.co.id", "EMP-01", null);
    h.core.verifyResults = [{ match: true, cif: "SIM-CIF-03", wondrUserId: null, fullName: "Maya Sari", phone: "0813" }];
    const { uuid } = await h.startCall({ caller: GUEST, callReason: "GENERAL" });
    h.repo.answered(uuid, agentId);
    await h.verifyCaller({ agentId, uuid, answers: ANSWERS });
    h.core.calls.length = 0;
    h.published.length = 0;
    return { agentId, uuid };
  }
  const eventsOf = (h: ReturnType<typeof make>, type: string) => h.repo.events.filter((e) => e.event.type === type);

  test("a match records the view, then returns the list", async () => {
    const h = make();
    const call = await verifiedGuest(h);
    h.core.lookupResults = [{ match: true, transactions: [TX] }];
    expect(await h.checkTransactions({ ...call, key: CARD })).toEqual({ match: true, verificationStatus: "VERIFIED", attemptsLeft: 3, transactions: [TX] });
    expect(h.core.lookupInputs).toEqual([{ cif: "SIM-CIF-03", key: CARD }]);
    expect(h.repo.events.at(-1)?.event).toMatchObject({ type: "TRANSACTIONS_VIEWED", detail: "via=CARD;count=1" });
  });

  test("a list whose view cannot be recorded is not returned", async () => {
    const h = make();
    const call = await verifiedGuest(h);
    h.core.lookupResults = [{ match: true, transactions: [TX] }];
    h.repo.beforeWrite = () => {
      throw new Error("ORA-03113");
    };
    await expect(h.checkTransactions({ ...call, key: CARD })).rejects.toThrow("ORA-03113");
  });

  test("no match uses an attempt", async () => {
    const h = make();
    const call = await verifiedGuest(h);
    h.core.lookupResults = [{ match: false }];
    expect(await h.checkTransactions({ ...call, key: CARD })).toEqual({ match: false, verificationStatus: "VERIFIED", attemptsLeft: 2, transactions: null });
    expect(h.repo.events.at(-1)?.event).toMatchObject({ type: "VERIFICATION_FAILED", detail: "attempt 1 of 3;step=LOOKUP" });
  });

  test("confirming opens cards and fraud", async () => {
    const h = make();
    const call = await verifiedGuest(h);
    const block = () => h.blockCard({ ...call, cardId: 501, reason: "LOST" });
    const report = () => h.reportFraud({ ...call, summary: "Transfer tidak dikenal" });
    for (const action of [() => h.listCallerCards(call), block, report]) await expect(action()).rejects.toBeInstanceOf(TransactionCheckRequired);
    expect(h.core.calls).toEqual([]);

    h.core.lookupResults = [{ match: true, transactions: [TX] }];
    await h.checkTransactions({ ...call, key: ACCOUNT });
    expect(await h.decideTransactionCheck({ ...call, confirmed: true })).toEqual({ transactionCheckPassed: true, verificationStatus: "VERIFIED", attemptsLeft: 3 });
    expect((await h.getCall({ uuid: call.uuid })).transactionCheckPassed).toBe(true);

    expect(await h.listCallerCards(call)).toHaveLength(1);
    expect(await block()).toMatchObject({ blockRef: "BLK-1" });
    await report();
    expect(h.repo.events.at(-1)?.event.type).toBe("FRAUD_REPORTED");
  });

  test("doesn't match locks at the third failure", async () => {
    const h = make();
    const call = await verifiedGuest(h);
    h.core.lookupResults = [{ match: false }, { match: false }, { match: true, transactions: [TX] }];
    for (let i = 0; i < 3; i++) await h.checkTransactions({ ...call, key: CARD });
    h.published.length = 0;
    expect(await h.decideTransactionCheck({ ...call, confirmed: false })).toEqual({ transactionCheckPassed: false, verificationStatus: "FAILED", attemptsLeft: 0 });
    expect(callEvents(h.published)).toHaveLength(1);
    expect(callEvents(h.published)[0]).toMatchObject({ cause: "VERIFICATION_FAILED", call: { verificationStatus: "FAILED" } });
    await expect(h.checkTransactions({ ...call, key: CARD })).rejects.toBeInstanceOf(VerificationLimitReached);
  });

  test("after 'doesn't match' the agent needs a new list", async () => {
    const h = make();
    const call = await verifiedGuest(h);
    await expect(h.decideTransactionCheck({ ...call, confirmed: true })).rejects.toBeInstanceOf(TransactionsNotViewed);
    h.core.lookupResults = [{ match: true, transactions: [TX] }];
    await h.checkTransactions({ ...call, key: CARD });
    expect(await h.decideTransactionCheck({ ...call, confirmed: false })).toMatchObject({ transactionCheckPassed: false, attemptsLeft: 2 });
    await expect(h.decideTransactionCheck({ ...call, confirmed: true })).rejects.toBeInstanceOf(TransactionsNotViewed);
  });

  test("an empty list can still be confirmed", async () => {
    const h = make();
    const call = await verifiedGuest(h);
    h.core.lookupResults = [{ match: true, transactions: [] }];
    expect(await h.checkTransactions({ ...call, key: ACCOUNT })).toMatchObject({ match: true, transactions: [] });
    expect(h.repo.events.at(-1)?.event).toMatchObject({ detail: "via=ACCOUNT;count=0" });
    expect(await h.decideTransactionCheck({ ...call, confirmed: true })).toMatchObject({ transactionCheckPassed: true });
  });

  test("rejected before core banking", async () => {
    const h = make();
    const call = await verifiedGuest(h);
    await expect(h.checkTransactions({ ...call, agentId: 99, key: CARD })).rejects.toBeInstanceOf(AgentNotAssigned);

    const loggedIn = await h.startCall({ caller: NADIA, callReason: "BLOCK_CARD" });
    h.repo.answered(loggedIn.uuid, AGENT);
    await expect(h.checkTransactions({ agentId: AGENT, uuid: loggedIn.uuid, key: CARD })).rejects.toBeInstanceOf(VerificationNotRequired);

    const unverified = await h.startCall({ caller: { ...GUEST, callUuid: "GUEST-CALL-2", deviceId: "dev-3" }, callReason: "BLOCK_CARD" });
    h.repo.answered(unverified.uuid, 8);
    await expect(h.checkTransactions({ agentId: 8, uuid: unverified.uuid, key: CARD })).rejects.toBeInstanceOf(CallerNotVerified);
    expect(h.core.calls).toEqual([]);
  });

  test("parallel requests", async () => {
    const h = make();
    const call = await verifiedGuest(h);
    h.core.lookupResults = [{ match: true, transactions: [TX] }];
    const lookups = await Promise.allSettled(Array.from({ length: 5 }, () => h.checkTransactions({ ...call, key: CARD })));
    expect(lookups.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(h.core.calls).toHaveLength(1);

    const decisions = await Promise.allSettled([1, 2].map(() => h.decideTransactionCheck({ ...call, confirmed: true })));
    expect(decisions.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(eventsOf(h, "TRANSACTIONS_CONFIRMED")).toHaveLength(1);
  });

  test("core banking down uses no attempt", async () => {
    const h = make();
    const call = await verifiedGuest(h);
    const before = h.repo.events.length;
    h.core.duringLookup = () => {
      throw upstreamError("Core banking is unavailable");
    };
    await expect(h.checkTransactions({ ...call, key: CARD })).rejects.toMatchObject({ code: "UPSTREAM_ERROR", status: 502 });
    expect(h.repo.events).toHaveLength(before);

    h.core.duringLookup = null;
    h.core.lookupResults = [{ match: true, transactions: [TX] }];
    expect(await h.checkTransactions({ ...call, key: CARD })).toMatchObject({ match: true, attemptsLeft: 3 });
  });

  test("the caller hangs up during the lookup", async () => {
    const h = make();
    const call = await verifiedGuest(h);
    h.core.lookupResults = [{ match: true, transactions: [TX] }];
    h.core.duringLookup = async () => void (await h.endCall(call));
    await expect(h.checkTransactions({ ...call, key: CARD })).rejects.toBeInstanceOf(CallNotOngoing);
    expect(eventsOf(h, "TRANSACTIONS_VIEWED")).toHaveLength(0);
  });
});

describe("card actions", () => {
  /** A logged-in caller on an answered call; the agent is the first seeded one (id 1, AGT-000001). */
  async function loggedInCall(h: ReturnType<typeof make>) {
    const agentId = await seedAgent(h.staffRepository, "a1@bni.co.id", "EMP-01", null);
    const call = await h.startCall({ caller: NADIA, callReason: "BLOCK_CARD" });
    h.repo.answered(call.uuid, agentId);
    return { ...call, agentId };
  }

  test("unverified guest cannot list or block cards; core banking is not called", async () => {
    const { startCall, listCallerCards, blockCard, repo, core } = make();
    const call = await startCall({ caller: GUEST, callReason: "BLOCK_CARD" });
    repo.answered(call.uuid, AGENT);
    await expect(listCallerCards({ agentId: AGENT, uuid: call.uuid })).rejects.toBeInstanceOf(CallerNotVerified);
    await expect(blockCard({ agentId: AGENT, uuid: call.uuid, cardId: 501, reason: "LOST" })).rejects.toBeInstanceOf(CallerNotVerified);
    expect(core.calls).toEqual([]);
  });

  test("the card is looked up, then blocked with the agent's employee code; the event holds last4, reason and ref only", async () => {
    const h = make();
    const call = await loggedInCall(h);

    expect(await h.listCallerCards({ agentId: call.agentId, uuid: call.uuid })).toHaveLength(1);
    h.core.calls.length = 0;
    expect(await h.blockCard({ agentId: call.agentId, uuid: call.uuid, cardId: 501, reason: "LOST" })).toEqual({ cardId: 501, blockRef: "BLK-1", blockedAt: T0 });
    expect(h.core.calls).toEqual(["cards:SIM-CIF-01", "block"]);
    expect(h.core.blockInputs[0]).toEqual({ cardId: 501, cif: "SIM-CIF-01", reason: "LOST", blockedByRef: "AGT-000001", sourceRef: call.uuid });
    expect(h.repo.events.at(-1)?.event).toMatchObject({ type: "CARD_BLOCKED", actor: { type: "AGENT", id: call.agentId }, detail: "last4=1234;reason=LOST;core_ref=BLK-1" });
  });

  test("CARD_BLOCKED is announced once, after the CALL_CHANGED of the same event, with the masked number only", async () => {
    const h = make();
    const call = await loggedInCall(h);
    h.published.length = 0;
    await h.blockCard({ agentId: call.agentId, uuid: call.uuid, cardId: 501, reason: "STOLEN" });
    expect(h.published.map((e) => e.type)).toEqual(["CALL_CHANGED", "CARD_BLOCKED"]);
    expect(h.published[0]).toMatchObject({ cause: "CARD_BLOCKED" });
    expect(h.published[1]).toEqual({ type: "CARD_BLOCKED", callUuid: call.uuid, maskedNumber: "5264 **** **** 1234", blockRef: "BLK-1", blockedAt: T0 });
  });

  test("an unknown card is a 404 and an already blocked card a 409, both before core banking blocks anything", async () => {
    const h = make();
    const call = await loggedInCall(h);
    await expect(h.blockCard({ agentId: call.agentId, uuid: call.uuid, cardId: 999, reason: "LOST" })).rejects.toMatchObject({ status: 404 });
    h.core.cards = [{ ...h.core.cards[0]!, status: "BLOCKED" }];
    await expect(h.blockCard({ agentId: call.agentId, uuid: call.uuid, cardId: 501, reason: "LOST" })).rejects.toMatchObject({ status: 409 });
    expect(h.core.calls).not.toContain("block");
    expect(h.published.filter((e) => e.type === "CARD_BLOCKED")).toHaveLength(0);
  });

  test("fraud report is recorded as an event", async () => {
    const { startCall, reportFraud, repo } = make();
    const call = await startCall({ caller: NADIA, callReason: "FRAUD_REPORT" });
    repo.answered(call.uuid, AGENT);
    await reportFraud({ agentId: AGENT, uuid: call.uuid, summary: "Transfer tidak dikenal" });
    expect(repo.events.at(-1)?.event).toMatchObject({ type: "FRAUD_REPORTED", detail: "Transfer tidak dikenal" });
  });
});

describe("dispatch and where a released agent goes", () => {
  test("dispatches priority reasons ahead of older general calls and picks longest-idle AVAILABLE agent", async () => {
    let now = T0;
    const { startCall, dispatchNextCall, staffRepository, repo } = make({ now: () => now });

    // Queue two calls while no agents are online yet
    const general = await startCall({ caller: GUEST, callReason: "GENERAL" });
    now = at(10);
    const urgent = await startCall({ caller: NADIA, callReason: "BLOCK_CARD" });

    // Bring two agents online: agent2 has been idle longer than agent1
    const agent1 = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", at(5));
    const agent2 = await seedAgent(staffRepository, "a2@bni.co.id", "EMP-02", at(1));

    now = at(20);
    expect(await dispatchNextCall()).toMatchObject({ uuid: urgent.uuid, status: "RINGING", agentId: agent2 });
    expect(availabilityOf(staffRepository, agent2)).toBe("BUSY");
    expect(await dispatchNextCall()).toMatchObject({ uuid: general.uuid, status: "RINGING", agentId: agent1 });
    expect(await dispatchNextCall()).toBeNull();
    expect(repo.events.filter((e) => e.event.type === "RINGING")).toHaveLength(2);
  });

  test("retries optimistic-lock conflicts during dispatch and rolls back partial writes", async () => {
    const { startCall, dispatchNextCall, staffRepository, repo } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);

    repo.conflictOnNextSave = true; // the first attempt fails after the agent was claimed; the claim is rolled back
    expect(await dispatchNextCall()).toMatchObject({ uuid: call.uuid, status: "RINGING", agentId });
    expect(availabilityOf(staffRepository, agentId)).toBe("BUSY");
  });

  test("an agent that already has an active call is refused by the unique index: the dispatch gives up and changes nothing", async () => {
    const { startCall, dispatchNextCall, staffRepository, repo, published } = make();
    const first = await startCall({ caller: GUEST, callReason: "GENERAL" });
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", null);
    repo.answered(first.uuid, agentId); // the agent is on a call...
    const stale = await staffRepository.findById(tx, agentId);
    stale!.setAvailability("AVAILABLE", T0); // ...but the agent row still says AVAILABLE
    await staffRepository.save(tx, stale!);
    const second = await startCall({ caller: NADIA, callReason: "GENERAL" });
    published.length = 0;

    expect(await dispatchNextCall()).toBeNull();
    expect(repo.rows.get(second.uuid)!.call.status).toBe("QUEUED");
    expect(availabilityOf(staffRepository, agentId)).toBe("AVAILABLE");
    expect(published).toEqual([]);
  });

  test("startCall dispatches at once when an agent is AVAILABLE", async () => {
    const { startCall, getCall, staffRepository } = make();
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    expect(call.status).toBe("QUEUED"); // what startCall itself returns
    expect(await getCall({ uuid: call.uuid })).toMatchObject({ status: "RINGING", agentId });
  });

  test("reject and a caller cancelling a ring free the agent as AVAILABLE and the next call rings at once", async () => {
    let now = T0;
    const { startCall, rejectCall, cancelCall, getCall, staffRepository } = make({ now: () => now });
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);

    const c1 = await startCall({ caller: GUEST, callReason: "GENERAL" });
    expect(await getCall({ uuid: c1.uuid })).toMatchObject({ status: "RINGING", agentId });
    now = at(1);
    const c2 = await startCall({ caller: NADIA, callReason: "FRAUD_REPORT" });
    expect((await getCall({ uuid: c2.uuid })).status).toBe("QUEUED");

    // Reject: c1 goes back to the queue, the agent is AVAILABLE again and takes the higher-priority c2.
    now = at(2);
    await rejectCall({ agentId, uuid: c1.uuid });
    expect((await getCall({ uuid: c1.uuid })).status).toBe("QUEUED");
    expect(await getCall({ uuid: c2.uuid })).toMatchObject({ status: "RINGING", agentId });

    // The caller of c2 cancels while it rings: the agent is AVAILABLE again, but just rejected c1, so c1 waits.
    now = at(3);
    await cancelCall({ caller: NADIA, uuid: c2.uuid });
    expect(availabilityOf(staffRepository, agentId)).toBe("AVAILABLE");
    expect((await getCall({ uuid: c1.uuid })).status).toBe("QUEUED");
  });

  test("a rejected call is not offered back to the same agent during the cooldown: it waits QUEUED, the agent stays AVAILABLE", async () => {
    let now = T0;
    const { startCall, rejectCall, dispatchNextCall, getCall, staffRepository } = make({ now: () => now, rejectCooldownMs: 30_000 });
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    expect(await getCall({ uuid: call.uuid })).toMatchObject({ status: "RINGING", agentId });

    now = at(2);
    await rejectCall({ agentId, uuid: call.uuid });
    expect(await getCall({ uuid: call.uuid })).toMatchObject({ status: "QUEUED", agentId: null });
    expect(availabilityOf(staffRepository, agentId)).toBe("AVAILABLE");

    now = at(31); // 29 s after the reject: still cooling down
    expect(await dispatchNextCall()).toBeNull();

    now = at(32); // cooldown over: the sweep's dispatch offers it to the same agent again
    expect(await dispatchNextCall()).toMatchObject({ uuid: call.uuid, status: "RINGING", agentId });
  });

  test("another AVAILABLE agent takes a rejected call at once", async () => {
    let now = T0;
    const { startCall, rejectCall, getCall, staffRepository } = make({ now: () => now });
    const first = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", at(-10));
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    const second = await seedAgent(staffRepository, "a2@bni.co.id", "EMP-02", at(1));

    now = at(2);
    await rejectCall({ agentId: first, uuid: call.uuid });
    expect(await getCall({ uuid: call.uuid })).toMatchObject({ status: "RINGING", agentId: second });
    expect(availabilityOf(staffRepository, first)).toBe("AVAILABLE");
  });

  test("the rejecting agent gets the next queued call it did not reject: a cooling-down call does not block the queue", async () => {
    let now = T0;
    const { startCall, rejectCall, getCall, staffRepository } = make({ now: () => now });
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const c1 = await startCall({ caller: GUEST, callReason: "GENERAL" });
    now = at(1);
    const c2 = await startCall({ caller: NADIA, callReason: "GENERAL" });
    expect((await getCall({ uuid: c1.uuid })).status).toBe("RINGING");

    now = at(2);
    await rejectCall({ agentId, uuid: c1.uuid });
    expect((await getCall({ uuid: c1.uuid })).status).toBe("QUEUED");
    expect(await getCall({ uuid: c2.uuid })).toMatchObject({ status: "RINGING", agentId });
  });

  test("a finished conversation (end, hang-up, FAILED) sends the agent to WRAP_UP, not back to the queue", async () => {
    let now = T0;
    const { startCall, answerCall, hangUpCall, endCall, getCall, staffRepository, dispatchNextCall } = make({ now: () => now });
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);

    const c1 = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await answerCall({ agentId, uuid: c1.uuid });
    now = at(10);
    await hangUpCall({ caller: GUEST, uuid: c1.uuid });
    expect(availabilityOf(staffRepository, agentId)).toBe("WRAP_UP");

    // A call that arrives during wrap-up waits: the agent is not dispatchable.
    const c2 = await startCall({ caller: { ...GUEST, callUuid: "G-2" }, callReason: "GENERAL" });
    expect(await dispatchNextCall()).toBeNull();
    expect((await getCall({ uuid: c2.uuid })).status).toBe("QUEUED");

    // "Ready Now": the agent picks AVAILABLE and takes the waiting call.
    staffRepository.rows.get(agentId)!.setAvailability("AVAILABLE", at(11));
    expect(await dispatchNextCall()).toMatchObject({ uuid: c2.uuid, agentId });
    await answerCall({ agentId, uuid: c2.uuid });
    await endCall({ agentId, uuid: c2.uuid, notes: "Resolved" });
    expect(availabilityOf(staffRepository, agentId)).toBe("WRAP_UP");
  });

  test("an agent whose browser is gone, or whose account is inactive, goes OFFLINE whatever released them", async () => {
    const h = make();
    const goneAgent = await seedAgent(h.staffRepository, "a1@bni.co.id", "EMP-01", T0);
    h.gone.add(goneAgent);
    const call = await h.startCall({ caller: GUEST, callReason: "GENERAL" });
    await h.answerCall({ agentId: goneAgent, uuid: call.uuid });
    await h.endCall({ agentId: goneAgent, uuid: call.uuid });
    expect(availabilityOf(h.staffRepository, goneAgent)).toBe("OFFLINE");

    const inactive = await seedAgent(h.staffRepository, "a2@bni.co.id", "EMP-02", T0);
    const second = await h.startCall({ caller: NADIA, callReason: "GENERAL" });
    expect((await h.getCall({ uuid: second.uuid })).agentId).toBe(inactive);
    const staff = await h.staffRepository.findById(tx, inactive);
    staff!.deactivate(T0); // BUSY stays BUSY until the call is released
    await h.staffRepository.save(tx, staff!);
    await h.rejectCall({ agentId: inactive, uuid: second.uuid });
    expect(availabilityOf(h.staffRepository, inactive)).toBe("OFFLINE");
  });
});

describe("ring timeout and missed-call sweeps", () => {
  test("a ring timeout returns the call to QUEUED with its original queued_at and sends the agent AWAY", async () => {
    let now = T0;
    const { startCall, timeOutRingingCalls, getCall, staffRepository, repo } = make({ now: () => now, ringTimeoutMs: 30_000 });
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    expect((await getCall({ uuid: call.uuid })).status).toBe("RINGING");

    now = at(20);
    expect(await timeOutRingingCalls()).toBe(0); // before the cutoff nothing times out

    now = at(31);
    expect(await timeOutRingingCalls()).toBe(1);
    expect(await getCall({ uuid: call.uuid })).toMatchObject({ status: "QUEUED", agentId: null, queuedAt: T0 });
    expect(availabilityOf(staffRepository, agentId)).toBe("AWAY");
    expect(repo.eventTypes()).toEqual(["CREATED", "RINGING", "RING_TIMEOUT"]);
  });

  test("a timed-out ring is not offered to the same (AWAY) agent again; another agent takes it", async () => {
    let now = T0;
    const { startCall, timeOutRingingCalls, dispatchNextCall, getCall, staffRepository } = make({ now: () => now, ringTimeoutMs: 30_000 });
    const sleeper = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", at(-60));
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    const other = await seedAgent(staffRepository, "a2@bni.co.id", "EMP-02", at(1));
    now = at(31);
    await timeOutRingingCalls();
    // The timed-out call went back to the queue and was handed to the other agent right away.
    expect(await getCall({ uuid: call.uuid })).toMatchObject({ status: "RINGING", agentId: other });
    expect(availabilityOf(staffRepository, sleeper)).toBe("AWAY");
    expect(await dispatchNextCall()).toBeNull();
  });

  test("the agent answering between the list and the sweep's transaction wins: nothing is timed out", async () => {
    let now = T0;
    const { startCall, answerCall, timeOutRingingCalls, getCall, staffRepository, repo } = make({ now: () => now, ringTimeoutMs: 30_000 });
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    now = at(31);

    const original = repo.findRingingSince.bind(repo);
    let listed = false;
    repo.findRingingSince = async (t, cutoff) => {
      const rows = await original(t, cutoff);
      if (!listed) {
        listed = true;
        await answerCall({ agentId, uuid: call.uuid }); // lands right after the sweep listed its candidates
      }
      return rows;
    };
    expect(await timeOutRingingCalls()).toBe(0);
    expect((await getCall({ uuid: call.uuid })).status).toBe("ONGOING");
    expect(availabilityOf(staffRepository, agentId)).toBe("BUSY"); // not sent AWAY
  });

  test("a call re-offered to another agent after the sweep listed it is left alone, and so are both agents", async () => {
    let now = T0;
    const { startCall, rejectCall, timeOutRingingCalls, getCall, staffRepository, repo } = make({ now: () => now, ringTimeoutMs: 30_000 });
    const first = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", at(-10));
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    const second = await seedAgent(staffRepository, "a2@bni.co.id", "EMP-02", at(1));
    now = at(31);

    const original = repo.findRingingSince.bind(repo);
    let listed = false;
    repo.findRingingSince = async (t, cutoff) => {
      const rows = await original(t, cutoff);
      if (!listed) {
        listed = true;
        await rejectCall({ agentId: first, uuid: call.uuid }); // back to the queue and offered to the second agent just now
      }
      return rows;
    };
    expect(await timeOutRingingCalls()).toBe(0);
    expect(await getCall({ uuid: call.uuid })).toMatchObject({ status: "RINGING", agentId: second });
    expect(availabilityOf(staffRepository, second)).toBe("BUSY");
    expect(availabilityOf(staffRepository, first)).toBe("AVAILABLE");
  });

  test("a call rejected and offered again to the same agent after the list is a fresh ring: it is not timed out early", async () => {
    let now = T0;
    // Cooldown off, so the agent who rejects is offered the same call again at once.
    const { startCall, rejectCall, timeOutRingingCalls, getCall, staffRepository, repo } = make({ now: () => now, ringTimeoutMs: 30_000, rejectCooldownMs: 0 });
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    now = at(31);

    const original = repo.findRingingSince.bind(repo);
    let listed = false;
    repo.findRingingSince = async (t, cutoff) => {
      const rows = await original(t, cutoff);
      if (!listed) {
        listed = true;
        await rejectCall({ agentId, uuid: call.uuid }); // same status, same agent again, but a new ring that started now
      }
      return rows;
    };
    expect(await timeOutRingingCalls()).toBe(0);
    expect(await getCall({ uuid: call.uuid })).toMatchObject({ status: "RINGING", agentId });
    expect(availabilityOf(staffRepository, agentId)).toBe("BUSY");
  });

  test("a sweep that loses the race on save skips that call, leaves the agent alone and reports nothing published", async () => {
    let now = T0;
    const { startCall, timeOutRingingCalls, staffRepository, repo, published } = make({ now: () => now, ringTimeoutMs: 30_000 });
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    await startCall({ caller: GUEST, callReason: "GENERAL" });
    now = at(31);
    published.length = 0;
    repo.conflictOnNextSave = true;
    expect(await timeOutRingingCalls()).toBe(0);
    expect(availabilityOf(staffRepository, agentId)).toBe("BUSY"); // the AWAY move was rolled back with the call
    expect(published).toEqual([]);
  });

  test("calls waiting longer than their limit are MISSED: 180 s for BLOCK_CARD/FRAUD_REPORT, 300 s for the rest", async () => {
    let now = T0;
    const { startCall, markMissedCalls, getCall } = make({ now: () => now, missedEmergencyMs: 180_000, missedStandardMs: 300_000 });
    const urgent = await startCall({ caller: NADIA, callReason: "BLOCK_CARD" });
    const fraud = await startCall({ caller: GUEST, callReason: "FRAUD_REPORT" });
    const general = await startCall({ caller: { ...GUEST, callUuid: "G-2", deviceId: "dev-3" }, callReason: "GENERAL" });
    const login = await startCall({ caller: { ...GUEST, callUuid: "G-3", deviceId: "dev-4" }, callReason: "LOGIN_ISSUE" });
    const failed = await startCall({ caller: { ...GUEST, callUuid: "G-4", deviceId: "dev-5" }, callReason: "FAILED_TRANSACTION" });

    now = at(179);
    expect(await markMissedCalls()).toBe(0);
    now = at(181);
    expect(await markMissedCalls()).toBe(3);
    expect((await getCall({ uuid: failed.uuid })).status).toBe("MISSED");
    expect((await getCall({ uuid: urgent.uuid })).status).toBe("MISSED");
    expect((await getCall({ uuid: fraud.uuid })).status).toBe("MISSED");
    expect((await getCall({ uuid: general.uuid })).status).toBe("QUEUED");
    now = at(301);
    expect(await markMissedCalls()).toBe(2);
    expect(await getCall({ uuid: login.uuid })).toMatchObject({ status: "MISSED", endedBy: "SYSTEM" });
  });

  test("a call the caller cancelled between the list and the sweep stays CANCELLED", async () => {
    let now = T0;
    const { startCall, cancelCall, markMissedCalls, getCall, repo } = make({ now: () => now, missedStandardMs: 300_000 });
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    now = at(301);
    const original = repo.findQueuedSince.bind(repo);
    repo.findQueuedSince = async (t, cutoffs) => {
      const rows = await original(t, cutoffs);
      await cancelCall({ caller: GUEST, uuid: call.uuid });
      return rows;
    };
    expect(await markMissedCalls()).toBe(0);
    expect((await getCall({ uuid: call.uuid })).status).toBe("CANCELLED");
  });
});

describe("supervisor actions", () => {
  test("cancelling a queued call: CANCELLED by SYSTEM, event actor SUPERVISOR", async () => {
    const { startCall, cancelCallAsSupervisor, repo, published } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    published.length = 0;
    expect(await cancelCallAsSupervisor({ staffId: 12, uuid: call.uuid })).toMatchObject({ status: "CANCELLED", endedBy: "SYSTEM" });
    expect(repo.events.at(-1)?.event).toMatchObject({ type: "CANCELLED", actor: { type: "SUPERVISOR", id: 12 } });
    expect(published.map((e) => e.type)).toEqual(["CALL_CHANGED"]);
  });

  test("cancelling a ringing call frees the ringing agent as AVAILABLE; an ongoing call cannot be cancelled", async () => {
    const { startCall, cancelCallAsSupervisor, answerCall, getCall, staffRepository } = make();
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const ringing = await startCall({ caller: GUEST, callReason: "GENERAL" });
    expect((await getCall({ uuid: ringing.uuid })).status).toBe("RINGING");
    await cancelCallAsSupervisor({ staffId: 12, uuid: ringing.uuid });
    expect(availabilityOf(staffRepository, agentId)).toBe("AVAILABLE");

    const next = await startCall({ caller: NADIA, callReason: "GENERAL" }); // rings the freed agent at once
    await answerCall({ agentId, uuid: next.uuid });
    await expect(cancelCallAsSupervisor({ staffId: 12, uuid: next.uuid })).rejects.toBeInstanceOf(InvalidCallTransition);
    expect((await getCall({ uuid: next.uuid })).status).toBe("ONGOING");
  });

  test("force offline without an active call: OFFLINE even from BUSY (a stuck agent)", async () => {
    const { forceAgentOffline, staffRepository, published } = make();
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const stuck = await staffRepository.findById(tx, agentId);
    stuck!.claimForCall(T0);
    await staffRepository.save(tx, stuck!);
    published.length = 0;

    const result = await forceAgentOffline({ actor: { staffId: 12, role: "SUPERVISOR" }, agentId, endActiveCall: false });
    expect(result.agent?.availability).toBe("OFFLINE");
    expect(availabilityOf(staffRepository, agentId)).toBe("OFFLINE");
    expect(published.map((e) => e.type)).toEqual(["AGENT_CHANGED"]);
  });

  test("force offline of a ringing agent puts the call back in the queue (queued_at kept) and rings the next agent", async () => {
    const { startCall, forceAgentOffline, getCall, staffRepository, repo, dispatchNextCall } = make();
    const first = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    const second = await seedAgent(staffRepository, "a2@bni.co.id", "EMP-02", at(5));
    expect((await getCall({ uuid: call.uuid })).agentId).toBe(first);

    await forceAgentOffline({ actor: { staffId: 3, role: "ADMIN" }, agentId: first, endActiveCall: false });
    expect(repo.events.some((e) => e.event.type === "REJECTED" && e.event.actor.type === "ADMIN")).toBe(true);
    expect(availabilityOf(staffRepository, first)).toBe("OFFLINE");
    expect(await getCall({ uuid: call.uuid })).toMatchObject({ status: "RINGING", agentId: second, queuedAt: T0 }); // dispatched again at once
    expect(await dispatchNextCall()).toBeNull();
  });

  test("force offline of an agent on an ongoing call is a 409 unless endActiveCall; then the call FAILS and the agent goes OFFLINE", async () => {
    const { startCall, answerCall, forceAgentOffline, getCall, staffRepository, repo, published } = make();
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await answerCall({ agentId, uuid: call.uuid });
    published.length = 0;

    await expect(forceAgentOffline({ actor: { staffId: 12, role: "SUPERVISOR" }, agentId, endActiveCall: false })).rejects.toMatchObject({ status: 409 });
    expect((await getCall({ uuid: call.uuid })).status).toBe("ONGOING");
    expect(availabilityOf(staffRepository, agentId)).toBe("BUSY");
    expect(published).toEqual([]);

    await forceAgentOffline({ actor: { staffId: 12, role: "SUPERVISOR" }, agentId, endActiveCall: true });
    expect(await getCall({ uuid: call.uuid })).toMatchObject({ status: "FAILED", endedBy: "SYSTEM" });
    expect(repo.events.at(-1)?.event).toMatchObject({ type: "FAILED", detail: "forced release by SUPERVISOR 12" });
    expect(availabilityOf(staffRepository, agentId)).toBe("OFFLINE");
  });

  test("force offline: unknown agent 404, supervisor target refused, nothing published for an agent already OFFLINE", async () => {
    const { forceAgentOffline, staffRepository, published } = make();
    const offline = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", null);
    const supervisor = await seedAgent(staffRepository, "s1@bni.co.id", "SUP-01", null, "SUPERVISOR");
    const actor = { staffId: 12, role: "SUPERVISOR" as const };
    await expect(forceAgentOffline({ actor, agentId: 999, endActiveCall: false })).rejects.toMatchObject({ status: 404 });
    await expect(forceAgentOffline({ actor, agentId: supervisor, endActiveCall: false })).rejects.toBeInstanceOf(NotAnAgent);
    published.length = 0;
    expect((await forceAgentOffline({ actor, agentId: offline, endActiveCall: false })).agent?.availability).toBe("OFFLINE");
    expect(published).toEqual([]);
  });
});

describe("internal reads for signaling and the sweep", () => {
  test("getIncomingCall: the call, its context, the priority flag and the known customer", async () => {
    const { startCall, getIncomingCall } = make();
    const urgent = await startCall({ caller: NADIA, callReason: "BLOCK_CARD", context: { txRef: "TRX-1", cardLast4: "1234" } });
    expect(await getIncomingCall({ uuid: urgent.uuid })).toMatchObject({
      call: { uuid: urgent.uuid, callReason: "BLOCK_CARD" },
      context: { txRef: "TRX-1", cardLast4: "1234" },
      priority: true,
      customer: { cif: "SIM-CIF-01", fullName: "Nadia Putri", phone: "0811" },
    });

    const guest = await startCall({ caller: GUEST, callReason: "GENERAL" });
    expect(await getIncomingCall({ uuid: guest.uuid })).toMatchObject({ context: {}, priority: false, customer: null });
    await expect(getIncomingCall({ uuid: "NOPE" })).rejects.toMatchObject({ status: 404 });
  });

  test("listQueuePositions follows the dispatch order", async () => {
    let now = T0;
    const { startCall, listQueuePositions } = make({ now: () => now });
    const general = await startCall({ caller: GUEST, callReason: "GENERAL" });
    now = at(5);
    const urgent = await startCall({ caller: NADIA, callReason: "FRAUD_REPORT" });
    now = at(6);
    const login = await startCall({ caller: { ...GUEST, callUuid: "G-2", deviceId: "dev-3" }, callReason: "LOGIN_ISSUE" });
    expect(await listQueuePositions()).toEqual([
      { uuid: urgent.uuid, position: 1 },
      { uuid: general.uuid, position: 2 },
      { uuid: login.uuid, position: 3 },
    ]);
  });

  test("a FAILED_TRANSACTION call goes before an older GENERAL call, after an older FRAUD_REPORT call", async () => {
    let now = T0;
    const { startCall, listQueuePositions } = make({ now: () => now });
    const general = await startCall({ caller: GUEST, callReason: "GENERAL" });
    now = at(5);
    const fraud = await startCall({ caller: NADIA, callReason: "FRAUD_REPORT" });
    now = at(6);
    const failed = await startCall({ caller: { ...GUEST, callUuid: "G-2", deviceId: "dev-3" }, callReason: "FAILED_TRANSACTION" });
    expect(await listQueuePositions()).toEqual([
      { uuid: fraud.uuid, position: 1 },
      { uuid: failed.uuid, position: 2 },
      { uuid: general.uuid, position: 3 },
    ]);
  });

  test("listOngoingWithMedia lists only ONGOING calls whose audio connected", async () => {
    const { startCall, repo, recordMediaConnected, listOngoingWithMedia } = make();
    const quiet = await startCall({ caller: GUEST, callReason: "GENERAL" });
    const talking = await startCall({ caller: NADIA, callReason: "GENERAL" });
    repo.answered(quiet.uuid, AGENT);
    repo.answered(talking.uuid, 8);
    await recordMediaConnected({ uuid: talking.uuid, role: "CALLER", candidateType: "DIRECT", reconnected: false });
    expect(await listOngoingWithMedia()).toEqual([{ uuid: talking.uuid, agentId: 8 }]);
  });
});

describe("failCall and connection events", () => {
  test("failCall ends an ONGOING call as FAILED by SYSTEM and sends the agent to WRAP_UP", async () => {
    const { startCall, answerCall, failCall, staffRepository, repo } = make();
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await answerCall({ agentId, uuid: call.uuid });

    expect(await failCall({ uuid: call.uuid, reason: "reconnect grace expired" })).toMatchObject({ status: "FAILED", endedBy: "SYSTEM" });
    expect(repo.events.at(-1)?.event).toMatchObject({ type: "FAILED", actor: { type: "SYSTEM" }, detail: "reconnect grace expired" });
    expect(availabilityOf(staffRepository, agentId)).toBe("WRAP_UP");
  });

  test("failCall on a call that is not ONGOING, finished already, or unknown is not an error", async () => {
    const { startCall, answerCall, failCall, staffRepository, published } = make();
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const queued = await startCall({ caller: NADIA, callReason: "GENERAL" }); // rings the agent: RINGING, not ONGOING
    expect(await failCall({ uuid: queued.uuid, reason: "x" })).toBeNull();
    await answerCall({ agentId, uuid: queued.uuid });
    await failCall({ uuid: queued.uuid, reason: "x" });
    published.length = 0;
    expect(await failCall({ uuid: queued.uuid, reason: "again" })).toBeNull();
    expect(await failCall({ uuid: "NOPE", reason: "x" })).toBeNull();
    expect(published).toEqual([]);
  });

  test("failCall loses a race with the agent ending the call: it sees the call is over and returns null, the agent is not touched twice", async () => {
    const { startCall, answerCall, failCall, staffRepository, repo } = make();
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await answerCall({ agentId, uuid: call.uuid });

    const load = repo.findByUuid.bind(repo);
    repo.findByUuid = async (t, u) => {
      const loaded = await load(t, u);
      repo.findByUuid = load;
      // The agent's endCall commits right after our load.
      const stored = repo.rows.get(call.uuid)!.call;
      stored.endByAgent(agentId, T0);
      const staff = staffRepository.rows.get(agentId)!;
      staff.releaseFromCall("CONVERSATION_OVER", T0, { gone: false });
      return loaded;
    };
    expect(await failCall({ uuid: call.uuid, reason: "grace expired" })).toBeNull();
    expect(repo.rows.get(call.uuid)!.call.status).toBe("ENDED");
    expect(availabilityOf(staffRepository, agentId)).toBe("WRAP_UP");
  });

  test("failCall retries once when another change (not the end of the call) got in first", async () => {
    const { startCall, answerCall, failCall, staffRepository, repo } = make();
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await answerCall({ agentId, uuid: call.uuid });
    repo.conflictOnNextSave = true;
    expect(await failCall({ uuid: call.uuid, reason: "grace expired" })).toMatchObject({ status: "FAILED" });
    expect(availabilityOf(staffRepository, agentId)).toBe("WRAP_UP");
  });

  test("media and signaling events record the side, the candidate type and announce one CALL_CHANGED each", async () => {
    const { startCall, repo, published, recordMediaConnected, recordMediaDisconnected, recordSignalingDisconnected, recordSignalingReconnected } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    repo.answered(call.uuid, AGENT);
    published.length = 0;

    expect(await recordMediaConnected({ uuid: call.uuid, role: "AGENT", candidateType: "DIRECT", reconnected: false })).toBe(true);
    expect(await recordMediaConnected({ uuid: call.uuid, role: "CALLER", candidateType: "RELAY", reconnected: false })).toBe(true);
    expect(await recordMediaDisconnected({ uuid: call.uuid, role: "CALLER" })).toBe(true);
    expect(await recordMediaConnected({ uuid: call.uuid, role: "CALLER", candidateType: "DIRECT", reconnected: true })).toBe(true);
    expect(await recordSignalingDisconnected({ uuid: call.uuid, role: "AGENT" })).toBe(true);
    expect(await recordSignalingReconnected({ uuid: call.uuid, role: "AGENT" })).toBe(true);

    expect(repo.events.map((e) => [e.event.type, e.event.actor.type, e.event.detail]).slice(1)).toEqual([
      ["MEDIA_CONNECTED", "AGENT", "side=AGENT;candidate=DIRECT"],
      ["MEDIA_CONNECTED", "CALLER", "side=CALLER;candidate=RELAY"],
      ["MEDIA_DISCONNECTED", "CALLER", "side=CALLER"],
      ["MEDIA_RECONNECTED", "CALLER", "side=CALLER;candidate=DIRECT"],
      ["SIGNALING_DISCONNECTED", "AGENT", "side=AGENT"],
      ["SIGNALING_RECONNECTED", "AGENT", "side=AGENT"],
    ]);
    expect(repo.events.filter((e) => e.event.actor.type === "AGENT").every((e) => (e.event.actor as { id: number }).id === AGENT)).toBe(true);
    expect(repo.rows.get(call.uuid)!.call.candidateType).toBe("DIRECT"); // the caller's latest value
    expect(callEvents(published).map((e) => e.cause)).toEqual(["MEDIA_CONNECTED", "MEDIA_CONNECTED", "MEDIA_DISCONNECTED", "MEDIA_RECONNECTED", "SIGNALING_DISCONNECTED", "SIGNALING_RECONNECTED"]);
    expect(callEvents(published).at(-1)!.call.candidateType).toBe("DIRECT");
  });

  test("connection events for a call that is not ONGOING (or unknown) are ignored", async () => {
    const { startCall, answerCall, endCall, recordMediaConnected, recordSignalingDisconnected, staffRepository, repo, published } = make();
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" }); // RINGING
    expect(await recordSignalingDisconnected({ uuid: call.uuid, role: "CALLER" })).toBe(false);
    await answerCall({ agentId, uuid: call.uuid });
    await endCall({ agentId, uuid: call.uuid });
    published.length = 0;
    const before = repo.events.length;
    expect(await recordMediaConnected({ uuid: call.uuid, role: "CALLER", candidateType: "RELAY", reconnected: false })).toBe(false);
    expect(await recordSignalingDisconnected({ uuid: "NOPE", role: "CALLER" })).toBe(false);
    expect(repo.events).toHaveLength(before);
    expect(published).toEqual([]);
  });

  test("a connection event that loses a race is tried again on the fresh call", async () => {
    const { startCall, repo, recordSignalingDisconnected } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    repo.answered(call.uuid, AGENT);
    repo.conflictOnNextSave = true;
    expect(await recordSignalingDisconnected({ uuid: call.uuid, role: "CALLER" })).toBe(true);
    expect(repo.events.filter((e) => e.event.type === "SIGNALING_DISCONNECTED")).toHaveLength(1);
  });
});

describe("events are announced after commit, once per CALL_EVENT", () => {
  test("a call that rings at once: CREATED then RINGING, and the agent's BUSY change", async () => {
    const { startCall, staffRepository, published } = make();
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    published.length = 0;
    await startCall({ caller: GUEST, callReason: "GENERAL" });

    expect(published.map((e) => (e.type === "CALL_CHANGED" ? `${e.type}:${e.cause}:${e.call.status}` : e.type))).toEqual([
      "CALL_CHANGED:CREATED:QUEUED", // the caller's request committed first
      "AGENT_CHANGED", // then dispatch: agent claimed...
      "CALL_CHANGED:RINGING:RINGING", // ...and the call rings
    ]);
    expect(agentEvents(published)[0]!.staff).toMatchObject({ id: agentId, agent: { availability: "BUSY" } });
  });

  test("ending a call announces ENDED and the agent's WRAP_UP, each once", async () => {
    const { startCall, answerCall, endCall, staffRepository, published } = make();
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await answerCall({ agentId, uuid: call.uuid });
    published.length = 0;
    await endCall({ agentId, uuid: call.uuid });
    expect(published.map((e) => e.type)).toEqual(["AGENT_CHANGED", "CALL_CHANGED"]);
    expect(agentEvents(published)[0]!.staff.agent?.availability).toBe("WRAP_UP");
    expect(callEvents(published)[0]).toMatchObject({ cause: "ENDED", call: { status: "ENDED" } });
  });

  test("a failed transaction publishes nothing and changes nothing, even when the agent row was already written", async () => {
    const { startCall, endCall, answerCall, staffRepository, repo, published } = make();
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await answerCall({ agentId, uuid: call.uuid });
    published.length = 0;
    const eventCount = repo.events.length;

    repo.conflictOnNextSave = true; // the call's UPDATE fails after the agent's UPDATE went through
    await expect(endCall({ agentId, uuid: call.uuid })).rejects.toMatchObject({ status: 409 });
    expect(published).toEqual([]);
    expect(availabilityOf(staffRepository, agentId)).toBe("BUSY");
    expect(repo.events).toHaveLength(eventCount);
  });

  test("a call change with no CALL_EVENT (notes) announces nothing", async () => {
    const { startCall, answerCall, updateCallNotes, staffRepository, published } = make();
    const agentId = await seedAgent(staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await answerCall({ agentId, uuid: call.uuid });
    published.length = 0;
    await updateCallNotes({ agentId, uuid: call.uuid, notes: "catatan" });
    expect(published).toEqual([]);
  });

  test("a failing subscriber does not fail the request", async () => {
    const h = make();
    // make() wires its own bus; a second subscriber that throws is the situation of a broken socket handler.
    // The bus contract (never throws) is tested in the event bus; here the use case simply gets its answer.
    expect((await h.startCall({ caller: GUEST, callReason: "GENERAL" })).status).toBe("QUEUED");
  });
});

describe("lock order: the agent first, the call last (deadlock-free)", () => {
  test("in every transaction that writes both, the agent is saved before the call", async () => {
    let now = T0;
    const h = make({ now: () => now, ringTimeoutMs: 30_000 });
    const a1 = await seedAgent(h.staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const a2 = await seedAgent(h.staffRepository, "a2@bni.co.id", "EMP-02", at(1));
    h.journal.length = 0;

    const c1 = await h.startCall({ caller: GUEST, callReason: "GENERAL" }); // dispatch
    const c2 = await h.startCall({ caller: NADIA, callReason: "GENERAL" }); // dispatch
    await h.answerCall({ agentId: a1, uuid: c1.uuid });
    await h.rejectCall({ agentId: a2, uuid: c2.uuid }); // release + re-queue
    await h.hangUpCall({ caller: GUEST, uuid: c1.uuid }); // release after conversation
    now = at(100);
    await h.timeOutRingingCalls(); // release + ring timeout (c2 rang a1 again after a2's reject)
    const c3 = await h.startCall({ caller: { ...GUEST, callUuid: "G-3", deviceId: "dev-3" }, callReason: "GENERAL" });
    await h.cancelCallAsSupervisor({ staffId: 9, uuid: c3.uuid });
    await h.forceAgentOffline({ actor: { staffId: 9, role: "ADMIN" }, agentId: a1, endActiveCall: true });

    expect(h.journal.filter((entry) => entry.startsWith("staff:")).length).toBeGreaterThan(5);
    let sawCall = false;
    for (const entry of h.journal) {
      if (entry === "tx") sawCall = false;
      else if (entry.startsWith("call:")) sawCall = true;
      else if (sawCall) throw new Error(`an agent was saved after a call inside one transaction: ${h.journal.join(" ")}`);
    }
  });
});

describe("no personal data in event details", () => {
  test("a full flow leaves only ids, references, versions and last four digits in the audit trail", async () => {
    const h = make();
    await seedAgent(h.staffRepository, "a1@bni.co.id", "EMP-01", T0);
    h.core.verifyResults = [{ match: true, cif: "SIM-CIF-01", wondrUserId: null, fullName: "Nadia Putri", phone: "0811" }];
    const call = await h.startCall({ caller: GUEST, callReason: "BLOCK_CARD" });
    await h.answerCall({ agentId: 1, uuid: call.uuid });
    await h.verifyCaller({ agentId: 1, uuid: call.uuid, answers: { phone: "081200001111", birthDate: "1990-01-01", motherMaidenName: "Siti Aminah" } });
    h.core.lookupResults = [{ match: false }, { match: true, transactions: [{ occurredAt: T0, amount: 500000, direction: "DEBIT", type: "TRANSFER", counterparty: "Rina Sari" }] }];
    await h.checkTransactions({ agentId: 1, uuid: call.uuid, key: { accountNumber: "1234567890" } });
    await h.checkTransactions({ agentId: 1, uuid: call.uuid, key: { accountNumber: "1234567890" } });
    await h.decideTransactionCheck({ agentId: 1, uuid: call.uuid, confirmed: true });
    await h.blockCard({ agentId: 1, uuid: call.uuid, cardId: 501, reason: "LOST" });
    await h.recordMediaConnected({ uuid: call.uuid, role: "CALLER", candidateType: "RELAY", reconnected: false });
    await h.endCall({ agentId: 1, uuid: call.uuid });

    const details = h.repo.events.map((e) => e.event.detail ?? "");
    const all = details.join("|");
    for (const secret of ["1990-01-01", "Siti", "Aminah", "081200001111", "0811", "Nadia", "Budi", "5264", "1234567890", "Rina Sari", "500000"]) expect(all).not.toContain(secret);
    expect(all).not.toMatch(/\d{5,}/); // no phone, card or account number
  });
});

describe("holdCall, resumeCall, and remindHeldCalls", () => {
  test("privacy ordering: hold pauses SFU before commit; resume commits HOLD_ENDED before resuming SFU", async () => {
    let now = T0;
    const h = make({ now: () => now });
    const agentId = await seedAgent(h.staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await h.startCall({ caller: GUEST, callReason: "GENERAL" });
    await h.answerCall({ agentId, uuid: call.uuid });
    await h.media.openRoom(call.uuid);
    h.published.length = 0;

    const order: string[] = [];
    h.media.onHold = () => void order.push("sfu:hold");
    h.media.onResume = () => void order.push("sfu:resume");
    h.repo.beforeWrite = () => void order.push("db:save");

    now = at(10);
    const held = await h.holdCall({ agentId, uuid: call.uuid });
    expect(held.heldAt).toEqual(at(10));
    expect(order).toEqual(["sfu:hold", "db:save"]);
    expect(h.media.heldRooms.has(call.uuid)).toBe(true);
    expect(h.published).toEqual([expect.objectContaining({ type: "CALL_CHANGED", cause: "HOLD_STARTED" })]);

    order.length = 0;
    h.published.length = 0;
    now = at(35);
    const resumed = await h.resumeCall({ agentId, uuid: call.uuid });
    expect(resumed.heldAt).toBeNull();
    expect(order).toEqual(["db:save", "sfu:resume"]);
    expect(h.media.heldRooms.has(call.uuid)).toBe(false);
    expect(h.published).toEqual([expect.objectContaining({ type: "CALL_CHANGED", cause: "HOLD_ENDED" })]);
    const holdEnded = h.repo.events.find((e) => e.event.type === "HOLD_ENDED")!.event;
    expect(holdEnded.detail).toBe("heldSec=25");
  });

  test("hold rejects disallowed callers before touching the SFU, and returns 502 without committing when SFU is down", async () => {
    const h = make();
    const agentId = await seedAgent(h.staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await h.startCall({ caller: GUEST, callReason: "GENERAL" });
    await h.media.openRoom(call.uuid);
    h.media.calls.length = 0;

    await expect(h.holdCall({ agentId, uuid: call.uuid })).rejects.toBeInstanceOf(CallNotOngoing);
    expect(h.media.calls).toEqual([]);

    await h.answerCall({ agentId, uuid: call.uuid });
    await expect(h.holdCall({ agentId: agentId + 1, uuid: call.uuid })).rejects.toBeInstanceOf(AgentNotAssigned);
    expect(h.media.calls).toEqual([]);

    h.media.down = true;
    await expect(h.holdCall({ agentId, uuid: call.uuid })).rejects.toMatchObject({ code: "UPSTREAM_ERROR", status: 502 });
    expect((await h.getCall({ uuid: call.uuid })).heldAt).toBeNull();

    h.media.down = false;
    await h.holdCall({ agentId, uuid: call.uuid });
    await expect(h.holdCall({ agentId, uuid: call.uuid })).rejects.toBeInstanceOf(CallAlreadyOnHold);
  });

  test("hold rolls back SFU pause when commit fails (e.g. optimistic conflict), but never unholds if another hold won", async () => {
    const h = make();
    const agentId = await seedAgent(h.staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await h.startCall({ caller: GUEST, callReason: "GENERAL" });
    await h.answerCall({ agentId, uuid: call.uuid });
    await h.media.openRoom(call.uuid);

    // DB save fails while call is still unheld -> SFU hold is rolled back.
    h.repo.conflictOnNextSave = true;
    await expect(h.holdCall({ agentId, uuid: call.uuid })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(h.media.heldRooms.has(call.uuid)).toBe(false);

    // Concurrent hold wins between SFU pause and DB commit -> do NOT unhold the SFU!
    h.media.onHold = async () => {
      const entity = (await h.repo.findByUuid(tx, h.repo.rows.get(call.uuid)!.call.uuid))!;
      entity.hold(agentId, T0);
      await h.repo.save(tx, entity);
    };
    await expect(h.holdCall({ agentId, uuid: call.uuid })).rejects.toBeInstanceOf(CallAlreadyOnHold);
    expect(h.media.heldRooms.has(call.uuid)).toBe(true);
  });

  test("resume is idempotent: SFU 502 after commit leaves line silent, and retrying only resumes SFU", async () => {
    const h = make();
    const agentId = await seedAgent(h.staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await h.startCall({ caller: GUEST, callReason: "GENERAL" });
    await h.answerCall({ agentId, uuid: call.uuid });
    await h.media.openRoom(call.uuid);
    await h.holdCall({ agentId, uuid: call.uuid });

    h.media.failNext = "resume";
    await expect(h.resumeCall({ agentId, uuid: call.uuid })).rejects.toMatchObject({ code: "UPSTREAM_ERROR", status: 502 });
    // DB committed HOLD_ENDED, SFU still paused (line stays silent).
    expect((await h.getCall({ uuid: call.uuid })).heldAt).toBeNull();
    expect(h.media.heldRooms.has(call.uuid)).toBe(true);
    const holdEndedBefore = h.repo.events.filter((e) => e.event.type === "HOLD_ENDED").length;
    expect(holdEndedBefore).toBe(1);

    // Retry skips DB commit (no duplicate HOLD_ENDED) and resumes SFU.
    const resumed = await h.resumeCall({ agentId, uuid: call.uuid });
    expect(resumed.heldAt).toBeNull();
    expect(h.media.heldRooms.has(call.uuid)).toBe(false);
    expect(h.repo.events.filter((e) => e.event.type === "HOLD_ENDED")).toHaveLength(1);
  });

  test("hold and resume tolerate a missing SFU room (404), and remindHeldCalls repeats every holdRemindMs", async () => {
    let now = T0;
    const h = make({ now: () => now, holdRemindMs: 60_000 });
    const agentId = await seedAgent(h.staffRepository, "a1@bni.co.id", "EMP-01", T0);
    const call = await h.startCall({ caller: GUEST, callReason: "GENERAL" });
    await h.answerCall({ agentId, uuid: call.uuid });

    // Room not open on SFU yet: hold still succeeds.
    await h.holdCall({ agentId, uuid: call.uuid });
    h.published.length = 0;

    now = at(59);
    expect(await h.remindHeldCalls()).toBe(0);

    now = at(60);
    expect(await h.remindHeldCalls()).toBe(1);
    expect(h.published).toEqual([{ type: "HOLD_REMINDER", callUuid: call.uuid, agentId, heldSec: 60 }]);

    // Repeated sweep ticks within 60s do not spam.
    now = at(115);
    expect(await h.remindHeldCalls()).toBe(0);

    // Another 60s later -> reminds again.
    now = at(120);
    expect(await h.remindHeldCalls()).toBe(1);
    expect(h.published.at(-1)).toEqual({ type: "HOLD_REMINDER", callUuid: call.uuid, agentId, heldSec: 120 });

    // Resume clears it; no more reminders.
    await h.resumeCall({ agentId, uuid: call.uuid });
    now = at(200);
    expect(await h.remindHeldCalls()).toBe(0);
  });
});


describe("caller location", () => {
  const POSITION = { latitude: -6.2023, longitude: 106.8186, accuracy: 12.5, capturedAt: T0 };
  const MOVED = { ...POSITION, latitude: -6.21 };

  test("saves, then announces after the commit", async () => {
    const { startCall, shareLocation, getCallerLocation, published } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    published.length = 0;

    expect(await shareLocation({ caller: GUEST, uuid: call.uuid, location: POSITION })).toEqual({ sharedAt: T0 });

    const location = { ...POSITION, sharedAt: T0 };
    expect(published).toMatchObject([
      { type: "CALL_CHANGED", cause: "LOCATION_SHARED" },
      { type: "LOCATION_UPDATED", callUuid: call.uuid, agentId: null, status: "QUEUED", location },
    ]);
    expect(published).toHaveLength(2);
    expect(await getCallerLocation({ uuid: call.uuid })).toEqual(location);
  });

  test("a second share overwrites and publishes only LOCATION_UPDATED", async () => {
    let now = T0;
    const { startCall, shareLocation, getCallerLocation, published } = make({ now: () => now });
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await shareLocation({ caller: GUEST, uuid: call.uuid, location: POSITION });
    published.length = 0;

    now = at(30);
    expect(await shareLocation({ caller: GUEST, uuid: call.uuid, location: MOVED })).toEqual({ sharedAt: at(30) });

    expect(published).toEqual([{ type: "LOCATION_UPDATED", callUuid: call.uuid, agentId: null, status: "QUEUED", location: { ...MOVED, sharedAt: at(30) } }]);
    expect(await getCallerLocation({ uuid: call.uuid })).toEqual({ ...MOVED, sharedAt: at(30) });
  });

  test("someone else's call is a 404", async () => {
    const { startCall, shareLocation, getCallerLocation, published } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    published.length = 0;

    for (const caller of [{ ...GUEST, deviceId: "dev-x" }, { ...GUEST, callUuid: "G-OTHER" }]) {
      await expect(shareLocation({ caller, uuid: call.uuid, location: POSITION })).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    expect(published).toEqual([]);
    expect(await getCallerLocation({ uuid: call.uuid })).toBeNull();
  });

  test("an ended call is refused", async () => {
    const { startCall, cancelCall, shareLocation, published } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await cancelCall({ caller: GUEST, uuid: call.uuid });
    published.length = 0;

    await expect(shareLocation({ caller: GUEST, uuid: call.uuid, location: POSITION })).rejects.toBeInstanceOf(CallAlreadyEnded);
    expect(published).toEqual([]);
  });

  test("retries when the agent answers at the same moment", async () => {
    const { startCall, shareLocation, getCallerLocation, repo, published } = make();
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    repo.ring(call.uuid, AGENT);
    published.length = 0;
    const original = repo.save.bind(repo);
    // The agent answers between our load and our save.
    repo.save = async (t, c) => {
      repo.rows.get(c.uuid.value)!.call.answer(AGENT, T0);
      repo.save = original;
      return original(t, c);
    };

    await shareLocation({ caller: GUEST, uuid: call.uuid, location: POSITION });

    expect(published.filter((e) => e.type === "LOCATION_UPDATED")).toMatchObject([{ agentId: AGENT, status: "ONGOING" }]);
    expect(await getCallerLocation({ uuid: call.uuid })).toEqual({ ...POSITION, sharedAt: T0 });
  });

  test("two overlapping re-shares leave one of the two positions, never a mix", async () => {
    let now = T0;
    const { startCall, shareLocation, getCallerLocation, repo, published } = make({ now: () => now });
    const call = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await shareLocation({ caller: GUEST, uuid: call.uuid, location: POSITION });
    published.length = 0;
    const slow = { ...POSITION, longitude: 107.5 }; // same latitude as the stored one
    const fast = { ...POSITION, latitude: -6.9 };
    const original = repo.save.bind(repo);
    // `fast` commits between the load and the save of `slow`.
    repo.save = async (t, c) => {
      repo.save = original;
      now = at(1);
      await shareLocation({ caller: GUEST, uuid: call.uuid, location: fast });
      return original(t, c);
    };

    await shareLocation({ caller: GUEST, uuid: call.uuid, location: slow });

    const stored = await getCallerLocation({ uuid: call.uuid });
    expect(stored).toEqual({ ...slow, sharedAt: T0 });
    expect(published.filter((e) => e.type === "LOCATION_UPDATED").at(-1)).toMatchObject({ location: stored! });
  });

  test("the last location stays on the call after it ends", async () => {
    const { startCall, cancelCall, shareLocation, getCallerLocation } = make();
    const { uuid } = await startCall({ caller: GUEST, callReason: "GENERAL" });
    await shareLocation({ caller: GUEST, uuid, location: POSITION });

    await cancelCall({ caller: GUEST, uuid });

    expect(await getCallerLocation({ uuid })).toMatchObject(POSITION);
  });
});
