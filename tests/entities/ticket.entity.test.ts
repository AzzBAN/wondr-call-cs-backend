import { describe, expect, test } from "bun:test";
import { admin, agent, CALLER, SYSTEM, supervisor, type Actor } from "../../src/entities/call/call-session.events";
import {
  canAssignTo,
  categoryForCallReason,
  defaultPriority,
  isOverdue,
  sequenceOf,
  slaHours,
  Ticket,
  ticketNumberFor,
  ticketNumberPrefix,
  TICKET_STATUSES,
  type StatusChange,
  type TicketCategory,
  type TicketPriority,
  type TicketState,
  type TicketStatus,
} from "../../src/entities/ticket/ticket.entity";
import { InvalidTicketInput, InvalidTicketTransition, TicketClosed, TicketNotWaiting } from "../../src/entities/ticket/ticket.errors";

const T0 = new Date("2026-12-07T08:00:00Z");
const HOUR = 3_600_000;
const at = (hours: number) => new Date(T0.getTime() + hours * HOUR);
const AGENT = agent(7);
const SUP = supervisor(9);

function open(over: Partial<Parameters<typeof Ticket.open>[0]> = {}): Ticket {
  return Ticket.open({
    number: "TKT-20261207-0001",
    callId: 11,
    customerId: 5,
    contactPhone: "081234567890",
    category: "GENERAL",
    subject: "Transfer gagal",
    description: "Dana belum kembali",
    createdBy: AGENT,
    now: T0,
    ...over,
  });
}

/** A ticket that was saved and has `status`, reached through legal moves. */
function inStatus(status: TicketStatus, priority: TicketPriority = "MEDIUM"): Ticket {
  const t = open({ priority });
  t.pullEvents();
  if (status === "CREATED") return t;
  if (status === "CANCELLED") return t.update(AGENT, { status: "CANCELLED", message: "Duplikat" }, at(1)), t.pullEvents(), t;
  t.update(AGENT, { status: "IN_PROGRESS" }, at(1));
  if (status === "WAITING_CUSTOMER") t.update(AGENT, { status: "WAITING_CUSTOMER", message: "Mohon kirim bukti" }, at(2));
  if (status === "COMPLETED") t.update(AGENT, { status: "COMPLETED", resolutionNotes: "Dana dikembalikan" }, at(2));
  t.pullEvents();
  return t;
}

const types = (t: Ticket) => t.pendingEvents().map((e) => e.type);

describe("number", () => {
  test("TKT-YYYYMMDD-NNNN by UTC day, padded to 4 digits, growing past 9999", () => {
    expect(ticketNumberFor(T0, 1)).toBe("TKT-20261207-0001");
    expect(ticketNumberFor(T0, 9999)).toBe("TKT-20261207-9999");
    expect(ticketNumberFor(T0, 10000)).toBe("TKT-20261207-10000");
    expect(ticketNumberPrefix(T0)).toBe("TKT-20261207-");
    // 23:30 UTC on the 7th is the 7th, even though it is already the 8th in Jakarta.
    expect(ticketNumberFor(new Date("2026-12-07T23:30:00Z"), 3)).toBe("TKT-20261207-0003");
    expect(ticketNumberFor(new Date("2026-12-08T00:00:00Z"), 1)).toBe("TKT-20261208-0001");
  });
  test("sequenceOf reads it back, and refuses anything else", () => {
    expect(sequenceOf("TKT-20261207-0042")).toBe(42);
    expect(sequenceOf("TKT-20261207-12345")).toBe(12345);
    expect(sequenceOf("TKT-2026120-0042")).toBeNull();
    expect(sequenceOf("XYZ-20261207-0042")).toBeNull();
  });
  test("a ticket refuses a malformed number or a sequence of 0", () => {
    expect(() => open({ number: "TICKET-1" })).toThrow(InvalidTicketInput);
    expect(() => ticketNumberFor(T0, 0)).toThrow(InvalidTicketInput);
  });
});

