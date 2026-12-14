import { describe, expect, test } from "bun:test";
import { CallerNotVerified } from "../../src/entities/call/call.errors";
import { CallSession } from "../../src/entities/call/call-session.entity";
import { Cif, Customer } from "../../src/entities/customer/customer.entity";
import { Staff, type StaffRole } from "../../src/entities/staff/staff.entity";
import { EXPIRY_MESSAGE, sequenceOf, Ticket, ticketNumberFor } from "../../src/entities/ticket/ticket.entity";
import { TicketClosed, TicketNotWaiting, TicketNumberTaken } from "../../src/entities/ticket/ticket.errors";
import { AppError, notFound } from "../../src/shared/app-error";
import { makeEventBus } from "../../src/shared/event-bus";
import { setupLogger } from "../../src/shared/logger";
import type { AppEvent } from "../../src/use-cases/app-events";
import type { CallerIdentity } from "../../src/use-cases/call.use-cases";
import { makeTicketUseCases, type TicketStaff } from "../../src/use-cases/ticket.use-cases";
import { FakeCallSessionRepository } from "../fakes/call-session-repository.fake";
import { FakeCustomerRepository } from "../fakes/customer-repository.fake";
import { FakeStaffRepository } from "../fakes/staff-repository.fake";
import { FakeTicketRepository } from "../fakes/ticket-repository.fake";
import { makeFakeTransaction } from "../fakes/transaction.fake";

setupLogger("silent");

const T0 = new Date("2026-12-07T08:00:00Z");
const HOUR = 3_600_000;
const EXPIRY = 7 * 24 * HOUR;
const tx = {} as never;

// Staff ids: agents 1 and 2, supervisor 3, admin 4, an inactive agent 5, a second supervisor 6.
const AGENT1: TicketStaff = { staffId: 1, role: "AGENT" };
const AGENT2: TicketStaff = { staffId: 2, role: "AGENT" };
const SUP: TicketStaff = { staffId: 3, role: "SUPERVISOR" };
const ADMIN: TicketStaff = { staffId: 4, role: "ADMIN" };

async function make() {
  const calls = new FakeCallSessionRepository();
  const customers = new FakeCustomerRepository();
  const staff = new FakeStaffRepository();
  const tickets = new FakeTicketRepository({ calls, customers, staff });
  const journal: string[] = [];
  calls.journal = journal;
  staff.journal = journal;
  tickets.journal = journal;
  const bus = makeEventBus<AppEvent>();
  const published: AppEvent[] = [];
  bus.subscribe((event) => void published.push(event));
  const clock = { now: T0 };

  const addStaff = async (role: StaffRole, name: string, active = true) => {
    const s = Staff.register({
      fullName: name,
      email: `${name.toLowerCase().replace(/ /g, ".")}@bni.co.id`,
      passwordHash: "x".repeat(20),
      role,
      employeeCode: role === "AGENT" ? `E-${name}` : null,
      now: T0,
    });
    await staff.save(tx, s);
    if (!active) {
      const loaded = (await staff.findById(tx, s.id!))!;
      loaded.deactivate(T0);
      await staff.save(tx, loaded);
    }
  };
  await addStaff("AGENT", "Agent One");
  await addStaff("AGENT", "Agent Two");
  await addStaff("SUPERVISOR", "Super Visor");
  await addStaff("ADMIN", "Ad Min");
  await addStaff("AGENT", "Gone Agent", false);
  await addStaff("SUPERVISOR", "Other Super");
  journal.length = 0;

  const customer = Customer.register({ cif: Cif.of("CIF-1"), fullName: "Nadia", phone: "+62 812-1111-2222", now: T0 });
  await customers.save(tx, customer);
  const other = Customer.register({ cif: Cif.of("CIF-2"), fullName: "Bayu", phone: "081299990000", now: T0 });
  await customers.save(tx, other);
  const noPhoneCustomer = Customer.register({ cif: Cif.of("CIF-3"), fullName: "Citra", phone: null, now: T0 });
  await customers.save(tx, noPhoneCustomer);

  const getCallerCall = async ({ caller, uuid }: { caller: CallerIdentity; uuid: string }) => {
    const row = calls.rows.get(uuid);
    if (!row || row.call.deviceId !== caller.deviceId) throw notFound("Call not found");
    return (await calls.findSummaryByUuid(uuid))!;
  };

  const useCases = makeTicketUseCases({
    ticketRepository: tickets,
    callSessionRepository: calls,
    customerRepository: customers,
    staffRepository: staff,
    transaction: makeFakeTransaction({ calls, staff, tickets }),
    clock: () => clock.now,
    bus,
    getCallerCall,
    waitingExpiryMs: EXPIRY,
  });

  let n = 0;
  /**
   * A saved call. Each one gets its own device and the agent given. A guest whose call was answered is verified as
   * Citra (CIF-3, no phone of her own, so the guest's phone stays the contact) unless `verified` says otherwise:
   * staff tickets need a known caller. `verified: false` keeps the guest unverified.
   */
  async function seedCall(
    status: "QUEUED" | "RINGING" | "ONGOING" | "ENDED" | "FAILED" | "MISSED" | "CANCELLED",
    o: { agent?: number; reason?: "GENERAL" | "LOGIN_ISSUE" | "BLOCK_CARD" | "FRAUD_REPORT"; auth?: Customer; guestPhone?: string | null; verified?: boolean | Customer; failedVerification?: boolean } = {},
  ) {
    const i = ++n;
    const agentId = o.agent ?? 1;
    const reason = o.reason ?? "GENERAL";
    const call = o.auth
      ? CallSession.startAuthenticated({ customerId: o.auth.id!, deviceId: `dev-${i}`, callReason: reason, now: T0 })
      : CallSession.startGuest({ uuid: `CALL-${i}`, deviceId: `dev-${i}`, guestName: "Budi", guestPhone: o.guestPhone ?? null, callReason: reason, now: T0 });
    if (status === "MISSED") call.markMissed(T0);
    if (status === "CANCELLED") call.cancelByCaller(T0);
    if (status === "RINGING" || status === "ONGOING" || status === "ENDED" || status === "FAILED") {
      call.ring(agentId, T0);
      if (status !== "RINGING") {
        call.answer(agentId, T0);
        // Verification only happens while ONGOING, so apply it before ending/failing the call.
        const verifyAs = o.auth || o.failedVerification || o.verified === false ? null : o.verified instanceof Customer ? o.verified : noPhoneCustomer;
        if (verifyAs) call.recordVerificationSuccess(agentId, verifyAs.id!, T0);
        if (o.failedVerification) {
          for (let k = 0; k < 3; k++) call.recordVerificationFailure(agentId, T0);
        }
      }
      if (status === "ENDED") call.endByAgent(agentId, T0);
      if (status === "FAILED") call.markFailed(T0, "lost");
    }
    await calls.save(tx, call);
    const authCaller: CallerIdentity | null = o.auth
      ? { type: "AUTHENTICATED", cif: o.auth.cif.value, wondrUserId: `u-${i}`, fullName: o.auth.snapshot().fullName, phone: o.auth.snapshot().phone, deviceId: `dev-${i}` }
      : null;
    return {
      uuid: call.uuid.value,
      deviceId: `dev-${i}`,
      authCaller,
      guestCaller: { type: "GUEST" as const, callUuid: call.uuid.value, deviceId: `dev-${i}`, guestName: "Budi", guestPhone: o.guestPhone ?? null },
    };
  }

  const create = (actor: TicketStaff, callUuid: string, over: Partial<Parameters<typeof useCases.createTicket>[0]> = {}) =>
    useCases.createTicket({ actor, callUuid, subject: "Transfer gagal", description: "Dana belum kembali", ...over });

  /** Creates a ticket on a fresh ENDED call of agent 1 and returns its number. */
  async function newTicket(over: Partial<Parameters<typeof useCases.createTicket>[0]> = {}, callOpts: Parameters<typeof seedCall>[1] = {}) {
    const { uuid } = await seedCall("ENDED", callOpts);
    const t = await create(over.actor ?? AGENT1, uuid, over);
    published.length = 0;
    journal.length = 0;
    return t.ticketNumber;
  }

  return { ...useCases, calls, customers, staff, tickets, bus, published, journal, clock, customer, other, noPhoneCustomer, seedCall, create, newTicket };
}

