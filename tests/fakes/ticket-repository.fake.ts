import { sequenceOf, Ticket, ticketNumberPrefix, type StatusChange, type TicketStatus } from "../../src/entities/ticket/ticket.entity";
import { TicketNumberTaken } from "../../src/entities/ticket/ticket.errors";
import type { TicketEvent, TicketEventView } from "../../src/entities/ticket/ticket.events";
import type { ListTicketsParams, TicketDetail, TicketRepository, TicketSummary } from "../../src/repositories/tickets.repo";
import type { Tx } from "../../src/repositories/types";
import { conflict } from "../../src/shared/app-error";
import type { FakeCallSessionRepository } from "./call-session-repository.fake";
import type { FakeCustomerRepository } from "./customer-repository.fake";
import type { FakeStaffRepository } from "./staff-repository.fake";

type Row = { ticket: Ticket; events: { event: TicketEvent; id: number }[] };

/**
 * In-memory stand-in for the Oracle ticketRepository, with the same semantics: a unique ticket number, an INSERT
 * that fails with TicketNumberTaken when it was taken meanwhile, a conditional UPDATE (status + updated_at must
 * still match) and the same filters and order as the SQL. Joins (call uuid, customer, staff names) read the other fakes.
 */
export class FakeTicketRepository implements TicketRepository {
  rows = new Map<string, Row>();
  nextId = 1;
  nextEventId = 1;
  /** Every save, as "ticket:<number>", in order. Share one array with the call and staff fakes to check the lock order. */
  journal: string[] = [];
  /** How to take back each write, newest last. The fake transaction runs these on rollback. */
  undo: (() => void)[] = [];
  /** Runs inside save() of a new ticket, after the number was read and before it is written: lets a test interleave another request. */
  beforeInsert: ((ticket: Ticket) => void) | null = null;
  /** Same for an UPDATE. */
  beforeUpdate: ((ticket: Ticket) => void) | null = null;

  constructor(private lookups: { calls: FakeCallSessionRepository; customers: FakeCustomerRepository; staff: FakeStaffRepository }) {}

  async findByNumber(_tx: Tx, ticketNumber: string) {
    const row = this.rows.get(ticketNumber);
    if (!row) return null;
    return Ticket.restore(row.ticket.snapshot(), this.history(row));
  }

  async nextSequence(_tx: Tx, now: Date) {
    const prefix = ticketNumberPrefix(now);
    let highest = 0;
    for (const number of this.rows.keys()) if (number.startsWith(prefix)) highest = Math.max(highest, sequenceOf(number) ?? 0);
    return highest + 1;
  }

  async hasCallbackForCall(_tx: Tx, callId: number) {
    return [...this.rows.values()].some(({ ticket }) => ticket.snapshot().callId === callId && ticket.snapshot().createdBy === null);
  }

  async save(_tx: Tx, ticket: Ticket) {
    const loaded = ticket.loadedVersion;
    const s = ticket.snapshot();
    const stored = this.rows.get(s.number);
    if (loaded === null) {
      this.beforeInsert?.(ticket);
      if (this.rows.has(s.number)) throw new TicketNumberTaken(s.number);
    } else {
      this.beforeUpdate?.(ticket);
      const now = stored?.ticket.snapshot();
      if (!now || now.status !== loaded.status || now.updatedAt.getTime() !== loaded.updatedAt.getTime()) throw conflict("changed");
    }
    this.journal.push(`ticket:${s.number}`);
    const id = s.id ?? this.nextId++;
    const written = ticket.pullEvents().map((event) => ({ event, id: this.nextEventId++ }));
    ticket.markSaved(id);
    const row: Row = { ticket: Ticket.restore(ticket.snapshot(), []), events: [...(stored?.events ?? []), ...written] };
    // Keep the history the entity carries: it is rebuilt from the stored events on load.
    this.undo.push(() => {
      if (stored) this.rows.set(s.number, stored);
      else this.rows.delete(s.number);
    });
    this.rows.set(s.number, row);
  }