describe("creation, priority and SLA", () => {
  test("SLA hours: URGENT 4, HIGH 24, MEDIUM 72, LOW 120", () => {
    expect(["URGENT", "HIGH", "MEDIUM", "LOW"].map((p) => slaHours(p as TicketPriority))).toEqual([4, 24, 72, 120]);
    for (const [p, h] of [["URGENT", 4], ["HIGH", 24], ["MEDIUM", 72], ["LOW", 120]] as const) {
      expect(open({ priority: p }).snapshot().slaDueAt).toEqual(at(h));
    }
  });
  test("default priority: HIGH for FRAUD_INVESTIGATION and CARD_REPLACEMENT, MEDIUM otherwise", () => {
    const cases: [TicketCategory, TicketPriority][] = [["FRAUD_INVESTIGATION", "HIGH"], ["CARD_REPLACEMENT", "HIGH"], ["LOGIN_ISSUE", "MEDIUM"], ["TRANSACTION_DISPUTE", "MEDIUM"], ["GENERAL", "MEDIUM"]];
    for (const [category, priority] of cases) {
      expect(defaultPriority(category)).toBe(priority);
      expect(open({ category }).snapshot().priority).toBe(priority);
    }
    expect(open({ category: "FRAUD_INVESTIGATION", priority: "LOW" }).snapshot().priority).toBe("LOW"); // an explicit choice wins
  });
  test("the category follows the call reason", () => {
    expect(categoryForCallReason("LOGIN_ISSUE")).toBe("LOGIN_ISSUE");
    expect(categoryForCallReason("BLOCK_CARD")).toBe("CARD_REPLACEMENT");
    expect(categoryForCallReason("FRAUD_REPORT")).toBe("FRAUD_INVESTIGATION");
    expect(categoryForCallReason("GENERAL")).toBe("GENERAL");
    expect(categoryForCallReason("FAILED_TRANSACTION")).toBe("TRANSACTION_DISPUTE");
  });
  test("starts CREATED, unassigned, with a CREATED event by the creator", () => {
    const t = open();
    expect(t.status).toBe("CREATED");
    expect(t.snapshot()).toMatchObject({ id: null, assignedTo: null, resolutionNotes: null, resolvedAt: null, createdBy: 7, createdAt: T0, updatedAt: T0 });
    expect(t.pendingEvents()).toEqual([{ type: "CREATED", actor: AGENT, fromStatus: null, toStatus: "CREATED", isPublic: true, message: null, occurredAt: T0 }]);
  });
  test("a caller's request has no staff creator (created_by NULL) and actor CALLER", () => {
    const t = open({ createdBy: CALLER });
    expect(t.snapshot().createdBy).toBeNull();
    expect(t.pendingEvents()[0]!.actor).toEqual(CALLER);
  });
  test("only staff or the caller create tickets", () => {
    expect(() => open({ createdBy: SYSTEM })).toThrow(InvalidTicketInput);
  });
  test("needs a call or a customer (ck_ticket_origin)", () => {
    expect(() => open({ callId: null, customerId: null })).toThrow(InvalidTicketInput);
    expect(open({ callId: null, customerId: 5 }).snapshot().callId).toBeNull();
  });
  test("text is trimmed and bounded like its columns: subject 150, description 1000, phone 20", () => {
    expect(open({ subject: "  Halo  " }).snapshot().subject).toBe("Halo");
    expect(() => open({ subject: "" })).toThrow(InvalidTicketInput);
    expect(() => open({ subject: "x".repeat(151) })).toThrow(InvalidTicketInput);
    expect(() => open({ description: " " })).toThrow(InvalidTicketInput);
    expect(() => open({ description: "x".repeat(1001) })).toThrow(InvalidTicketInput);
    expect(open({ description: "x".repeat(1000) }).snapshot().description).toHaveLength(1000);
    expect(() => open({ contactPhone: "1".repeat(21) })).toThrow(InvalidTicketInput);
    expect(open({ contactPhone: "  " }).snapshot().contactPhone).toBeNull();
  });
});

