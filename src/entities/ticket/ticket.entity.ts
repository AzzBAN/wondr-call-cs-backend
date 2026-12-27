import { AggregateRoot } from "../aggregate-root";
import type { CallReason } from "../call/call-session.entity";
import type { Actor } from "../call/call-session.events";
import { InvalidTicketInput, InvalidTicketTransition, TicketClosed, TicketNotWaiting } from "./ticket.errors";
import type { TicketEvent } from "./ticket.events";

// =============================================================================
// Value lists. Every list must match the CHECK constraints of TICKET (db/migrations/V3__voip_consent_and_mini_ticket.sql).
// =============================================================================

export const TICKET_STATUSES = ["CREATED", "IN_PROGRESS", "WAITING_CUSTOMER", "COMPLETED", "CANCELLED"] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const TICKET_CATEGORIES = ["LOGIN_ISSUE", "CARD_REPLACEMENT", "FRAUD_INVESTIGATION", "TRANSACTION_DISPUTE", "GENERAL"] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];

export const TICKET_PRIORITIES = ["LOW", "MEDIUM", "HIGH", "URGENT"] as const;
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];

const MAX_SUBJECT = 150;
const MAX_TEXT = 1000; // description, resolution notes and every message
const MAX_PHONE = 20;

/** Hours from creation to the SLA due date (PRD 6.2), not counting the time spent waiting for the customer. */
const SLA_HOURS: Record<TicketPriority, number> = { URGENT: 4, HIGH: 24, MEDIUM: 72, LOW: 120 };
const HOUR_MS = 3_600_000;

export function slaHours(priority: TicketPriority): number {
  return SLA_HOURS[priority];
}

/** HIGH for fraud and card replacement (PRD 6.3), MEDIUM for the rest. */
export function defaultPriority(category: TicketCategory): TicketPriority {
  return category === "FRAUD_INVESTIGATION" || category === "CARD_REPLACEMENT" ? "HIGH" : "MEDIUM";
}

/** The ticket category a call's reason points to (PRD 5.2.E): the agent's drawer is pre-filled with it. */
export function categoryForCallReason(reason: CallReason): TicketCategory {
  switch (reason) {
    case "LOGIN_ISSUE":
      return "LOGIN_ISSUE";
    case "BLOCK_CARD":
      return "CARD_REPLACEMENT";
    case "FRAUD_REPORT":
      return "FRAUD_INVESTIGATION";
    case "FAILED_TRANSACTION":
      return "TRANSACTION_DISPUTE";
    case "GENERAL":
      return "GENERAL";
  }
}

// =============================================================================
// Status machine (PRD 6.2). COMPLETED and CANCELLED are final.
// =============================================================================

const TRANSITIONS: Record<TicketStatus, readonly TicketStatus[]> = {
  CREATED: ["IN_PROGRESS", "CANCELLED"],
  IN_PROGRESS: ["WAITING_CUSTOMER", "COMPLETED"],
  WAITING_CUSTOMER: ["IN_PROGRESS", "CANCELLED"],
  COMPLETED: [],
  CANCELLED: [],
};