const isoOf = (e: AppEvent) => (e.type === "CALL_CHANGED" ? `CALL_CHANGED:${e.cause}` : e.type);
const reject = async (p: Promise<unknown>) => (await p.then(() => null, (e: unknown) => e)) as AppError | null;

describe("createTicket", () => {
  test("an agent writes a ticket on their ongoing call: ticket + CREATED event + the call's TICKET_CREATED event, announced after commit", async () => {
    const t = await make();
    const { uuid } = await t.seedCall("ONGOING", { reason: "LOGIN_ISSUE", guestPhone: "0812-0000-1111" });
    const created = await t.create(AGENT1, uuid, { subject: "  Tidak bisa masuk ", description: "Perangkat baru" });

    expect(created).toMatchObject({
      ticketNumber: "TKT-20261207-0001",
      subject: "Tidak bisa masuk",
      category: "LOGIN_ISSUE", // from the call reason
      priority: "MEDIUM",
      status: "CREATED",
      callUuid: uuid,
      createdBy: 1,
      assignedTo: null,
      contactPhone: "0812-0000-1111", // the verified customer has no phone of their own
      customer: { cif: "CIF-3", fullName: "Citra" },
      overdue: false,
    });
    expect(created.slaDueAt).toEqual(new Date(T0.getTime() + 72 * HOUR));
    expect(created.events.map((e) => [e.type, e.actorType, e.actorId, e.actorName, e.isPublic])).toEqual([["CREATED", "AGENT", 1, "Agent One", true]]);

    expect(t.calls.events.at(-1)?.event).toMatchObject({ type: "TICKET_CREATED", actor: { type: "AGENT", id: 1 }, detail: "ticket=TKT-20261207-0001" });
    expect(t.published.map(isoOf)).toEqual(["CALL_CHANGED:TICKET_CREATED", "TICKET_CREATED"]);
    expect(t.published.at(-1)).toEqual({ type: "TICKET_CREATED", ticketNumber: "TKT-20261207-0001", subject: "Tidak bisa masuk", callUuid: uuid });
  });

  test("the category follows the call reason, the priority the category; both can be chosen", async () => {
    const t = await make();
    for (const [reason, category, priority] of [
      ["BLOCK_CARD", "CARD_REPLACEMENT", "HIGH"],
      ["FRAUD_REPORT", "FRAUD_INVESTIGATION", "HIGH"],
      ["GENERAL", "GENERAL", "MEDIUM"],
    ] as const) {
      const { uuid } = await t.seedCall("ENDED", { reason });
      expect(await t.create(AGENT1, uuid)).toMatchObject({ category, priority });
    }
    const { uuid } = await t.seedCall("ENDED", { reason: "BLOCK_CARD" });
    expect(await t.create(AGENT1, uuid, { category: "TRANSACTION_DISPUTE", priority: "URGENT" })).toMatchObject({ category: "TRANSACTION_DISPUTE", priority: "URGENT" });
  });

  test("the customer is linked when the call is LOGGED_IN or VERIFIED, with the customer's phone", async () => {
    const t = await make();
    const logged = await t.seedCall("ONGOING", { auth: t.customer, guestPhone: null });
    expect(await t.create(AGENT1, logged.uuid)).toMatchObject({ customer: { cif: "CIF-1", fullName: "Nadia" }, contactPhone: "+62 812-1111-2222" });

    const verified = await t.seedCall("ONGOING", { agent: 2, verified: t.other, guestPhone: "0811-0000-0000" });
    // The verified guest's customer (CIF-2) wins over the phone the guest typed.
    expect(await t.create(AGENT2, verified.uuid)).toMatchObject({ customer: { cif: "CIF-2" }, contactPhone: "081299990000" });
  });

  test("an answered guest must be verified first, so the ticket never lacks a customer: 409, nothing written", async () => {
    const t = await make();
    const unverified = await t.seedCall("ONGOING", { verified: false, guestPhone: "0811-0000-0000" });
    const ended = await t.seedCall("ENDED", { agent: 2, verified: false, guestPhone: "0811-0000-0000" });
    const failed = await t.seedCall("ENDED", { agent: 2, guestPhone: "0813-0000-0000", failedVerification: true });
    const dropped = await t.seedCall("FAILED", { agent: 2, verified: false });
    for (const [actor, uuid] of [[AGENT1, unverified.uuid], [AGENT2, ended.uuid], [AGENT2, failed.uuid], [AGENT2, dropped.uuid], [SUP, ended.uuid]] as const) {
      expect(await t.create(actor, uuid).catch((e: unknown) => e)).toBeInstanceOf(CallerNotVerified);
    }
    expect([...t.tickets.rows.keys()]).toEqual([]);
    expect(t.calls.events.filter((e) => e.event.type === "TICKET_CREATED")).toHaveLength(0);
    expect(t.published).toEqual([]);
  });

  test("the phone the agent asked for: a fallback when the customer has none, never over the customer's own", async () => {
    const t = await make();
    // Verified as Citra (no phone): the number the agent asked for wins over the one the guest typed.
    const typed = await t.seedCall("ENDED", { guestPhone: "0811-0000-0000" });
    expect(await t.create(AGENT1, typed.uuid, { contactPhone: " 0812-7777-8888 " })).toMatchObject({ customer: { cif: "CIF-3" }, contactPhone: "0812-7777-8888" });
    const logged = await t.seedCall("ENDED", { auth: t.customer });
    expect(await t.create(AGENT1, logged.uuid, { contactPhone: "0812-7777-8888" })).toMatchObject({ contactPhone: "+62 812-1111-2222" });

    // Still optional. But a number nobody can call or look up is a typo.
    const refused = await t.seedCall("ENDED");
    expect(await t.create(AGENT1, refused.uuid)).toMatchObject({ contactPhone: null });
    expect((await reject(t.create(AGENT1, refused.uuid, { contactPhone: "abc" })))?.status).toBe(400);
  });

  test("a supervisor's callback ticket for a call nobody answered stays a phone number the guest can look up", async () => {
    const t = await make();
    const missed = await t.seedCall("MISSED");
    const ticket = await t.create(SUP, missed.uuid, { contactPhone: " 0812-7777-8888 " });
    expect(ticket).toMatchObject({ customer: null, contactPhone: "0812-7777-8888" });
    expect(await t.lookupGuestTicket({ ticketNumber: ticket.ticketNumber, phone: "+62 81277778888" })).toMatchObject({ ticketNumber: ticket.ticketNumber });
  });

  test("an agent needs the call to be theirs and answered; a supervisor may use any call; an admin only reads", async () => {
    const t = await make();
    const mine = await t.seedCall("ONGOING");
    expect((await reject(t.create(AGENT2, mine.uuid)))?.status).toBe(403);
    expect((await reject(t.create(ADMIN, mine.uuid)))?.status).toBe(403);

    // Calls without an agent assigned cannot be used by an agent (403).
    for (const status of ["QUEUED", "MISSED", "CANCELLED"] as const) {
      const { uuid } = await t.seedCall(status, { agent: 1 });
      const err = await reject(t.create(AGENT1, uuid));
      expect(err?.status).toBe(403);
    }
    // A call ringing for agent 2 is refused with 409 for agent 2 (not answered yet) and 403 for agent 1 (not theirs).
    const ringing = await t.seedCall("RINGING", { agent: 2 });
    expect((await reject(t.create(AGENT2, ringing.uuid)))?.status).toBe(409);
    expect((await reject(t.create(AGENT1, ringing.uuid)))?.status).toBe(403);
    expect([...t.tickets.rows.keys()]).toEqual([]);

    // The statuses an agent may use: ONGOING, ENDED, FAILED.
    const ended = await t.seedCall("ENDED");
    const failed = await t.seedCall("FAILED");
    expect((await t.create(AGENT1, mine.uuid)).status).toBe("CREATED");
    expect((await t.create(AGENT1, ended.uuid)).status).toBe("CREATED");
    expect((await t.create(AGENT1, failed.uuid)).status).toBe("CREATED");

    // A supervisor may open one on a call that never connected.
    const missed = await t.seedCall("MISSED");
    const queued = await t.seedCall("QUEUED");
    expect((await t.create(SUP, missed.uuid)).createdBy).toBe(3);
    expect((await t.create(SUP, queued.uuid)).events[0]).toMatchObject({ actorType: "SUPERVISOR", actorId: 3 });
    expect(t.calls.events.filter((e) => e.event.type === "TICKET_CREATED").at(-1)!.event.actor).toEqual({ type: "SUPERVISOR", id: 3 });
  });

  test("an unknown call is a 404", async () => {
    const t = await make();
    expect((await reject(t.create(SUP, "NOPE")))?.status).toBe(404);
  });

  test("lock order: the call row is saved before the ticket row", async () => {
    const t = await make();
    const { uuid } = await t.seedCall("ONGOING");
    t.journal.length = 0;
    await t.create(AGENT1, uuid);
    expect(t.journal).toEqual([`call:${uuid}`, "ticket:TKT-20261207-0001"]);
  });

  test("all or nothing: when the ticket cannot be written the call keeps no TICKET_CREATED event and nothing is announced", async () => {
    const t = await make();
    const { uuid } = await t.seedCall("ONGOING");
    const eventsBefore = t.calls.events.length;
    t.tickets.beforeInsert = () => {
      throw new AppError("INTERNAL_ERROR", "disk full");
    };
    expect((await reject(t.create(AGENT1, uuid)))?.status).toBe(500);
    expect(t.calls.events.length).toBe(eventsBefore);
    expect(t.tickets.rows.size).toBe(0);
    expect(t.published).toEqual([]);
  });

  test("numbers count up per UTC day and start again the next day", async () => {
    const t = await make();
    const a = await t.seedCall("ONGOING", { agent: 1 });
    const b = await t.seedCall("ENDED", { agent: 2 });
    expect((await t.create(AGENT1, a.uuid)).ticketNumber).toBe("TKT-20261207-0001");
    expect((await t.create(AGENT1, a.uuid)).ticketNumber).toBe("TKT-20261207-0002");
    expect((await t.create(AGENT2, b.uuid)).ticketNumber).toBe("TKT-20261207-0003");
    t.clock.now = new Date("2026-12-08T00:00:01Z");
    expect((await t.create(AGENT1, a.uuid)).ticketNumber).toBe("TKT-20261208-0001");
  });

  test("number race: a request that loses the unique constraint repeats with the next number", async () => {
    const t = await make();
    const { uuid } = await t.seedCall("ONGOING");
    let rival = 0;
    t.tickets.beforeInsert = (ticket) => {
      // Another request commits the very number this one just read, once.
      if (rival++ > 0) return;
      const taken = Ticket.open({ number: ticket.number, callId: null, customerId: 1, category: "GENERAL", subject: "x", description: "y", createdBy: { type: "AGENT", id: 2 }, now: T0 });
      t.tickets.rows.set(ticket.number, { ticket: Ticket.restore({ ...taken.snapshot(), id: 99 }, []), events: [] });
    };
    const created = await t.create(AGENT1, uuid);
    expect(created.ticketNumber).toBe("TKT-20261207-0002");
    expect(t.calls.events.filter((e) => e.event.type === "TICKET_CREATED")).toHaveLength(1); // the failed attempt left nothing behind
    expect(t.calls.events.at(-1)!.event.detail).toBe("ticket=TKT-20261207-0002");
    expect(t.published.filter((e) => e.type === "TICKET_CREATED")).toHaveLength(1);
  });

  test("number race, for real: two requests at once end with two different numbers", async () => {
    const t = await make();
    const a = await t.seedCall("ONGOING", { agent: 1 });
    const b = await t.seedCall("ONGOING", { agent: 2, verified: t.other }); // one active call per customer
    const [x, y] = await Promise.all([t.create(AGENT1, a.uuid), t.create(AGENT2, b.uuid)]);
    expect([x.ticketNumber, y.ticketNumber].sort()).toEqual(["TKT-20261207-0001", "TKT-20261207-0002"]);
  });

  test("a number that stays taken gives up after a few attempts with a clear error and writes nothing", async () => {
    const t = await make();
    const { uuid } = await t.seedCall("ONGOING");
    let attempts = 0;
    t.tickets.beforeInsert = (ticket) => {
      attempts++;
      throw new TicketNumberTaken(ticket.number);
    };
    const err = await t.create(AGENT1, uuid).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(TicketNumberTaken);
    expect(attempts).toBe(5);
    expect(t.published).toEqual([]);
    expect(t.calls.events.some((e) => e.event.type === "TICKET_CREATED")).toBe(false);
  });

  test("the number is formed from the highest one of the day, also past 9999", async () => {
    const t = await make();
    const { uuid } = await t.seedCall("ONGOING");
    const big = Ticket.open({ number: ticketNumberFor(T0, 9999), callId: null, customerId: 1, category: "GENERAL", subject: "s", description: "d", createdBy: { type: "AGENT", id: 1 }, now: T0 });
    await t.tickets.save(tx, big);
    expect((await t.create(AGENT1, uuid)).ticketNumber).toBe("TKT-20261207-10000");
    expect(sequenceOf("TKT-20261207-10000")).toBe(10000);
  });
});