describe("state machine (PRD 6.2)", () => {
  const ALLOWED: Record<TicketStatus, TicketStatus[]> = {
    CREATED: ["IN_PROGRESS", "CANCELLED"],
    IN_PROGRESS: ["WAITING_CUSTOMER", "COMPLETED"],
    WAITING_CUSTOMER: ["IN_PROGRESS", "CANCELLED"],
    COMPLETED: [],
    CANCELLED: [],
  };
  // What each target needs on top of the move itself.
  const NEEDS = { message: "Mohon kirim bukti", resolutionNotes: "Dana dikembalikan" };

  for (const from of TICKET_STATUSES) {
    for (const to of TICKET_STATUSES) {
      if (from === to) continue;
      const legal = ALLOWED[from].includes(to);
      test(`${from} -> ${to}: ${legal ? "allowed" : "refused"}`, () => {
        const t = inStatus(from);
        const change = { status: to, message: NEEDS.message, resolutionNotes: to === "COMPLETED" ? NEEDS.resolutionNotes : undefined };
        if (legal) {
          t.update(SUP, change, at(5));
          expect(t.status).toBe(to);
        } else if (from === "COMPLETED" || from === "CANCELLED") {
          expect(() => t.update(SUP, change, at(5))).toThrow(TicketClosed);
        } else {
          expect(() => t.update(SUP, change, at(5))).toThrow(InvalidTicketTransition);
        }
        if (!legal) expect(t.status).toBe(from);
      });
    }
  }

  test("WAITING_CUSTOMER needs a public message", () => {
    for (const message of [undefined, "", "   "]) {
      const t = inStatus("IN_PROGRESS");
      expect(() => t.update(AGENT, { status: "WAITING_CUSTOMER", message }, at(3))).toThrow(InvalidTicketInput);
      expect(t.status).toBe("IN_PROGRESS");
      expect(t.pendingEvents()).toEqual([]);
    }
  });
  test("CANCELLED needs a public reason, and so does the cancel of a waiting ticket", () => {
    expect(() => inStatus("CREATED").update(AGENT, { status: "CANCELLED" }, at(3))).toThrow(InvalidTicketInput);
    expect(() => inStatus("WAITING_CUSTOMER").update(AGENT, { status: "CANCELLED" }, at(3))).toThrow(InvalidTicketInput);
    const t = inStatus("CREATED");
    t.update(AGENT, { status: "CANCELLED", message: "Duplikat dari TKT-20261207-0001" }, at(3));
    expect(t.pendingEvents().at(-1)).toMatchObject({ type: "STATUS_CHANGED", fromStatus: "CREATED", toStatus: "CANCELLED", isPublic: true, message: "Duplikat dari TKT-20261207-0001" });
  });
  test("COMPLETED needs resolutionNotes, which are stored and stamp resolved_at", () => {
    for (const resolutionNotes of [undefined, "", "  "]) {
      expect(() => inStatus("IN_PROGRESS").update(AGENT, { status: "COMPLETED", resolutionNotes }, at(3))).toThrow(InvalidTicketInput);
    }
    expect(() => inStatus("IN_PROGRESS").update(AGENT, { status: "COMPLETED", resolutionNotes: "x".repeat(1001) }, at(3))).toThrow(InvalidTicketInput);
    const t = inStatus("IN_PROGRESS");
    t.update(AGENT, { status: "COMPLETED", resolutionNotes: " Dana dikembalikan " }, at(3));
    expect(t.snapshot()).toMatchObject({ status: "COMPLETED", resolutionNotes: "Dana dikembalikan", resolvedAt: at(3) });
  });
  test("resolutionNotes only go with COMPLETED", () => {
    expect(() => inStatus("IN_PROGRESS").update(AGENT, { resolutionNotes: "x" }, at(3))).toThrow(InvalidTicketInput);
    expect(() => inStatus("IN_PROGRESS").update(AGENT, { status: "WAITING_CUSTOMER", message: "m", resolutionNotes: "x" }, at(3))).toThrow(InvalidTicketInput);
  });
  test("CANCELLED stamps resolved_at too (ck_ticket_closed_time) and keeps resolution_notes empty", () => {
    const t = inStatus("CREATED");
    t.update(AGENT, { status: "CANCELLED", message: "Dibuat keliru" }, at(4));
    expect(t.snapshot()).toMatchObject({ resolvedAt: at(4), resolutionNotes: null });
  });
  test("a refused change leaves state and events untouched (nothing half-applied)", () => {
    const before = inStatus("CREATED").snapshot();
    const t2 = inStatus("CREATED");
    expect(() => t2.update(AGENT, { assignedTo: 7, status: "WAITING_CUSTOMER" }, at(3))).toThrow(InvalidTicketInput); // message missing
    expect(t2.snapshot()).toEqual(before);
    expect(t2.pendingEvents()).toEqual([]);
  });
});

