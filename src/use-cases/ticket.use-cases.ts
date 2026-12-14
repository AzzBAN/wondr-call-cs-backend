import { CallUuid, type CallSession } from "../entities/call/call-session.entity";
import { staffActor, type Actor } from "../entities/call/call-session.events";
import { Cif } from "../entities/customer/customer.entity";
import type { StaffRole } from "../entities/staff/staff.entity";
import {
  canAssignTo,
  categoryForCallReason,
  isOverdue,
  isSlaRunning,
  Ticket,
  ticketNumberFor,
  type TicketCategory,
  type TicketChanges,
  type TicketPriority,
  type TicketStatus,
} from "../entities/ticket/ticket.entity";
import { TicketNumberTaken } from "../entities/ticket/ticket.errors";
import type { TicketEventType } from "../entities/ticket/ticket.events";
import type { CallSessionRepository } from "../repositories/call-sessions.repo";
import type { CustomerRepository } from "../repositories/customers.repo";
import type { StaffRepository } from "../repositories/staff.repo";
import type { ListTicketsParams, TicketDetail, TicketRepository, TicketSummary } from "../repositories/tickets.repo";
import type { Transaction, Tx } from "../repositories/types";
import { badRequest, conflict, forbidden, notFound } from "../shared/app-error";
import { logger } from "../shared/logger";
import type { Page } from "../shared/page";
import { normalizePhone, samePhone } from "../shared/phone";
import type { AppEventBus } from "./app-events";
import type { CallerCallInput, CallUseCases } from "./call.use-cases";
import { isConflictError, makeUnitOfWork, saveCall, type Unit } from "./unit-of-work";

// =============================================================================
// Types: what the ticket use cases take and return
// =============================================================================

/** A staff member acting on tickets (identity from a policy, never from the body). */
export type TicketStaff = { staffId: number; role: StaffRole };

/** POST /api/tickets. The call must be the agent's own (ONGOING, ENDED or FAILED); a supervisor may use any call. */
export type CreateTicketInput = {
  actor: TicketStaff;
  callUuid: string;
  /** Defaults from the call's reason. */
  category?: TicketCategory;
  /** Defaults from the category. */
  priority?: TicketPriority;
  subject: string;
  description: string;
  /** A number to reach the caller on. Replaces the one a guest typed; a known customer's own phone wins over both. */
  contactPhone?: string;
};

export type ListTicketsInput = Omit<ListTicketsParams, "now" | "order">;

export type UpdateTicketInput = TicketChanges & { actor: TicketStaff; ticketNumber: string };
export type AddTicketNoteInput = { actor: TicketStaff; ticketNumber: string; message: string; isPublic: boolean };

/** A ticket as staff see it; `overdue` is computed at the moment of the request. */
export type StaffTicketSummary = TicketSummary & { overdue: boolean };
export type StaffTicketDetail = TicketDetail & { overdue: boolean };

/** One line of the timeline the customer sees. Never an actor, never an internal note. */
export type CustomerTicketEvent = {
  type: Extract<TicketEventType, "CREATED" | "STATUS_CHANGED" | "PUBLIC_UPDATE" | "CUSTOMER_REPLY">;
  /** The status this event moved the ticket to; null for messages. */
  status: TicketStatus | null;
  message: string | null;
  occurredAt: Date;
  /** The bank wrote it (false = the customer did). */
  fromBank: boolean;
};

/**
 * What a customer or a guest may know of a ticket: no description, no internal notes, no staff ids or names, no
 * contact phone. `slaDueAt` is null while the SLA is paused (waiting for the customer) or over (closed).
 */
export type CustomerTicket = {
  ticketNumber: string;
  subject: string;
  category: TicketCategory;
  status: TicketStatus;
  slaDueAt: Date | null;
  resolutionNotes: string | null;
  createdAt: Date;
  updatedAt: Date;
};
export type CustomerTicketDetail = CustomerTicket & { events: CustomerTicketEvent[] };

export type ListMyTicketsInput = { cif: string; page: number; pageSize: number };
export type MyTicketInput = { cif: string; ticketNumber: string };
export type ReplyToTicketInput = MyTicketInput & { message: string };
export type LookupGuestTicketInput = { ticketNumber: string; phone: string };
/** POST /api/calls/:uuid/callback. `phone` is used only when nothing is known of the caller's number. */
export type RequestCallbackInput = CallerCallInput & { phone?: string };