export function canTransition(from: TicketStatus, to: TicketStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isClosed(status: TicketStatus): boolean {
  return status === "COMPLETED" || status === "CANCELLED";
}

/** The SLA clock runs only while the bank has the ball (PRD 6.2). */
export function isSlaRunning(status: TicketStatus): boolean {
  return status === "CREATED" || status === "IN_PROGRESS";
}

/** Past its SLA date and still ours to handle. A ticket waiting for the customer is paused, so it is never overdue. */
export function isOverdue(status: TicketStatus, slaDueAt: Date, now: Date): boolean {
  return isSlaRunning(status) && slaDueAt.getTime() < now.getTime();
}

/** The stepper in the wondr app (PRD 6.2): 3 stages for 5 statuses. A cancelled ticket ends at stage 3, labelled "Dibatalkan". */
export function customerStage(status: TicketStatus): { stage: 1 | 2 | 3; label: "Dibuat" | "Diproses" | "Selesai" | "Dibatalkan"; needsAction: boolean } {
  switch (status) {
    case "CREATED":
      return { stage: 1, label: "Dibuat", needsAction: false };
    case "IN_PROGRESS":
      return { stage: 2, label: "Diproses", needsAction: false };
    case "WAITING_CUSTOMER":
      return { stage: 2, label: "Diproses", needsAction: true };
    case "COMPLETED":
      return { stage: 3, label: "Selesai", needsAction: false };
    case "CANCELLED":
      return { stage: 3, label: "Dibatalkan", needsAction: false };
  }
}

/** The public message of a ticket cancelled because the customer never answered (shown in wondr, so in Indonesian). */
export const EXPIRY_MESSAGE = "Tiket dibatalkan otomatis karena tidak ada balasan dari Anda dalam batas waktu yang ditentukan. Silakan hubungi kami kembali bila masih membutuhkan bantuan.";

// =============================================================================
// Number: TKT-YYYYMMDD-NNNN (UTC day, one sequence per day, more digits after 9999)
// =============================================================================

const NUMBER_PATTERN = /^TKT-(\d{8})-(\d{4,})$/;

/** `TKT-20261207-`: what every number of that UTC day starts with. */
export function ticketNumberPrefix(now: Date): string {
  const day = now.toISOString().slice(0, 10).replaceAll("-", "");
  return `TKT-${day}-`;
}

export function ticketNumberFor(now: Date, sequence: number): string {
  if (!Number.isInteger(sequence) || sequence < 1) throw new InvalidTicketInput("A ticket sequence starts at 1");
  return `${ticketNumberPrefix(now)}${String(sequence).padStart(4, "0")}`;
}

/** The sequence part of a ticket number, or null when it is not one of ours. */
export function sequenceOf(number: string): number | null {
  const match = NUMBER_PATTERN.exec(number);
  return match ? Number(match[2]) : null;
}

// =============================================================================
// Who may do what to a ticket (PRD 3.2). The use case turns a false into a 403.
// =============================================================================

/** Supervisors assign anyone; an agent only picks a ticket up for themselves; an admin only reads. */
export function canAssignTo(role: "AGENT" | "SUPERVISOR" | "ADMIN", staffId: number, assigneeId: number): boolean {
  if (role === "SUPERVISOR") return true;
  return role === "AGENT" && assigneeId === staffId;
}

// =============================================================================
// Aggregate root: Ticket (TICKET + its TICKET_EVENT rows)
// =============================================================================

/** Full state of one TICKET row (camelCase). */
export type TicketState = {
  id: number | null; // null until first saved
  number: string;
  callId: number | null;
  customerId: number | null;
  contactPhone: string | null;
  category: TicketCategory;
  priority: TicketPriority;
  subject: string;
  description: string;
  status: TicketStatus;
  /** null for a request made by the caller (decision 5 in docs/plan/phase-1.5.md). */
  createdBy: number | null;
  assignedTo: number | null;
  resolutionNotes: string | null;
  slaDueAt: Date;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/** One STATUS_CHANGED event, oldest first. The SLA pauses are read from these: the table has no column for them. */
export type StatusChange = { from: TicketStatus; to: TicketStatus; at: Date };

/** What the row looked like when loaded; save() makes its UPDATE conditional on it. */
export type LoadedTicketVersion = { status: TicketStatus; updatedAt: Date };

/** A staff member's changes to a ticket (PATCH). Everything is optional; what is absent stays as it is. */
export type TicketChanges = {
  status?: TicketStatus;
  /** A staff id. The use case checks that it is an active agent or supervisor. */
  assignedTo?: number;
  priority?: TicketPriority;
  /** Public: the customer reads it. Required when going to WAITING_CUSTOMER or CANCELLED. */
  message?: string | null;
  /** Public: required when going to COMPLETED, refused otherwise. */
  resolutionNotes?: string | null;
};

export type OpenTicketInput = {
  number: string;
  callId: number | null;
  customerId: number | null;
  contactPhone?: string | null;
  category: TicketCategory;
  /** Defaults to `defaultPriority(category)`. */
  priority?: TicketPriority;
  subject: string;
  description: string;
  /** A staff member, or CALLER for "Minta Dihubungi Kembali". */
  createdBy: Actor;
  now: Date;
};

function text(value: string | null | undefined, max: number, field: string): string {
  const v = (value ?? "").trim();
  if (v.length === 0) throw new InvalidTicketInput(`${field} is required`);
  if (v.length > max) throw new InvalidTicketInput(`${field} must be at most ${max} characters`);
  return v;
}

function optionalText(value: string | null | undefined, max: number, field: string): string | null {
  return value == null || value.trim() === "" ? null : text(value, max, field);
}

const isStaff = (actor: Actor): actor is Extract<Actor, { id: number }> => "id" in actor;

/**
 * Aggregate root for one follow-up case: TICKET plus its TICKET_EVENT timeline. Every change goes through a
 * method here, which enforces the rule and records an event. Times are passed in (`now`).
 *
 * SLA: the due date is `created_at + SLA hours of the priority + every pause so far`. A pause is a stretch in
 * WAITING_CUSTOMER; the date stays put while it lasts and moves by the waited time when it ends.
 */
export class Ticket extends AggregateRoot<TicketEvent> {
  private constructor(
    private state: TicketState,
    /** STATUS_CHANGED events in order, including the ones recorded since loading. */
    private history: StatusChange[],
    /** The state as stored; null for a ticket that was never saved. */
    private loadedState: TicketState | null,
  ) {
    super();
  }

  // ---------------------------------------------------------------- creation

  static open(input: OpenTicketInput): Ticket {
    if (!NUMBER_PATTERN.test(input.number)) throw new InvalidTicketInput("Invalid ticket number");
    if (input.createdBy.type === "SYSTEM") throw new InvalidTicketInput("A ticket is created by staff or by the caller");
    if (input.callId === null && input.customerId === null) throw new InvalidTicketInput("A ticket needs a call or a customer");
    const priority = input.priority ?? defaultPriority(input.category);
    if (!TICKET_PRIORITIES.includes(priority)) throw new InvalidTicketInput("Unknown priority");
    if (!TICKET_CATEGORIES.includes(input.category)) throw new InvalidTicketInput("Unknown category");

    const ticket = new Ticket(
      {
        id: null,
        number: input.number,
        callId: input.callId,
        customerId: input.customerId,
        contactPhone: optionalText(input.contactPhone, MAX_PHONE, "contactPhone"),
        category: input.category,
        priority,
        subject: text(input.subject, MAX_SUBJECT, "subject"),
        description: text(input.description, MAX_TEXT, "description"),
        status: "CREATED",
        createdBy: isStaff(input.createdBy) ? input.createdBy.id : null,
        assignedTo: null,
        resolutionNotes: null,
        slaDueAt: new Date(input.now.getTime() + SLA_HOURS[priority] * HOUR_MS),
        resolvedAt: null,
        createdAt: input.now,
        updatedAt: input.now,
      },
      [],
      null,
    );
    ticket.emit("CREATED", input.createdBy, input.now, { from: null, to: "CREATED", isPublic: true, message: null });
    return ticket;
  }

  /** Rebuilds a stored ticket. Only the repository should call this. `history` = its STATUS_CHANGED events, oldest first. */
  static restore(state: TicketState, history: readonly StatusChange[]): Ticket {
    return new Ticket({ ...state }, history.map((h) => ({ ...h })), { ...state });
  }

  // ---------------------------------------------------------------- staff changes

  /**
   * One PATCH, all or nothing. Order: assignment (a CREATED ticket that gets an assignee moves to IN_PROGRESS),
   * status, priority, then a message that no status change carried becomes a public update.
   * Nothing is applied when any part is refused.
   */
  update(by: Actor, changes: TicketChanges, now: Date): void {
    this.assertStaff(by);
    this.assertOpen();

    const draft = new Ticket({ ...this.state }, this.history.map((h) => ({ ...h })), this.loadedState);
    draft.apply(by, changes, now);
    // Only now does this ticket change.
    this.state = draft.state;
    this.history = draft.history;
    for (const event of draft.pullEvents()) this.record(event);
  }

  /** A note on the timeline: internal (staff only) or a public update the customer reads. */
  addNote(by: Actor, message: string, isPublic: boolean, now: Date): void {
    this.assertStaff(by);
    this.assertOpen();
    const body = text(message, MAX_TEXT, "message");
    this.emit(isPublic ? "PUBLIC_UPDATE" : "INTERNAL_NOTE", by, now, { from: null, to: null, isPublic, message: body });
    this.touch(now);
  }

  // ---------------------------------------------------------------- customer and system

  /** The customer answers a request for information: the reply is recorded, the ticket resumes and the SLA runs again. */
  customerReply(message: string, now: Date): void {
    if (this.state.status !== "WAITING_CUSTOMER") throw new TicketNotWaiting();
    const body = text(message, MAX_TEXT, "message");
    this.emit("CUSTOMER_REPLY", { type: "CALLER" }, now, { from: null, to: null, isPublic: true, message: body });
    this.moveTo("IN_PROGRESS", { type: "CALLER" }, now, null);
  }

  /** Nobody answered for too long: cancelled by the system, with a message the customer can read. */
  expire(now: Date): void {
    this.assertTransition("CANCELLED");
    if (this.state.status !== "WAITING_CUSTOMER") throw new InvalidTicketTransition(this.state.status, "CANCELLED");
    this.moveTo("CANCELLED", { type: "SYSTEM" }, now, EXPIRY_MESSAGE);
  }

  // ---------------------------------------------------------------- questions

  /** Since when the bank has been waiting for the customer; null when it is not. */
  waitingSince(): Date | null {
    if (this.state.status !== "WAITING_CUSTOMER") return null;
    for (let i = this.history.length - 1; i >= 0; i--) {
      const change = this.history[i]!;
      if (change.to === "WAITING_CUSTOMER") return change.at;
    }
    return null;
  }

  isWaitingLongerThan(ms: number, now: Date): boolean {
    const since = this.waitingSince();
    return since !== null && now.getTime() - since.getTime() >= ms;
  }

  /** PRD 3.2: supervisors change everything; an agent only tickets they created, are assigned to, or that nobody has picked up; an admin only reads. */
  canBeChangedBy(role: "AGENT" | "SUPERVISOR" | "ADMIN", staffId: number): boolean {
    if (role === "SUPERVISOR") return true;
    if (role === "ADMIN") return false;
    return this.state.createdBy === staffId || this.state.assignedTo === staffId || this.state.assignedTo === null;
  }

  // ---------------------------------------------------------------- read access

  get id(): number | null {
    return this.state.id;
  }
  get number(): string {
    return this.state.number;
  }
  get status(): TicketStatus {
    return this.state.status;
  }
  get customerId(): number | null {
    return this.state.customerId;
  }
  get assignedTo(): number | null {
    return this.state.assignedTo;
  }

  /** Copy of the full state, for the repository. */
  snapshot(): Readonly<TicketState> {
    return { ...this.state };
  }

  /** The TICKET_EVENT rows that save() will write, without taking them. */
  pendingEvents(): readonly TicketEvent[] {
    return this.peek();
  }

  /** null for a new ticket (INSERT); otherwise the values the UPDATE must still match. */
  get loadedVersion(): LoadedTicketVersion | null {
    const l = this.loadedState;
    return l && { status: l.status, updatedAt: l.updatedAt };
  }

  /** Repository calls this after a successful save. */
  markSaved(id: number): void {
    this.state.id = id;
    this.loadedState = { ...this.state };
  }

  // ---------------------------------------------------------------- the PATCH, applied to a draft

  private apply(by: Actor, changes: TicketChanges, now: Date): void {
    const message = optionalText(changes.message, MAX_TEXT, "message");
    const resolutionNotes = optionalText(changes.resolutionNotes, MAX_TEXT, "resolutionNotes");
    if (changes.status !== undefined && !TICKET_STATUSES.includes(changes.status)) throw new InvalidTicketInput("Unknown status");
    if (changes.priority !== undefined && !TICKET_PRIORITIES.includes(changes.priority)) throw new InvalidTicketInput("Unknown priority");
    if (resolutionNotes !== null && changes.status !== "COMPLETED") throw new InvalidTicketInput("resolutionNotes can only be given when completing a ticket");

    if (changes.assignedTo !== undefined) this.assign(by, changes.assignedTo, now);

    let messageUsed = false;
    const next = changes.status;
    if (next !== undefined && next !== this.state.status) {
      this.assertTransition(next);
      if ((next === "WAITING_CUSTOMER" || next === "CANCELLED") && message === null) throw new InvalidTicketInput(`A public message is required to move a ticket to ${next}`);
      if (next === "COMPLETED" && resolutionNotes === null) throw new InvalidTicketInput("resolutionNotes is required to complete a ticket");
      // Picking a ticket up without naming anyone assigns the one who does it.
      if (next === "IN_PROGRESS" && this.state.assignedTo === null && isStaff(by)) this.assign(by, by.id, now);
      if (this.state.status !== next) {
        this.moveTo(next, by, now, message, resolutionNotes);
        messageUsed = true;
      }
    }

    if (changes.priority !== undefined) this.setPriority(by, changes.priority, now);

    if (message !== null && !messageUsed) {
      this.emit("PUBLIC_UPDATE", by, now, { from: null, to: null, isPublic: true, message });
      this.touch(now);
    }
  }

  private assign(by: Actor, assigneeId: number, now: Date): void {
    if (!Number.isInteger(assigneeId) || assigneeId < 1) throw new InvalidTicketInput("assignedTo must be a staff id");
    if (this.state.assignedTo === assigneeId) return;
    this.state.assignedTo = assigneeId;
    this.emit("ASSIGNED", by, now, { from: null, to: null, isPublic: false, message: `assignedTo=${assigneeId}` });
    this.touch(now);
    // A ticket somebody now owns is no longer waiting for pickup.
    if (this.state.status === "CREATED") this.moveTo("IN_PROGRESS", by, now, null);
  }

  private setPriority(by: Actor, priority: TicketPriority, now: Date): void {
    const before = this.state.priority;
    if (before === priority) return;
    this.state.priority = priority;
    // created_at + the new SLA + the pauses that are over. A running pause is added when it ends.
    this.state.slaDueAt = new Date(this.state.createdAt.getTime() + SLA_HOURS[priority] * HOUR_MS + this.completedPauseMs());
    this.emit("INTERNAL_NOTE", by, now, { from: null, to: null, isPublic: false, message: `priority ${before} -> ${priority}` });
    this.touch(now);
  }

  private moveTo(next: TicketStatus, by: Actor, now: Date, message: string | null, resolutionNotes: string | null = null): void {
    this.assertTransition(next);
    const from = this.state.status;
    if (from === "WAITING_CUSTOMER") {
      // The pause is over: the due date moves by the time spent waiting.
      const since = this.waitingSince();
      if (since !== null) this.state.slaDueAt = new Date(this.state.slaDueAt.getTime() + Math.max(0, now.getTime() - since.getTime()));
    }
    this.state.status = next;
    if (isClosed(next)) this.state.resolvedAt = now;
    if (next === "COMPLETED") this.state.resolutionNotes = resolutionNotes;
    this.history.push({ from, to: next, at: now });
    this.emit("STATUS_CHANGED", by, now, { from, to: next, isPublic: true, message });
    this.touch(now);
  }

  /** The sum of the pauses that ended; a pause that is still running is not counted. */
  private completedPauseMs(): number {
    let total = 0;
    let since: Date | null = null;
    for (const change of this.history) {
      if (change.to === "WAITING_CUSTOMER") since = change.at;
      else if (change.from === "WAITING_CUSTOMER" && since !== null) {
        total += Math.max(0, change.at.getTime() - since.getTime());
        since = null;
      }
    }
    return total;
  }

  // ---------------------------------------------------------------- helpers

  private assertStaff(by: Actor): void {
    if (!isStaff(by)) throw new InvalidTicketInput("Only staff change a ticket");
  }

  private assertOpen(): void {
    if (isClosed(this.state.status)) throw new TicketClosed();
  }

  private assertTransition(next: TicketStatus): void {
    if (isClosed(this.state.status)) throw new TicketClosed();
    if (!canTransition(this.state.status, next)) throw new InvalidTicketTransition(this.state.status, next);
  }

  /**
   * updated_at is the version save() compares: a stored ticket must never get back the value it was loaded with,
   * even when the clock did not move (or went back) between two writes.
   */
  private touch(now: Date): void {
    const stored = this.loadedState?.updatedAt;
    this.state.updatedAt = stored === undefined || now.getTime() > stored.getTime() ? now : new Date(stored.getTime() + 1);
  }

  private emit(type: TicketEvent["type"], actor: Actor, now: Date, e: { from: TicketStatus | null; to: TicketStatus | null; isPublic: boolean; message: string | null }): void {
    this.record({ type, actor, fromStatus: e.from, toStatus: e.to, isPublic: e.isPublic, message: e.message, occurredAt: now });
  }
}