describe("picking up", () => {
  test("IN_PROGRESS without an assignee assigns the actor, in one ASSIGNED + one STATUS_CHANGED event", () => {
    const t = open();
    t.pullEvents();
    t.update(AGENT, { status: "IN_PROGRESS" }, at(1));
    expect(t.snapshot()).toMatchObject({ status: "IN_PROGRESS", assignedTo: 7 });
    expect(t.pendingEvents().map((e) => [e.type, e.isPublic, e.actor])).toEqual([
      ["ASSIGNED", false, AGENT],
      ["STATUS_CHANGED", true, AGENT],
    ]);
    expect(t.pendingEvents()[0]!.message).toBe("assignedTo=7");
  });
  test("IN_PROGRESS keeps an existing assignee", () => {
    const t = open();
    t.update(SUP, { assignedTo: 8 }, at(1));
    t.update(SUP, { status: "IN_PROGRESS" }, at(2));
    expect(t.snapshot().assignedTo).toBe(8);
  });
  test("assigning a CREATED ticket moves it to IN_PROGRESS", () => {
    const t = open();
    t.pullEvents();
    t.update(SUP, { assignedTo: 8 }, at(1));
    expect(t.snapshot()).toMatchObject({ status: "IN_PROGRESS", assignedTo: 8 });
    expect(types(t)).toEqual(["ASSIGNED", "STATUS_CHANGED"]);
    expect(t.pendingEvents()[1]).toMatchObject({ fromStatus: "CREATED", toStatus: "IN_PROGRESS", actor: SUP });
  });
  test("assign and IN_PROGRESS in one request do not duplicate the move", () => {
    const t = open();
    t.pullEvents();
    t.update(SUP, { assignedTo: 8, status: "IN_PROGRESS" }, at(1));
    expect(types(t)).toEqual(["ASSIGNED", "STATUS_CHANGED"]);
  });
  test("reassigning an IN_PROGRESS ticket only records the assignment; the same assignee is a no-op", () => {
    const t = inStatus("IN_PROGRESS");
    t.update(SUP, { assignedTo: 8 }, at(3));
    expect(types(t)).toEqual(["ASSIGNED"]);
    t.pullEvents();
    t.update(SUP, { assignedTo: 8 }, at(4));
    expect(t.pendingEvents()).toEqual([]);
    expect(t.snapshot().updatedAt).toEqual(at(3)); // nothing changed, nothing touched
  });
  test("assigning a WAITING_CUSTOMER ticket keeps it waiting", () => {
    const t = inStatus("WAITING_CUSTOMER");
    t.update(SUP, { assignedTo: 8 }, at(3));
    expect(t.status).toBe("WAITING_CUSTOMER");
  });
  test("who may assign whom: supervisors anyone, agents only themselves, nobody else", () => {
    expect(canAssignTo("SUPERVISOR", 9, 3)).toBe(true);
    expect(canAssignTo("AGENT", 7, 7)).toBe(true);
    expect(canAssignTo("AGENT", 7, 8)).toBe(false);
    expect(canAssignTo("ADMIN", 1, 1)).toBe(false);
  });
  test("who may change a ticket: supervisors all, agents their own, assigned to them or unassigned, admins none", () => {
    const mine = open(); // created by agent 7, unassigned
    expect(mine.canBeChangedBy("AGENT", 7)).toBe(true);
    expect(mine.canBeChangedBy("AGENT", 8)).toBe(true); // unassigned: anyone may pick it up
    mine.update(SUP, { assignedTo: 9 }, at(1));
    expect(mine.canBeChangedBy("AGENT", 7)).toBe(true); // created it
    expect(mine.canBeChangedBy("AGENT", 8)).toBe(false); // someone else's
    expect(mine.canBeChangedBy("AGENT", 9)).toBe(true); // assigned (even as a supervisor id, the check is by id)
    expect(mine.canBeChangedBy("SUPERVISOR", 99)).toBe(true);
    expect(mine.canBeChangedBy("ADMIN", 1)).toBe(false);
    const callbackTicket = open({ createdBy: CALLER });
    expect(callbackTicket.canBeChangedBy("AGENT", 7)).toBe(true); // unassigned
  });
});