export interface TicketUseCases {
  // ---- staff
  /**
   * PRD 6.4: writes the ticket, its CREATED event and the call's TICKET_CREATED event in one transaction. An agent
   * needs a call assigned to them that is ONGOING, ENDED or FAILED (403 / 409), a supervisor may use any; an admin
   * only reads. Once the call was answered, the caller must be LOGGED_IN or VERIFIED first (409 CALLER_NOT_VERIFIED),
   * so the ticket always names the customer. Only a call nobody answered (a supervisor's callback ticket) may stay a
   * phone number; without `contactPhone` such a guest can be neither called back nor look the ticket up.
   */
  createTicket(input: CreateTicketInput): Promise<StaffTicketDetail>;
  /** Most urgent first: open before closed, then by SLA date. */
  listTickets(input: ListTicketsInput): Promise<Page<StaffTicketSummary>>;
  /** The ticket with its whole timeline, internal notes included. 404 when unknown. */
  getTicket(input: { ticketNumber: string }): Promise<StaffTicketDetail>;
  /**
   * Status, assignee, priority and public message in one change. An agent may change tickets they created, hold or
   * that nobody holds, and assign only themselves; a supervisor anything, to any active agent or supervisor.
   */
  updateTicket(input: UpdateTicketInput): Promise<StaffTicketDetail>;
  /** An internal note, or a public update the customer reads. Same permissions as updateTicket. */
  addTicketNote(input: AddTicketNoteInput): Promise<StaffTicketDetail>;

  // ---- customer (wondr token)
  listMyTickets(input: ListMyTicketsInput): Promise<Page<CustomerTicket>>;
  /** Someone else's ticket is a 404, like a missing one. */
  getMyTicket(input: MyTicketInput): Promise<CustomerTicketDetail>;
  /** Only while WAITING_CUSTOMER; the ticket goes back to IN_PROGRESS and its SLA runs again. */
  replyToTicket(input: ReplyToTicketInput): Promise<CustomerTicketDetail>;

  // ---- guest (no login): ticket number + the phone on the ticket
  /** An unknown ticket and a wrong phone are the same 404. The customer's own replies are left out. */
  lookupGuestTicket(input: LookupGuestTicketInput): Promise<CustomerTicketDetail>;

  // ---- caller
  /**
   * PRD 4.3 "Minta Dihubungi Kembali": a ticket for the caller's own MISSED, FAILED or CANCELLED call, or a QUEUED one,
   * which is then cancelled in the same transaction. One per call (409). Needs a phone: the customer's, the guest's,
   * or `phone` from the body.
   */
  requestCallback(input: RequestCallbackInput): Promise<CustomerTicketDetail>;

  // ---- internal: the sweep
  /** WAITING_CUSTOMER for longer than the limit -> CANCELLED by SYSTEM with a public message. Returns how many. */
  expireWaitingTickets(): Promise<number>;
}

export type TicketUseCaseDeps = {
  ticketRepository: TicketRepository;
  callSessionRepository: CallSessionRepository;
  customerRepository: CustomerRepository;
  staffRepository: StaffRepository;
  transaction: Transaction;
  clock: () => Date;
  /** After-commit announcements: TICKET_CREATED, TICKET_CHANGED, and the call's CALL_CHANGED. */
  bus: AppEventBus;
  /** From the call use cases: proves the call is the caller's own (404 otherwise). */
  getCallerCall: CallUseCases["getCallerCall"];
  /** How long a ticket may wait for the customer before the sweep cancels it. */
  waitingExpiryMs: number;
};

const MAX_NUMBER_ATTEMPTS = 5;
const EXPIRY_BATCH = 100;
const CALLBACK_SUBJECT = "Permintaan dihubungi kembali";
/** Calls that never reached an agent, or lost one: the caller may ask to be called back. */
const CALLBACK_STATUSES = ["MISSED", "FAILED", "CANCELLED", "QUEUED"] as const;
/** An agent may open a ticket on their call from the moment it is answered. */
const AGENT_TICKET_STATUSES = ["ONGOING", "ENDED", "FAILED"] as const;

// =============================================================================
// Use cases
// =============================================================================

/**
 * Each write is one transaction through the unit of work (announced on the bus only after commit).
 *
 * Lock order (deadlock-free): STAFF/AGENT rows, then the CALL_SESSION row, then TICKET rows. Creating a ticket
 * saves the call (which locks its row and writes TICKET_CREATED) before it inserts the ticket; the other writes touch
 * a ticket only. Loading takes no lock.
 *
 * The ticket number is `highest of the day + 1`, read before the insert. Two requests can read the same one: the
 * unique constraint lets one win and the other repeats its whole transaction with a fresh number.
 */