describe("updateTicket and addTicketNote: who may do what", () => {
  test("an agent picks up a free ticket: IN_PROGRESS assigns them", async () => {
    const t = await make();
    const n = await t.newTicket(); // created by agent 1, unassigned
    const done = await t.updateTicket({ actor: AGENT2, ticketNumber: n, status: "IN_PROGRESS" }); // anyone may pick a free ticket up
    expect(done).toMatchObject({ status: "IN_PROGRESS", assignedTo: { id: 2, fullName: "Agent Two" } });
    expect(t.published.map(isoOf)).toEqual(["TICKET_CHANGED"]);
  });

  test("an agent cannot touch a ticket created and held by others, in any way", async () => {
    const t = await make();
    const n = await t.newTicket({ actor: SUP });
    await t.updateTicket({ actor: SUP, ticketNumber: n, assignedTo: 2 }); // created by SUP, held by AGENT2
    expect((await reject(t.updateTicket({ actor: AGENT1, ticketNumber: n, assignedTo: 1 })))?.status).toBe(403);
    expect((await reject(t.updateTicket({ actor: AGENT1, ticketNumber: n, priority: "URGENT" })))?.status).toBe(403);
    expect((await reject(t.addTicketNote({ actor: AGENT1, ticketNumber: n, message: "cek", isPublic: false })))?.status).toBe(403);
  });

  test("agent 1 created the ticket, so agent 1 may still change it while agent 2 holds it; agent 2 cannot once reassigned to supervisor", async () => {
    const t = await make();
    const n = await t.newTicket();
    await t.updateTicket({ actor: SUP, ticketNumber: n, assignedTo: 2 });
    // Created by agent 1 (rule: tickets they created).
    expect((await t.addTicketNote({ actor: AGENT1, ticketNumber: n, message: "cek", isPublic: false })).events.at(-1)?.type).toBe("INTERNAL_NOTE");
    // A ticket created by agent 1 and held by the supervisor stays open to agent 1, closed to agent 2.
    await t.updateTicket({ actor: SUP, ticketNumber: n, assignedTo: 3 });
    expect((await reject(t.addTicketNote({ actor: AGENT2, ticketNumber: n, message: "x", isPublic: false })))?.status).toBe(403);
    expect((await reject(t.updateTicket({ actor: AGENT2, ticketNumber: n, priority: "URGENT" })))?.status).toBe(403);
  });

  test("an agent may assign only themselves; a supervisor may assign any active agent or supervisor, never an admin or inactive account", async () => {
    const t = await make();
    const n = await t.newTicket();
    // Agent 1 cannot assign to agent 2.
    expect((await reject(t.updateTicket({ actor: AGENT1, ticketNumber: n, assignedTo: 2 })))?.status).toBe(403);
    // Agent 1 can assign to themselves.
    expect((await t.updateTicket({ actor: AGENT1, ticketNumber: n, assignedTo: 1 })).assignedTo).toEqual({ id: 1, fullName: "Agent One" });

    // Supervisor can assign to another agent or supervisor.
    expect((await t.updateTicket({ actor: SUP, ticketNumber: n, assignedTo: 2 })).assignedTo).toEqual({ id: 2, fullName: "Agent Two" });
    expect((await t.updateTicket({ actor: SUP, ticketNumber: n, assignedTo: 6 })).assignedTo).toEqual({ id: 6, fullName: "Other Super" });

    // Admin (4), inactive agent (5) and unknown id (999) are 400.
    expect((await reject(t.updateTicket({ actor: SUP, ticketNumber: n, assignedTo: 4 })))?.status).toBe(400);
    expect((await reject(t.updateTicket({ actor: SUP, ticketNumber: n, assignedTo: 5 })))?.status).toBe(400);
    expect((await reject(t.updateTicket({ actor: SUP, ticketNumber: n, assignedTo: 999 })))?.status).toBe(400);
  });

  test("an admin only reads: 403 on update and notes", async () => {
    const t = await make();
    const n = await t.newTicket();
    expect((await reject(t.updateTicket({ actor: ADMIN, ticketNumber: n, priority: "URGENT" })))?.status).toBe(403);
    expect((await reject(t.addTicketNote({ actor: ADMIN, ticketNumber: n, message: "hi", isPublic: false })))?.status).toBe(403);
  });

  test("a no-op update writes nothing and publishes nothing; lowercase numbers are normalized", async () => {
    const t = await make();
    const n = await t.newTicket({ priority: "MEDIUM" });
    const res = await t.updateTicket({ actor: AGENT1, ticketNumber: n.toLowerCase(), priority: "MEDIUM" });
    expect(res.ticketNumber).toBe(n);
    expect(t.journal).toEqual([]);
    expect(t.published).toEqual([]);
  });

  test("public and internal notes are recorded with the right visibility and announce TICKET_CHANGED", async () => {
    const t = await make();
    const n = await t.newTicket();
    await t.addTicketNote({ actor: AGENT1, ticketNumber: n, message: "Internal check", isPublic: false });
    const after = await t.addTicketNote({ actor: AGENT1, ticketNumber: n, message: "Kami sedang memproses", isPublic: true });
    expect(after.events.slice(-2).map((e) => [e.type, e.isPublic, e.message])).toEqual([
      ["INTERNAL_NOTE", false, "Internal check"],
      ["PUBLIC_UPDATE", true, "Kami sedang memproses"],
    ]);
    expect(t.published.map(isoOf)).toEqual(["TICKET_CHANGED", "TICKET_CHANGED"]);
  });

  test("conditional update: a concurrent edit fails with 409", async () => {
    const t = await make();
    const n = await t.newTicket();
    let raced = false;
    t.tickets.beforeUpdate = () => {
      if (raced) return;
      raced = true;
      // Simulate another writer changing the row before our UPDATE lands.
      const stored = t.tickets.rows.get(n)!;
      const s = stored.ticket.snapshot();
      stored.ticket = Ticket.restore({ ...s, updatedAt: new Date(s.updatedAt.getTime() + 5000) }, []);
    };
    expect((await reject(t.updateTicket({ actor: AGENT1, ticketNumber: n, priority: "URGENT" })))?.status).toBe(409);
    expect(t.published).toEqual([]);
  });

  test("unknown ticket is 404 on get, update and addTicketNote", async () => {
    const t = await make();
    expect((await reject(t.getTicket({ ticketNumber: "TKT-20261207-9999" })))?.status).toBe(404);
    expect((await reject(t.updateTicket({ actor: SUP, ticketNumber: "TKT-20261207-9999", priority: "HIGH" })))?.status).toBe(404);
    expect((await reject(t.addTicketNote({ actor: SUP, ticketNumber: "TKT-20261207-9999", message: "x", isPublic: false })))?.status).toBe(404);
  });
});