describe("closed tickets", () => {
  for (const closed of ["COMPLETED", "CANCELLED"] as const) {
    test(`${closed}: no update, note, reassignment, priority change or reply`, () => {
      const t = inStatus(closed);
      expect(() => t.update(SUP, { assignedTo: 3 }, at(9))).toThrow(TicketClosed);
      expect(() => t.update(SUP, { priority: "URGENT" }, at(9))).toThrow(TicketClosed);
      expect(() => t.update(SUP, { message: "hi" }, at(9))).toThrow(TicketClosed);
      expect(() => t.update(SUP, {}, at(9))).toThrow(TicketClosed);
      expect(() => t.addNote(SUP, "catatan", false, at(9))).toThrow(TicketClosed);
      expect(() => t.addNote(SUP, "pesan", true, at(9))).toThrow(TicketClosed);
      expect(() => t.customerReply("halo", at(9))).toThrow(TicketNotWaiting);
      expect(() => t.expire(at(999))).toThrow(TicketClosed);
      expect(t.pendingEvents()).toEqual([]);
    });
  }
});

describe("notes", () => {
  test("an internal note is never public; a public update is", () => {
    const t = open();
    t.pullEvents();
    t.addNote(AGENT, "  cek log  ", false, at(1));
    t.addNote(AGENT, "Sedang kami periksa", true, at(2));
    expect(t.pendingEvents().map((e) => [e.type, e.isPublic, e.message, e.fromStatus, e.toStatus])).toEqual([
      ["INTERNAL_NOTE", false, "cek log", null, null],
      ["PUBLIC_UPDATE", true, "Sedang kami periksa", null, null],
    ]);
    expect(t.status).toBe("CREATED"); // notes never move the ticket
    expect(t.snapshot().updatedAt).toEqual(at(2));
  });
  test("a note needs text up to 1000 characters and a staff author", () => {
    const t = open();
    expect(() => t.addNote(AGENT, " ", false, at(1))).toThrow(InvalidTicketInput);
    expect(() => t.addNote(AGENT, "x".repeat(1001), true, at(1))).toThrow(InvalidTicketInput);
    expect(() => t.addNote(CALLER, "hi", true, at(1))).toThrow(InvalidTicketInput);
    expect(() => t.addNote(SYSTEM, "hi", false, at(1))).toThrow(InvalidTicketInput);
  });
  test("a message in a PATCH without a status change is a public update; with one it rides on the status event", () => {
    const a = inStatus("IN_PROGRESS");
    a.update(AGENT, { message: "Masih diproses" }, at(3));
    expect(a.pendingEvents().map((e) => [e.type, e.isPublic, e.message])).toEqual([["PUBLIC_UPDATE", true, "Masih diproses"]]);
    const b = inStatus("IN_PROGRESS");
    b.update(AGENT, { status: "WAITING_CUSTOMER", message: "Kirim bukti" }, at(3));
    expect(b.pendingEvents().map((e) => [e.type, e.message])).toEqual([["STATUS_CHANGED", "Kirim bukti"]]);
  });
  test("every event satisfies the DB constraints: staff actors carry ids, SYSTEM/CALLER do not, internal notes are not public", () => {
    const t = open({ createdBy: CALLER });
    t.update(SUP, { assignedTo: 8, priority: "URGENT", message: "Diprioritaskan" }, at(1));
    t.addNote(SUP, "n", false, at(2));
    t.update(SUP, { status: "WAITING_CUSTOMER", message: "Mohon konfirmasi" }, at(3));
    t.customerReply("ini bukti", at(4));
    t.update(SUP, { status: "COMPLETED", resolutionNotes: "Selesai" }, at(5));
    for (const e of t.pendingEvents()) {
      const staff = e.actor.type === "AGENT" || e.actor.type === "SUPERVISOR" || e.actor.type === "ADMIN";
      expect("id" in e.actor).toBe(staff);
      if (e.type === "INTERNAL_NOTE" || e.type === "ASSIGNED") expect(e.isPublic).toBe(false);
      if (e.type === "CUSTOMER_REPLY") expect(e.actor).toEqual(CALLER);
    }
  });
});