  async list(p: ListTicketsParams) {
    const open = (s: TicketStatus) => s === "CREATED" || s === "IN_PROGRESS";
    const soonTo = p.dueWithinHours === null ? 0 : p.now.getTime() + p.dueWithinHours * 3_600_000;
    const matches = [...this.rows.values()].filter(({ ticket }) => {
      const t = ticket.snapshot();
      const detail = this.summary(t);
      if (p.statuses.length > 0 && !p.statuses.includes(t.status)) return false;
      if (p.category !== null && t.category !== p.category) return false;
      if (p.priority !== null && t.priority !== p.priority) return false;
      if (p.assignedTo !== null && t.assignedTo !== p.assignedTo) return false;
      if (p.unassigned && t.assignedTo !== null) return false;
      if (p.overdue && !(open(t.status) && t.slaDueAt.getTime() < p.now.getTime())) return false;
      if (p.dueWithinHours !== null && !(open(t.status) && t.slaDueAt.getTime() > p.now.getTime() && t.slaDueAt.getTime() <= soonTo)) return false;
      if (p.cif !== null && detail.customer?.cif !== p.cif) return false;
      if (p.callUuid !== null && detail.callUuid !== p.callUuid) return false;
      if (p.q !== null) {
        const q = p.q.toUpperCase();
        if (!(t.number === q || t.contactPhone === p.q || t.subject.toUpperCase().includes(q))) return false;
      }
      return true;
    });
    const closed = (s: TicketStatus) => (s === "COMPLETED" || s === "CANCELLED" ? 1 : 0);
    matches.sort((a, b) => {
      const x = a.ticket.snapshot();
      const y = b.ticket.snapshot();
      if (p.order === "NEWEST") return y.createdAt.getTime() - x.createdAt.getTime() || y.id! - x.id!;
      return closed(x.status) - closed(y.status) || x.slaDueAt.getTime() - y.slaDueAt.getTime() || x.id! - y.id!;
    });
    const items = matches.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map(({ ticket }) => this.summary(ticket.snapshot()));
    return { items, page: p.page, pageSize: p.pageSize, total: matches.length };
  }

  async findDetailByNumber(ticketNumber: string): Promise<TicketDetail | null> {
    const row = this.rows.get(ticketNumber);
    if (!row) return null;
    const s = row.ticket.snapshot();
    const events: TicketEventView[] = row.events.map(({ event }) => ({
      type: event.type,
      fromStatus: event.fromStatus,
      toStatus: event.toStatus,
      actorType: event.actor.type,
      actorId: "id" in event.actor ? event.actor.id : null,
      actorName: "id" in event.actor ? (this.lookups.staff.rows.get(event.actor.id)?.snapshot().fullName ?? null) : null,
      isPublic: event.isPublic,
      message: event.message,
      occurredAt: event.occurredAt,
    }));
    return { ...this.summary(s), description: s.description, events };
  }

  async listWaitingSince(cutoff: Date, limit: number) {
    return [...this.rows.values()]
      .filter((row) => {
        if (row.ticket.status !== "WAITING_CUSTOMER") return false;
        const since = this.history(row).filter((h) => h.to === "WAITING_CUSTOMER").at(-1)?.at;
        return since !== undefined && since.getTime() < cutoff.getTime();
      })
      .map((row) => row.ticket.number)
      .slice(0, limit);
  }

  private history(row: Row): StatusChange[] {
    return row.events
      .filter(({ event }) => event.type === "STATUS_CHANGED")
      .map(({ event }) => ({ from: event.fromStatus!, to: event.toStatus!, at: event.occurredAt }));
  }

  private summary(t: ReturnType<Ticket["snapshot"]>): TicketSummary {
    const call = t.callId === null ? null : [...this.lookups.calls.rows.values()].find(({ call }) => call.id === t.callId)?.call;
    const customer = t.customerId === null ? null : [...this.lookups.customers.rows.values()].find((c) => c.id === t.customerId);
    const assignee = t.assignedTo === null ? null : this.lookups.staff.rows.get(t.assignedTo);
    return {
      ticketNumber: t.number,
      subject: t.subject,
      category: t.category,
      priority: t.priority,
      status: t.status,
      callUuid: call?.uuid.value ?? null,
      customer: customer ? { cif: customer.cif.value, fullName: customer.snapshot().fullName } : null,
      contactPhone: t.contactPhone,
      createdBy: t.createdBy,
      assignedTo: t.assignedTo === null ? null : { id: t.assignedTo, fullName: assignee?.snapshot().fullName ?? "" },
      resolutionNotes: t.resolutionNotes,
      slaDueAt: t.slaDueAt,
      resolvedAt: t.resolvedAt,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    };
  }
}