describe("listTickets and getTicket", () => {
  test("sorts open before closed then by slaDueAt, computes overdue dynamically, and supports every filter", async () => {
    const t = await make();
    const c1 = await t.seedCall("ENDED", { auth: t.customer });
    const c2 = await t.seedCall("ENDED", { auth: t.other, agent: 2 });

    const urgent = (await t.create(AGENT1, c1.uuid, { priority: "URGENT", category: "FRAUD_INVESTIGATION", subject: "Transaksi aneh" })).ticketNumber; // due +4h
    const low = (await t.create(AGENT1, c1.uuid, { priority: "LOW", category: "GENERAL", subject: "Pertanyaan umum" })).ticketNumber; // due +120h
    const waiting = (await t.create(AGENT2, c2.uuid, { priority: "URGENT", category: "LOGIN_ISSUE", subject: "Gagal login" })).ticketNumber; // due +4h, paused
    const done = (await t.create(AGENT2, c2.uuid, { priority: "URGENT", category: "CARD_REPLACEMENT", subject: "Kartu baru" })).ticketNumber; // due +4h, closed

    await t.updateTicket({ actor: AGENT2, ticketNumber: waiting, status: "IN_PROGRESS" });
    await t.updateTicket({ actor: AGENT2, ticketNumber: waiting, status: "WAITING_CUSTOMER", message: "Kirim tangkapan layar" });
    await t.updateTicket({ actor: AGENT2, ticketNumber: done, status: "IN_PROGRESS" });
    await t.updateTicket({ actor: AGENT2, ticketNumber: done, status: "COMPLETED", resolutionNotes: "Selesai diproses" });

    // Advance clock to +5h: urgent is overdue; waiting is paused (not overdue); done is closed (not overdue).
    t.clock.now = new Date(T0.getTime() + 5 * HOUR);

    const base = {
      q: null,
      statuses: [] as const,
      category: null,
      priority: null,
      assignedTo: null,
      unassigned: false,
      overdue: false,
      dueWithinHours: null,
      cif: null,
      callUuid: null,
      page: 1,
      pageSize: 20,
    };

    const all = await t.listTickets(base);
    expect(all.items.map((x) => [x.ticketNumber, x.overdue])).toEqual([
      [urgent, true],
      [waiting, false],
      [low, false],
      [done, false],
    ]);

    expect((await t.listTickets({ ...base, overdue: true })).items.map((x) => x.ticketNumber)).toEqual([urgent]);
    expect((await t.listTickets({ ...base, unassigned: true })).items.map((x) => x.ticketNumber)).toEqual([urgent, low]);
    expect((await t.listTickets({ ...base, assignedTo: 2 })).items.map((x) => x.ticketNumber)).toEqual([waiting, done]);
    expect((await t.listTickets({ ...base, statuses: ["WAITING_CUSTOMER", "COMPLETED"] })).items.map((x) => x.ticketNumber)).toEqual([waiting, done]);
    expect((await t.listTickets({ ...base, cif: "CIF-1" })).items.map((x) => x.ticketNumber)).toEqual([urgent, low]);
    expect((await t.listTickets({ ...base, callUuid: c2.uuid })).items.map((x) => x.ticketNumber)).toEqual([waiting, done]);
    expect((await t.listTickets({ ...base, q: "aneh" })).items.map((x) => x.ticketNumber)).toEqual([urgent]);
    expect((await t.listTickets({ ...base, dueWithinHours: 120 })).items.map((x) => x.ticketNumber)).toEqual([low]);
  });
});