describe("SLA pause (WAITING_CUSTOMER)", () => {
  test("resume moves sla_due_at by the time waited", () => {
    const t = inStatus("CREATED", "MEDIUM"); // created at 0, due 72h
    t.update(AGENT, { status: "IN_PROGRESS" }, at(1));
    t.update(AGENT, { status: "WAITING_CUSTOMER", message: "Kirim bukti" }, at(10));
    expect(t.snapshot().slaDueAt).toEqual(at(72)); // paused: the date waits
    expect(t.waitingSince()).toEqual(at(10));
    t.customerReply("ini", at(34)); // waited 24h
    expect(t.snapshot().slaDueAt).toEqual(at(96));
    expect(t.waitingSince()).toBeNull();
    expect(t.status).toBe("IN_PROGRESS");
  });
  test("several pauses add up", () => {
    const t = inStatus("CREATED", "MEDIUM");
    t.update(AGENT, { status: "IN_PROGRESS" }, at(1));
    t.update(AGENT, { status: "WAITING_CUSTOMER", message: "m" }, at(10));
    t.update(AGENT, { status: "IN_PROGRESS" }, at(20)); // staff resumes by hand after 10h
    expect(t.snapshot().slaDueAt).toEqual(at(82));
    t.update(AGENT, { status: "WAITING_CUSTOMER", message: "m" }, at(30));
    t.customerReply("ok", at(35)); // 5h
    expect(t.snapshot().slaDueAt).toEqual(at(87));
    t.update(AGENT, { status: "WAITING_CUSTOMER", message: "m" }, at(40));
    t.customerReply("ok", at(41)); // 1h
    expect(t.snapshot().slaDueAt).toEqual(at(88));
  });
  test("a priority change recomputes from created_at plus the pauses so far", () => {
    const t = inStatus("CREATED", "MEDIUM");
    t.update(AGENT, { status: "IN_PROGRESS" }, at(1));
    t.update(AGENT, { status: "WAITING_CUSTOMER", message: "m" }, at(10));
    t.customerReply("ok", at(20)); // 10h
    t.update(AGENT, { status: "WAITING_CUSTOMER", message: "m" }, at(30));
    t.customerReply("ok", at(35)); // 5h  -> 72 + 15
    expect(t.snapshot().slaDueAt).toEqual(at(87));
    t.update(SUP, { priority: "URGENT" }, at(36));
    expect(t.snapshot().slaDueAt).toEqual(at(4 + 15));
    t.update(SUP, { priority: "LOW" }, at(37));
    expect(t.snapshot().slaDueAt).toEqual(at(120 + 15));
    t.update(SUP, { priority: "LOW" }, at(38)); // same priority: nothing
    expect(t.snapshot().slaDueAt).toEqual(at(135));
  });
  test("a priority change while waiting leaves the running pause out until it ends", () => {
    const t = inStatus("CREATED", "MEDIUM");
    t.update(AGENT, { status: "IN_PROGRESS" }, at(1));
    t.update(AGENT, { status: "WAITING_CUSTOMER", message: "m" }, at(10));
    t.update(SUP, { priority: "HIGH" }, at(14));
    expect(t.snapshot().slaDueAt).toEqual(at(24)); // no completed pause yet
    t.customerReply("ok", at(16)); // waited 6h in total
    expect(t.snapshot().slaDueAt).toEqual(at(30));
    t.update(SUP, { priority: "URGENT" }, at(17));
    expect(t.snapshot().slaDueAt).toEqual(at(4 + 6));
  });
  test("restored from stored history, the pauses are the same", () => {
    const state: TicketState = { ...open().snapshot(), id: 1, status: "IN_PROGRESS", assignedTo: 7, slaDueAt: at(87), updatedAt: at(35) };
    const history: StatusChange[] = [
      { from: "CREATED", to: "IN_PROGRESS", at: at(1) },
      { from: "IN_PROGRESS", to: "WAITING_CUSTOMER", at: at(10) },
      { from: "WAITING_CUSTOMER", to: "IN_PROGRESS", at: at(20) },
      { from: "IN_PROGRESS", to: "WAITING_CUSTOMER", at: at(30) },
      { from: "WAITING_CUSTOMER", to: "IN_PROGRESS", at: at(35) },
    ];
    const t = Ticket.restore({ ...state, priority: "MEDIUM" }, history);
    t.update(SUP, { priority: "URGENT" }, at(36));
    expect(t.snapshot().slaDueAt).toEqual(at(19));
    // 72h + the one pause that ended (10h) is the stored date while the second pause runs.
    const waiting = Ticket.restore({ ...state, status: "WAITING_CUSTOMER", slaDueAt: at(82) }, [...history.slice(0, 3), { from: "IN_PROGRESS", to: "WAITING_CUSTOMER", at: at(30) }]);
    expect(waiting.waitingSince()).toEqual(at(30));
    waiting.customerReply("ok", at(33));
    expect(waiting.snapshot().slaDueAt).toEqual(at(72 + 10 + 3));
  });
  test("a clock that went backwards never moves the date back", () => {
    const t = inStatus("CREATED", "MEDIUM");
    t.update(AGENT, { status: "IN_PROGRESS" }, at(1));
    t.update(AGENT, { status: "WAITING_CUSTOMER", message: "m" }, at(10));
    t.customerReply("ok", at(5));
    expect(t.snapshot().slaDueAt).toEqual(at(72));
  });
  test("isOverdue: open tickets past due that are not paused", () => {
    const due = at(72);
    expect(isOverdue("CREATED", due, at(73))).toBe(true);
    expect(isOverdue("IN_PROGRESS", due, at(73))).toBe(true);
    expect(isOverdue("IN_PROGRESS", due, at(72))).toBe(false);
    expect(isOverdue("IN_PROGRESS", due, at(71))).toBe(false);
    expect(isOverdue("WAITING_CUSTOMER", due, at(500))).toBe(false); // paused
    expect(isOverdue("COMPLETED", due, at(500))).toBe(false);
    expect(isOverdue("CANCELLED", due, at(500))).toBe(false);
  });
});