export function makeTicketUseCases({
  ticketRepository,
  callSessionRepository,
  customerRepository,
  staffRepository,
  transaction,
  clock,
  bus,
  getCallerCall,
  waitingExpiryMs,
}: TicketUseCaseDeps): TicketUseCases {
  const unitOfWork = makeUnitOfWork({ transaction, bus, dispatch: undefined });

  // ---------------------------------------------------------------- shared steps

  const normalizeNumber = (raw: string) => raw.trim().toUpperCase();

  async function loadTicket(tx: Tx, ticketNumber: string): Promise<Ticket> {
    const ticket = await ticketRepository.findByNumber(tx, normalizeNumber(ticketNumber));
    if (!ticket) throw notFound("Ticket not found");
    return ticket;
  }

  async function staffDetail(ticketNumber: string): Promise<StaffTicketDetail> {
    const detail = await ticketRepository.findDetailByNumber(normalizeNumber(ticketNumber));
    if (!detail) throw notFound("Ticket not found");
    return { ...detail, overdue: isOverdue(detail.status, detail.slaDueAt, clock()) };
  }

  /** The customer's view: public events only, no actors. `slaDueAt` is shown while the clock runs. */
  function toCustomerTicket(t: TicketSummary): CustomerTicket {
    return {
      ticketNumber: t.ticketNumber,
      subject: t.subject,
      category: t.category,
      status: t.status,
      slaDueAt: isSlaRunning(t.status) ? t.slaDueAt : null,
      resolutionNotes: t.resolutionNotes,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    };
  }

  function toCustomerDetail(detail: TicketDetail, { withReplies }: { withReplies: boolean }): CustomerTicketDetail {
    const events: CustomerTicketEvent[] = [];
    for (const e of detail.events) {
      if (!e.isPublic) continue;
      if (e.type !== "CREATED" && e.type !== "STATUS_CHANGED" && e.type !== "PUBLIC_UPDATE" && e.type !== "CUSTOMER_REPLY") continue;
      if (e.type === "CUSTOMER_REPLY" && !withReplies) continue;
      events.push({ type: e.type, status: e.toStatus, message: e.message, occurredAt: e.occurredAt, fromBank: e.actorType !== "CALLER" });
    }
    return { ...toCustomerTicket(detail), events };
  }

  /** Repeats a whole write when its ticket number was taken by a concurrent request. */
  async function withFreshNumber<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (!(err instanceof TicketNumberTaken) || attempt >= MAX_NUMBER_ATTEMPTS) throw err;
      }
    }
  }

  /** A caller whose call is verified (or logged in) is a known customer; anyone else is only a phone number. */
  async function contactOf(tx: Tx, call: CallSession): Promise<{ customerId: number | null; customerPhone: string | null; guestPhone: string | null }> {
    const known = call.verificationStatus === "LOGGED_IN" || call.verificationStatus === "VERIFIED";
    const customerId = known ? call.customerId : null;
    const customer = customerId === null ? null : await customerRepository.findById(tx, customerId);
    return { customerId, customerPhone: customer?.snapshot().phone ?? null, guestPhone: call.snapshot().guestPhone };
  }

  /**
   * Allocates the number, records TICKET_CREATED on the call and saves the call (locking its row). The ticket itself
   * is saved by the caller, after whatever it still has to check under that lock.
   */
  async function openForCall(
    tx: Tx,
    unit: Unit,
    call: CallSession,
    input: { by: Actor; customerId: number | null; category: TicketCategory; priority?: TicketPriority; subject: string; description: string; phone: string | null; now: Date },
  ): Promise<Ticket> {
    const sequence = await ticketRepository.nextSequence(tx, input.now);
    const ticket = Ticket.open({
      number: ticketNumberFor(input.now, sequence),
      callId: call.id,
      customerId: input.customerId,
      contactPhone: input.phone,
      category: input.category,
      priority: input.priority,
      subject: input.subject,
      description: input.description,
      createdBy: input.by,
      now: input.now,
    });
    call.recordTicketCreated(input.by, ticket.number, input.now);
    await saveCall(tx, unit, callSessionRepository, call);
    return ticket;
  }

  function announceCreated(unit: Unit, ticket: Ticket, callUuid: string): void {
    unit.publish({ type: "TICKET_CREATED", ticketNumber: ticket.number, subject: ticket.snapshot().subject, callUuid });
  }

  /** Who may touch an existing ticket (PRD 3.2): an admin reads only, an agent only what is theirs or free. */
  function assertMayChange(ticket: Ticket, actor: TicketStaff): void {
    if (actor.role === "ADMIN") throw forbidden("Admins can only read tickets");
    if (!ticket.canBeChangedBy(actor.role, actor.staffId)) throw forbidden("This ticket is handled by someone else");
  }

  // ---------------------------------------------------------------- use cases

  const useCases: TicketUseCases = {
    // ---- staff

    async createTicket({ actor, callUuid, category, priority, subject, description, contactPhone }) {
      if (actor.role === "ADMIN") throw forbidden("Admins can only read tickets");
      if (contactPhone !== undefined && normalizePhone(contactPhone) === null) throw badRequest("contactPhone is not a valid phone number");
      const by = staffActor(actor.role, actor.staffId);

      const ticketNumber = await withFreshNumber(() =>
        unitOfWork.run(async (tx, unit) => {
          const call = await callSessionRepository.findByUuid(tx, CallUuid.of(callUuid));
          if (!call) throw notFound("Call not found");
          if (actor.role === "AGENT") {
            if (call.agentId !== actor.staffId) throw forbidden("You can only create tickets for your own calls");
            if (!(AGENT_TICKET_STATUSES as readonly string[]).includes(call.status)) throw conflict("A ticket can be created once the call is answered");
          }
          call.assertCanCreateStaffTicket();
          const now = clock();
          const { customerId, customerPhone, guestPhone } = await contactOf(tx, call);
          const ticket = await openForCall(tx, unit, call, {
            by,
            customerId,
            category: category ?? categoryForCallReason(call.callReason),
            priority,
            subject,
            description,
            phone: [customerPhone, contactPhone, guestPhone].find((p) => p != null && p.trim() !== "") ?? null,
            now,
          });
          await ticketRepository.save(tx, ticket);
          announceCreated(unit, ticket, call.uuid.value);
          return ticket.number;
        }),
      );
      return staffDetail(ticketNumber);
    },

    async listTickets(input) {
      const now = clock();
      const page = await ticketRepository.list({ ...input, now, order: "URGENT" });
      return { ...page, items: page.items.map((t) => ({ ...t, overdue: isOverdue(t.status, t.slaDueAt, now) })) };
    },

    getTicket({ ticketNumber }) {
      return staffDetail(ticketNumber);
    },

    async updateTicket({ actor, ticketNumber, ...changes }) {
      await unitOfWork.run(async (tx, unit) => {
        const ticket = await loadTicket(tx, ticketNumber);
        assertMayChange(ticket, actor);
        if (changes.assignedTo !== undefined && changes.assignedTo !== ticket.assignedTo) {
          if (!canAssignTo(actor.role, actor.staffId, changes.assignedTo)) throw forbidden("You can only assign a ticket to yourself");
          const assignee = await staffRepository.findById(tx, changes.assignedTo);
          if (!assignee || !assignee.isActive || (assignee.role !== "AGENT" && assignee.role !== "SUPERVISOR")) {
            throw badRequest("assignedTo must be an active agent or supervisor");
          }
        }
        ticket.update(staffActor(actor.role, actor.staffId), changes, clock());
        if (ticket.pendingEvents().length === 0) return; // nothing changed
        await ticketRepository.save(tx, ticket);
        unit.publish({ type: "TICKET_CHANGED", ticketNumber: ticket.number });
      });
      return staffDetail(ticketNumber);
    },

    async addTicketNote({ actor, ticketNumber, message, isPublic }) {
      await unitOfWork.run(async (tx, unit) => {
        const ticket = await loadTicket(tx, ticketNumber);
        assertMayChange(ticket, actor);
        ticket.addNote(staffActor(actor.role, actor.staffId), message, isPublic, clock());
        await ticketRepository.save(tx, ticket);
        unit.publish({ type: "TICKET_CHANGED", ticketNumber: ticket.number });
      });
      return staffDetail(ticketNumber);
    },

    // ---- customer

    async listMyTickets({ cif, page, pageSize }) {
      const result = await ticketRepository.list({
        q: null,
        statuses: [],
        category: null,
        priority: null,
        assignedTo: null,
        unassigned: false,
        overdue: false,
        dueWithinHours: null,
        cif,
        callUuid: null,
        now: clock(),
        order: "NEWEST",
        page,
        pageSize,
      });
      return { ...result, items: result.items.map(toCustomerTicket) };
    },

    async getMyTicket({ cif, ticketNumber }) {
      const detail = await ticketRepository.findDetailByNumber(normalizeNumber(ticketNumber));
      // Someone else's ticket looks like a missing one.
      if (!detail || detail.customer?.cif !== cif) throw notFound("Ticket not found");
      return toCustomerDetail(detail, { withReplies: true });
    },

    async replyToTicket({ cif, ticketNumber, message }) {
      await unitOfWork.run(async (tx, unit) => {
        const ticket = await loadTicket(tx, ticketNumber);
        const customer = await customerRepository.findByCif(tx, Cif.of(cif));
        if (!customer || customer.id === null || ticket.customerId !== customer.id) throw notFound("Ticket not found");
        ticket.customerReply(message, clock());
        await ticketRepository.save(tx, ticket);
        unit.publish({ type: "TICKET_CHANGED", ticketNumber: ticket.number });
      });
      return useCases.getMyTicket({ cif, ticketNumber });
    },

    // ---- guest

    async lookupGuestTicket({ ticketNumber, phone }) {
      const detail = await ticketRepository.findDetailByNumber(normalizeNumber(ticketNumber));
      // One check for both failures, so neither the body nor the work done tells them apart.
      const phoneMatches = samePhone(detail?.contactPhone ?? "", phone);
      if (!detail || !phoneMatches) throw notFound("Ticket not found");
      return toCustomerDetail(detail, { withReplies: false });
    },

    // ---- caller

    async requestCallback({ caller, uuid, phone }) {
      // The caller's own call, or a 404.
      await getCallerCall({ caller, uuid });

      const ticketNumber = await withFreshNumber(() =>
        unitOfWork.run(async (tx, unit) => {
          const call = await callSessionRepository.findByUuid(tx, CallUuid.of(uuid));
          if (!call) throw notFound("Call not found");
          // Checked again here: the call may have changed since the ownership check (a dispatch may have rung an agent).
          const status = call.status;
          if (!(CALLBACK_STATUSES as readonly string[]).includes(status)) throw conflict("A callback can only be requested for a call that did not connect");

          const { customerId, customerPhone, guestPhone } = await contactOf(tx, call);
          const contactPhone = [customerPhone, guestPhone, phone].find((p) => normalizePhone(p) !== null) ?? null;
          if (contactPhone === null) throw badRequest("A phone number is needed to call you back");

          const now = clock();
          // Leaving the queue and asking for a callback are one decision.
          if (status === "QUEUED") call.cancelByCaller(now);

          const ticket = await openForCall(tx, unit, call, {
            by: { type: "CALLER" },
            customerId,
            category: categoryForCallReason(call.callReason),
            subject: CALLBACK_SUBJECT,
            description: `Nasabah meminta dihubungi kembali. Alasan panggilan: ${call.callReason}. Status panggilan: ${status}.`,
            phone: contactPhone.trim(),
            now,
          });
          // The call row is locked now (openForCall saved it): a second request for the same call waits for us, then
          // sees our ticket here. Nothing in the database enforces "one per call", so this check is the guard.
          if (await ticketRepository.hasCallbackForCall(tx, call.id!)) throw conflict("A callback was already requested for this call");
          await ticketRepository.save(tx, ticket);
          announceCreated(unit, ticket, call.uuid.value);
          return ticket.number;
        }),
      );
      const detail = await ticketRepository.findDetailByNumber(ticketNumber);
      return toCustomerDetail(detail!, { withReplies: true });
    },

    // ---- sweep

    async expireWaitingTickets() {
      const numbers = await ticketRepository.listWaitingSince(new Date(clock().getTime() - waitingExpiryMs), EXPIRY_BATCH);
      let expired = 0;
      for (const number of numbers) {
        try {
          const done = await unitOfWork.run(async (tx, unit) => {
            const ticket = await ticketRepository.findByNumber(tx, number);
            const now = clock();
            // The customer may have answered since the list was read.
            if (!ticket || !ticket.isWaitingLongerThan(waitingExpiryMs, now)) return false;
            ticket.expire(now);
            await ticketRepository.save(tx, ticket);
            unit.publish({ type: "TICKET_CHANGED", ticketNumber: ticket.number });
            return true;
          });
          if (done) expired++;
        } catch (err) {
          // Someone changed it first: it is handled. Anything else is logged and must not stop the others.
          if (!isConflictError(err)) logger.error(`Expiring ticket ${number} failed`, err);
        }
      }
      return expired;
    },
  };
  return Object.freeze(useCases);
}