describe("customer self-service: listMyTickets, getMyTicket, replyToTicket", () => {
  test("lists only the customer's own tickets, newest first, hiding staff internals and pausing SLA display when waiting/closed", async () => {
    const t = await make();
    const first = await t.newTicket({ subject: "Pertama" }, { auth: t.customer });
    t.clock.now = new Date(T0.getTime() + HOUR);
    const second = await t.newTicket({ subject: "Kedua" }, { auth: t.customer });
    await t.newTicket({ subject: "Milik orang lain" }, { auth: t.other });

    // Pause the first ticket.
    await t.updateTicket({ actor: AGENT1, ticketNumber: first, status: "IN_PROGRESS" });
    await t.updateTicket({ actor: AGENT1, ticketNumber: first, status: "WAITING_CUSTOMER", message: "Mohon info" });

    const page = await t.listMyTickets({ cif: "CIF-1", page: 1, pageSize: 10 });
    expect(page.total).toBe(2);
    expect(page.items.map((x) => x.ticketNumber)).toEqual([second, first]);
    expect(page.items[0]!.slaDueAt).not.toBeNull();
    expect(page.items[1]!.slaDueAt).toBeNull(); // paused while WAITING_CUSTOMER
    // No staff-only keys leak onto CustomerTicket.
    expect("description" in page.items[0]!).toBe(false);
    expect("assignedTo" in page.items[0]!).toBe(false);
    expect("contactPhone" in page.items[0]!).toBe(false);
  });

  test("getMyTicket shows public events only and returns 404 for someone else's ticket", async () => {
    const t = await make();
    const n = await t.newTicket({}, { auth: t.customer });
    await t.updateTicket({ actor: AGENT1, ticketNumber: n, assignedTo: 1 }); // ASSIGNED (internal) + STATUS_CHANGED (public)
    await t.addTicketNote({ actor: AGENT1, ticketNumber: n, message: "Rahasia bank", isPublic: false });
    await t.addTicketNote({ actor: AGENT1, ticketNumber: n, message: "Sedang dicek", isPublic: true });

    const detail = await t.getMyTicket({ cif: "CIF-1", ticketNumber: n });
    expect(detail.events.map((e) => [e.type, e.message, e.fromBank])).toEqual([
      ["CREATED", null, true],
      ["STATUS_CHANGED", null, true],
      ["PUBLIC_UPDATE", "Sedang dicek", true],
    ]);
    expect(JSON.stringify(detail)).not.toContain("Rahasia bank");
    expect(JSON.stringify(detail)).not.toContain("Agent One");

    // Someone else's ticket is indistinguishable from a missing one (404).
    expect((await reject(t.getMyTicket({ cif: "CIF-2", ticketNumber: n })))?.status).toBe(404);
    expect((await reject(t.getMyTicket({ cif: "CIF-1", ticketNumber: "TKT-20261207-9999" })))?.status).toBe(404);
  });

  test("replyToTicket resumes WAITING_CUSTOMER to IN_PROGRESS, extends SLA by waited time, and refuses other statuses or other customers", async () => {
    const t = await make();
    const n = await t.newTicket({}, { auth: t.customer });
    await t.updateTicket({ actor: AGENT1, ticketNumber: n, status: "IN_PROGRESS" });

    // Refused while IN_PROGRESS (TicketNotWaiting -> 409).
    const notWaiting = await t.replyToTicket({ cif: "CIF-1", ticketNumber: n, message: "Halo" }).then(() => null, (e: unknown) => e);
    expect(notWaiting).toBeInstanceOf(TicketNotWaiting);

    const beforePause = (await t.getTicket({ ticketNumber: n })).slaDueAt;
    await t.updateTicket({ actor: AGENT1, ticketNumber: n, status: "WAITING_CUSTOMER", message: "Mohon kirim bukti" });
    t.published.length = 0;

    // Customer replies 3 hours later.
    t.clock.now = new Date(T0.getTime() + 3 * HOUR);

    // Another customer cannot reply (404).
    expect((await reject(t.replyToTicket({ cif: "CIF-2", ticketNumber: n, message: "Bukan saya" })))?.status).toBe(404);

    const replied = await t.replyToTicket({ cif: "CIF-1", ticketNumber: n, message: "Sudah saya kirim" });
    expect(replied.status).toBe("IN_PROGRESS");
    expect(replied.slaDueAt).toEqual(new Date(beforePause.getTime() + 3 * HOUR));
    expect(replied.events.slice(-2).map((e) => [e.type, e.status, e.message, e.fromBank])).toEqual([
      ["CUSTOMER_REPLY", null, "Sudah saya kirim", false],
      ["STATUS_CHANGED", "IN_PROGRESS", null, false],
    ]);
    expect(t.published.map(isoOf)).toEqual(["TICKET_CHANGED"]);
  });
});