describe("priority changes", () => {
  test("recorded as an internal note with both priorities", () => {
    const t = inStatus("IN_PROGRESS", "MEDIUM");
    t.update(SUP, { priority: "URGENT" }, at(3));
    expect(t.snapshot().priority).toBe("URGENT");
    expect(t.pendingEvents().map((e) => [e.type, e.isPublic, e.message])).toEqual([["INTERNAL_NOTE", false, "priority MEDIUM -> URGENT"]]);
  });
  test("the same priority is a no-op", () => {
    const t = inStatus("IN_PROGRESS", "MEDIUM");
    t.update(SUP, { priority: "MEDIUM" }, at(3));
    expect(t.pendingEvents()).toEqual([]);
  });
});

describe("customer reply", () => {
  test("only while WAITING_CUSTOMER: reply event, then back to IN_PROGRESS, both by the caller and public", () => {
    const t = inStatus("WAITING_CUSTOMER");
    t.customerReply(" Ini buktinya ", at(5));
    expect(t.status).toBe("IN_PROGRESS");
    expect(t.pendingEvents().map((e) => [e.type, e.actor, e.isPublic, e.message, e.fromStatus, e.toStatus])).toEqual([
      ["CUSTOMER_REPLY", CALLER, true, "Ini buktinya", null, null],
      ["STATUS_CHANGED", CALLER, true, null, "WAITING_CUSTOMER", "IN_PROGRESS"],
    ]);
    expect(t.snapshot().assignedTo).toBe(7); // the assignee stays
  });
  test("any other status is refused", () => {
    for (const s of ["CREATED", "IN_PROGRESS"] as const) expect(() => inStatus(s).customerReply("hi", at(5))).toThrow(TicketNotWaiting);
  });
  test("needs text up to 1000 characters", () => {
    expect(() => inStatus("WAITING_CUSTOMER").customerReply("  ", at(5))).toThrow(InvalidTicketInput);
    expect(() => inStatus("WAITING_CUSTOMER").customerReply("x".repeat(1001), at(5))).toThrow(InvalidTicketInput);
    expect(inStatus("WAITING_CUSTOMER").customerReply("x".repeat(1000), at(5))).toBeUndefined();
  });
});