describe("lookupGuestTicket", () => {
  test("matches normalized Indonesian phone formats, omits customer replies and internal notes, and returns identical 404 on unknown ticket or wrong phone", async () => {
    const t = await make();
    const n = await t.newTicket({}, { auth: t.customer }); // phone "+62 812-1111-2222"
    await t.updateTicket({ actor: AGENT1, ticketNumber: n, status: "IN_PROGRESS" });
    await t.addTicketNote({ actor: AGENT1, ticketNumber: n, message: "Catatan internal", isPublic: false });
    await t.updateTicket({ actor: AGENT1, ticketNumber: n, status: "WAITING_CUSTOMER", message: "Butuh konfirmasi" });
    await t.replyToTicket({ cif: "CIF-1", ticketNumber: n, message: "Balasan pribadi nasabah" });

    for (const phone of ["081211112222", "6281211112222", "+62 812-1111-2222", "0812-1111-2222"]) {
      const found = await t.lookupGuestTicket({ ticketNumber: n.toLowerCase(), phone });
      expect(found.ticketNumber).toBe(n);
      // Customer's own reply and internal note are left out for unauthenticated lookup.
      expect(found.events.some((e) => e.type === "CUSTOMER_REPLY")).toBe(false);
      expect(JSON.stringify(found)).not.toContain("Balasan pribadi nasabah");
      expect(JSON.stringify(found)).not.toContain("Catatan internal");
      expect(JSON.stringify(found)).not.toContain("81211112222");
    }

    const unknownErr = await reject(t.lookupGuestTicket({ ticketNumber: "TKT-20261207-9999", phone: "081211112222" }));
    const wrongPhoneErr = await reject(t.lookupGuestTicket({ ticketNumber: n, phone: "081999999999" }));
    expect(unknownErr?.status).toBe(404);
    expect(wrongPhoneErr?.status).toBe(404);
    expect(unknownErr?.message).toBe(wrongPhoneErr?.message);
  });
});

describe("requestCallback", () => {
  test("creates a caller-owned callback ticket for MISSED, FAILED, CANCELLED and QUEUED (cancelling the queued call in one tx)", async () => {
    const t = await make();
    const queued = await t.seedCall("QUEUED", { reason: "BLOCK_CARD", auth: t.customer });
    const res = await t.requestCallback({ caller: queued.authCaller!, uuid: queued.uuid });

    expect(res.subject).toBe("Permintaan dihubungi kembali");
    expect(res.category).toBe("CARD_REPLACEMENT");
    expect(res.status).toBe("CREATED");
    expect(res.events.map((e) => [e.type, e.fromBank])).toEqual([["CREATED", false]]);

    const staffView = await t.getTicket({ ticketNumber: res.ticketNumber });
    expect(staffView.createdBy).toBeNull();
    expect(staffView.customer).toEqual({ cif: "CIF-1", fullName: "Nadia" });
    expect(staffView.contactPhone).toBe("+62 812-1111-2222");

    // The queued call was cancelled and got TICKET_CREATED in the same transaction.
    expect((await t.calls.findSummaryByUuid(queued.uuid))?.status).toBe("CANCELLED");
    expect(t.published.map(isoOf)).toEqual(["CALL_CHANGED:CANCELLED", "CALL_CHANGED:TICKET_CREATED", "TICKET_CREATED"]);

    // Also works for MISSED, FAILED and CANCELLED.
    for (const status of ["MISSED", "FAILED", "CANCELLED"] as const) {
      const c = await t.seedCall(status, { guestPhone: "0812-3333-4444" });
      const cb = await t.requestCallback({ caller: c.guestCaller, uuid: c.uuid });
      expect(cb.subject).toBe("Permintaan dihubungi kembali");
    }
  });

  test("uses body phone when guest has no phone, and refuses with 400 when no valid phone exists", async () => {
    const t = await make();
    const noPhoneGuest = await t.seedCall("MISSED", { guestPhone: null });
    expect((await reject(t.requestCallback({ caller: noPhoneGuest.guestCaller, uuid: noPhoneGuest.uuid })))?.status).toBe(400);
    expect((await reject(t.requestCallback({ caller: noPhoneGuest.guestCaller, uuid: noPhoneGuest.uuid, phone: "abc" })))?.status).toBe(400);

    const created = await t.requestCallback({ caller: noPhoneGuest.guestCaller, uuid: noPhoneGuest.uuid, phone: "0812-5555-6666" });
    expect((await t.getTicket({ ticketNumber: created.ticketNumber })).contactPhone).toBe("0812-5555-6666");

    // Authenticated customer with no stored phone can also provide one.
    const noPhoneAuth = await t.seedCall("MISSED", { auth: t.noPhoneCustomer });
    expect((await reject(t.requestCallback({ caller: noPhoneAuth.authCaller!, uuid: noPhoneAuth.uuid })))?.status).toBe(400);
    const createdAuth = await t.requestCallback({ caller: noPhoneAuth.authCaller!, uuid: noPhoneAuth.uuid, phone: "+6281277778888" });
    expect((await t.getTicket({ ticketNumber: createdAuth.ticketNumber })).contactPhone).toBe("+6281277778888");
  });

  test("enforces ownership (404), allowed call statuses (409), and one callback per call (409)", async () => {
    const t = await make();
    const missed = await t.seedCall("MISSED", { guestPhone: "0812-1234-5678" });

    // Wrong caller -> 404.
    const stranger: CallerIdentity = { type: "GUEST", callUuid: missed.uuid, deviceId: "other-device", guestName: "X", guestPhone: null };
    expect((await reject(t.requestCallback({ caller: stranger, uuid: missed.uuid })))?.status).toBe(404);

    // ONGOING, RINGING and ENDED calls -> 409.
    for (const status of ["ONGOING", "RINGING", "ENDED"] as const) {
      const c = await t.seedCall(status, { agent: status === "RINGING" ? 2 : 1, guestPhone: "0812-1234-5678" });
      expect((await reject(t.requestCallback({ caller: c.guestCaller, uuid: c.uuid })))?.status).toBe(409);
    }

    // First callback succeeds, second for the same call -> 409 without leaving extra events.
    await t.requestCallback({ caller: missed.guestCaller, uuid: missed.uuid });
    const eventsBefore = t.calls.events.length;
    t.published.length = 0;
    expect((await reject(t.requestCallback({ caller: missed.guestCaller, uuid: missed.uuid })))?.status).toBe(409);
    expect(t.calls.events.length).toBe(eventsBefore);
    expect(t.published).toEqual([]);
  });
});