describe("expiry", () => {
  test("a ticket waiting longer than the limit is cancelled by the system with a public message", () => {
    const t = inStatus("WAITING_CUSTOMER"); // waiting since 2h
    expect(t.isWaitingLongerThan(7 * 24 * HOUR, at(2 + 7 * 24 - 1))).toBe(false);
    expect(t.isWaitingLongerThan(7 * 24 * HOUR, at(2 + 7 * 24))).toBe(true);
    t.expire(at(2 + 7 * 24 + 1));
    expect(t.snapshot()).toMatchObject({ status: "CANCELLED", resolvedAt: at(2 + 7 * 24 + 1) });
    const [event] = t.pendingEvents();
    expect(event).toMatchObject({ type: "STATUS_CHANGED", actor: SYSTEM, fromStatus: "WAITING_CUSTOMER", toStatus: "CANCELLED", isPublic: true });
    expect(event!.message).toContain("dibatalkan");
  });
  test("only a waiting ticket expires", () => {
    for (const s of ["CREATED", "IN_PROGRESS"] as const) expect(() => inStatus(s).expire(at(9999))).toThrow(InvalidTicketTransition);
    for (const s of ["COMPLETED", "CANCELLED"] as const) expect(() => inStatus(s).expire(at(9999))).toThrow(TicketClosed);
    expect(inStatus("IN_PROGRESS").isWaitingLongerThan(1, at(9999))).toBe(false);
  });
});

describe("version and touch", () => {
  test("a stored ticket never gets back the updated_at it was loaded with, even when the clock did not move or went back", () => {
    const stored = inStatus("IN_PROGRESS").snapshot();
    const t = Ticket.restore({ ...stored, id: 1 }, []);
    t.addNote(AGENT, "a", false, stored.updatedAt); // the clock did not move
    expect(t.snapshot().updatedAt.getTime()).toBe(stored.updatedAt.getTime() + 1);
    t.addNote(AGENT, "b", false, new Date(stored.updatedAt.getTime() - 5_000)); // went back
    expect(t.snapshot().updatedAt.getTime()).toBe(stored.updatedAt.getTime() + 1);
    t.markSaved(1);
    t.addNote(AGENT, "c", false, at(50));
    expect(t.snapshot().updatedAt).toEqual(at(50));
  });
  test("loadedVersion is null for a new ticket and the stored status and updated_at after markSaved", () => {
    const t = open();
    expect(t.loadedVersion).toBeNull();
    t.markSaved(3);
    expect(t.loadedVersion).toEqual({ status: "CREATED", updatedAt: T0 });
    t.update(AGENT, { status: "IN_PROGRESS" }, at(1));
    expect(t.loadedVersion).toEqual({ status: "CREATED", updatedAt: T0 });
    t.markSaved(3);
    expect(t.loadedVersion).toEqual({ status: "IN_PROGRESS", updatedAt: at(1) });
  });
});

describe("staff actors", () => {
  test("only staff change a ticket through update", () => {
    const t = inStatus("IN_PROGRESS");
    expect(() => t.update(CALLER, { message: "x" }, at(3))).toThrow(InvalidTicketInput);
    expect(() => t.update(SYSTEM, { message: "x" }, at(3))).toThrow(InvalidTicketInput);
    t.update(admin(1), { message: "x" }, at(3)); // the entity does not know who may; the use case decides
    expect(t.pendingEvents()).toHaveLength(1);
  });
  test("an unknown priority or status is refused", () => {
    const t = inStatus("IN_PROGRESS");
    expect(() => t.update(SUP, { priority: "CRITICAL" as TicketPriority }, at(3))).toThrow(InvalidTicketInput);
    expect(() => t.update(SUP, { status: "DONE" as TicketStatus }, at(3))).toThrow(InvalidTicketInput);
    const _unused: Actor = SUP;
    void _unused;
  });
});