describe("expireWaitingTickets", () => {
  test("cancels tickets waiting longer than the limit by SYSTEM with a public message, leaving fresher and non-waiting tickets alone", async () => {
    const t = await make();
    const oldWaiting = await t.newTicket();
    const freshWaiting = await t.newTicket();
    const openTicket = await t.newTicket();

    await t.updateTicket({ actor: AGENT1, ticketNumber: oldWaiting, status: "IN_PROGRESS" });
    await t.updateTicket({ actor: AGENT1, ticketNumber: oldWaiting, status: "WAITING_CUSTOMER", message: "Info 1" });

    t.clock.now = new Date(T0.getTime() + 2 * 24 * HOUR);
    await t.updateTicket({ actor: AGENT1, ticketNumber: freshWaiting, status: "IN_PROGRESS" });
    await t.updateTicket({ actor: AGENT1, ticketNumber: freshWaiting, status: "WAITING_CUSTOMER", message: "Info 2" });
    t.published.length = 0;

    // 7 days + 1 hour after T0: oldWaiting expired, freshWaiting only waited 5 days + 1 hour.
    t.clock.now = new Date(T0.getTime() + EXPIRY + HOUR);
    const expired = await t.expireWaitingTickets();

    expect(expired).toBe(1);
    const detail = await t.getTicket({ ticketNumber: oldWaiting });
    expect(detail.status).toBe("CANCELLED");
    expect(detail.resolvedAt).toEqual(t.clock.now);
    expect(detail.events.at(-1)).toMatchObject({ type: "STATUS_CHANGED", actorType: "SYSTEM", actorId: null, isPublic: true, message: EXPIRY_MESSAGE });
    expect((await t.getTicket({ ticketNumber: freshWaiting })).status).toBe("WAITING_CUSTOMER");
    expect((await t.getTicket({ ticketNumber: openTicket })).status).toBe("CREATED");
    expect(t.published.map(isoOf)).toEqual(["TICKET_CHANGED"]);
    // Closed ticket refuses further changes.
    expect(await t.addTicketNote({ actor: SUP, ticketNumber: oldWaiting, message: "late", isPublic: false }).then(() => null, (e: unknown) => e)).toBeInstanceOf(TicketClosed);
  });

  test("skips a ticket that raced with a reply or threw an error, and still expires the remaining ones", async () => {
    const t = await make();
    const first = await t.newTicket({}, { auth: t.customer });
    const second = await t.newTicket();
    for (const n of [first, second]) {
      await t.updateTicket({ actor: AGENT1, ticketNumber: n, status: "IN_PROGRESS" });
      await t.updateTicket({ actor: AGENT1, ticketNumber: n, status: "WAITING_CUSTOMER", message: "Mohon balas" });
    }
    t.published.length = 0;

    t.clock.now = new Date(T0.getTime() + EXPIRY + HOUR);
    t.tickets.beforeUpdate = (ticket) => {
      if (ticket.number === first) throw new AppError("CONFLICT", "customer just replied");
    };

    expect(await t.expireWaitingTickets()).toBe(1);
    expect((await t.getTicket({ ticketNumber: first })).status).toBe("WAITING_CUSTOMER");
    expect((await t.getTicket({ ticketNumber: second })).status).toBe("CANCELLED");
  });
});
