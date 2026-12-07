import oracledb from "oracledb";
import { likeEscape } from "../database";
import type { Actor } from "../entities/call/call-session.events";
import {
  Ticket,
  ticketNumberPrefix,
  type StatusChange,
  type TicketCategory,
  type TicketPriority,
  type TicketState,
  type TicketStatus,
} from "../entities/ticket/ticket.entity";
import { TicketNumberTaken } from "../entities/ticket/ticket.errors";
import type { TicketEvent, TicketEventType, TicketEventView } from "../entities/ticket/ticket.events";
import { conflict } from "../shared/app-error";
import type { Page } from "../shared/page";
import type { Query, Tx } from "./types";

/** One ticket as a list shows it. Staff-only fields (assignee, creator, phone) are dropped by the use case before a customer sees it. */
export type TicketSummary = {
  ticketNumber: string;
  subject: string;
  category: TicketCategory;
  priority: TicketPriority;
  status: TicketStatus;
  /** Public call id; null for a ticket without a call. */
  callUuid: string | null;
  customer: { cif: string; fullName: string } | null;
  contactPhone: string | null;
  createdBy: number | null;
  assignedTo: { id: number; fullName: string } | null;
  resolutionNotes: string | null;
  slaDueAt: Date;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/** One ticket with everything: description and the whole timeline, internal notes included. Staff only. */
export type TicketDetail = TicketSummary & { description: string; events: TicketEventView[] };

export type ListTicketsParams = {
  /** Ticket number (exact), contact phone (exact) or part of the subject. */
  q: string | null;
  /** Any of these statuses; empty = all. */
  statuses: readonly TicketStatus[];
  category: TicketCategory | null;
  priority: TicketPriority | null;
  assignedTo: number | null;
  unassigned: boolean;
  /** Past the SLA date and not paused or closed. */
  overdue: boolean;
  /** Not yet past the SLA date, but within this many hours of it (running tickets only). */
  dueWithinHours: number | null;
  cif: string | null;
  callUuid: string | null;
  /** The reference for `overdue` and `dueWithinHours`. */
  now: Date;
  /** URGENT: open before closed, then the SLA date (staff). NEWEST: latest first (customers). */
  order: "URGENT" | "NEWEST";
  page: number;
  pageSize: number;
};

/**
 * Everything use cases can do with TICKET + TICKET_EVENT (one Ticket entity = one row + its events).
 *
 * Lock order: a transaction that changes agents, a call and tickets does them in that order (STAFF_USER/AGENT, then
 * CALL_SESSION, then TICKET). Ticket-only changes (patch, note, reply, expiry) take just the ticket row.
 */
export interface TicketRepository {
  // ---- Entity (write side): runs inside the caller's transaction `tx`
  /** The ticket with the status changes its SLA pauses are read from. Takes no lock. */
  findByNumber(tx: Tx, ticketNumber: string): Promise<Ticket | null>;
  /**
   * The next free sequence of the ticket number's UTC day (highest + 1). Not reserved: two requests may get the same
   * one, and the second INSERT then fails with TicketNumberTaken (uq_ticket_number), which the use case retries.
   */
  nextSequence(tx: Tx, now: Date): Promise<number>;
  /** Whether the caller already asked for a callback on this call (a ticket without a staff creator). */
  hasCallbackForCall(tx: Tx, callId: number): Promise<boolean>;
  /**
   * INSERT a new ticket (TicketNumberTaken when its number was taken meanwhile) or UPDATE an existing one, conditional
   * on the loaded status and updated_at (zero rows = 409 conflict), then insert the pending events, all in `tx`.
   */
  save(tx: Tx, ticket: Ticket): Promise<void>;

  // ---- Read side for screens and sweeps: own pooled connection, plain summaries, no transaction
  list(params: ListTicketsParams): Promise<Page<TicketSummary>>;
  findDetailByNumber(ticketNumber: string): Promise<TicketDetail | null>;
  /** Numbers of tickets that have been WAITING_CUSTOMER since before `cutoff`, oldest first. */
  listWaitingSince(cutoff: Date, limit: number): Promise<string[]>;
}

// Tables TICKET + TICKET_EVENT (db/migrations/V3). Oracle returns column names in UPPERCASE.
type TicketRow = {
  ID: number;
  TICKET_NUMBER: string;
  CALL_ID: number | null;
  CUSTOMER_ID: number | null;
  CONTACT_PHONE: string | null;
  CATEGORY: string;
  PRIORITY: string;
  SUBJECT: string;
  DESCRIPTION: string;
  STATUS: string;
  CREATED_BY: number | null;
  ASSIGNED_TO: number | null;
  RESOLUTION_NOTES: string | null;
  SLA_DUE_AT: Date;
  RESOLVED_AT: Date | null;
  CREATED_AT: Date;
  UPDATED_AT: Date;
};

type SummaryRow = TicketRow & { CALL_UUID: string | null; CIF_NUMBER: string | null; CUSTOMER_NAME: string | null; ASSIGNEE_NAME: string | null; TOTAL?: number };

type EventRow = {
  EVENT_TYPE: string;
  FROM_STATUS: string | null;
  TO_STATUS: string | null;
  ACTOR_TYPE: string;
  ACTOR_ID: number | null;
  ACTOR_NAME: string | null;
  IS_PUBLIC: number;
  MESSAGE: string | null;
  CREATED_AT: Date;
};

const TICKET_COLUMNS = `t.id, t.ticket_number, t.call_id, t.customer_id, t.contact_phone, t.category, t.priority, t.subject, t.description,
  t.status, t.created_by, t.assigned_to, t.resolution_notes, t.sla_due_at, t.resolved_at, t.created_at, t.updated_at`;

const SUMMARY_FROM = `
  FROM TICKET t
  LEFT JOIN CALL_SESSION cs ON cs.id = t.call_id
  LEFT JOIN CUSTOMER c ON c.id = t.customer_id
  LEFT JOIN STAFF_USER au ON au.id = t.assigned_to`;

const SUMMARY_COLUMNS = `${TICKET_COLUMNS}, cs.call_uuid, c.cif_number, c.full_name AS customer_name, au.full_name AS assignee_name`;

function toState(row: TicketRow): TicketState {
  return {
    id: row.ID,
    number: row.TICKET_NUMBER,
    callId: row.CALL_ID,
    customerId: row.CUSTOMER_ID,
    contactPhone: row.CONTACT_PHONE,
    category: row.CATEGORY as TicketCategory,
    priority: row.PRIORITY as TicketPriority,
    subject: row.SUBJECT,
    description: row.DESCRIPTION,
    status: row.STATUS as TicketStatus,
    createdBy: row.CREATED_BY,
    assignedTo: row.ASSIGNED_TO,
    resolutionNotes: row.RESOLUTION_NOTES,
    slaDueAt: row.SLA_DUE_AT,
    resolvedAt: row.RESOLVED_AT,
    createdAt: row.CREATED_AT,
    updatedAt: row.UPDATED_AT,
  };
}

function toSummary(row: SummaryRow): TicketSummary {
  return {
    ticketNumber: row.TICKET_NUMBER,
    subject: row.SUBJECT,
    category: row.CATEGORY as TicketCategory,
    priority: row.PRIORITY as TicketPriority,
    status: row.STATUS as TicketStatus,
    callUuid: row.CALL_UUID,
    customer: row.CIF_NUMBER === null ? null : { cif: row.CIF_NUMBER, fullName: row.CUSTOMER_NAME ?? "" },
    contactPhone: row.CONTACT_PHONE,
    createdBy: row.CREATED_BY,
    assignedTo: row.ASSIGNED_TO === null ? null : { id: row.ASSIGNED_TO, fullName: row.ASSIGNEE_NAME ?? "" },
    resolutionNotes: row.RESOLUTION_NOTES,
    slaDueAt: row.SLA_DUE_AT,
    resolvedAt: row.RESOLVED_AT,
    createdAt: row.CREATED_AT,
    updatedAt: row.UPDATED_AT,
  };
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: unknown; errorNum?: unknown } | null;
  return e?.code === "ORA-00001" || e?.errorNum === 1;
}

export function makeTicketRepository({ query }: { query: Query }): TicketRepository {
  async function insertEvent(tx: Tx, ticketId: number, event: TicketEvent): Promise<void> {
    await query(
      `INSERT INTO TICKET_EVENT (ticket_id, event_type, from_status, to_status, actor_type, actor_id, is_public, message, created_at)
       VALUES (:ticketId, :type, :fromStatus, :toStatus, :actorType, :actorId, :isPublic, :message, :createdAt)`,
      {
        ticketId,
        type: event.type,
        fromStatus: event.fromStatus,
        toStatus: event.toStatus,
        actorType: event.actor.type,
        actorId: "id" in event.actor ? event.actor.id : null,
        isPublic: event.isPublic ? 1 : 0,
        message: event.message,
        createdAt: event.occurredAt,
      },
      {},
      tx,
    );
  }

  const db: TicketRepository = {
    async findByNumber(tx, ticketNumber) {
      const { rows = [] } = await query<TicketRow>(`SELECT ${TICKET_COLUMNS} FROM TICKET t WHERE t.ticket_number = :ticketNumber`, { ticketNumber }, {}, tx);
      const row = rows[0];
      if (!row) return null;
      const { rows: changes = [] } = await query<{ FROM_STATUS: string; TO_STATUS: string; CREATED_AT: Date }>(
        `SELECT from_status, to_status, created_at FROM TICKET_EVENT
          WHERE ticket_id = :id AND event_type = 'STATUS_CHANGED' ORDER BY created_at, id`,
        { id: row.ID },
        {},
        tx,
      );
      const history: StatusChange[] = changes.map((c) => ({ from: c.FROM_STATUS as TicketStatus, to: c.TO_STATUS as TicketStatus, at: c.CREATED_AT }));
      return Ticket.restore(toState(row), history);
    },

    async nextSequence(tx, now) {
      const prefix = ticketNumberPrefix(now);
      const { rows = [] } = await query<{ NEXT: number }>(
        `SELECT NVL(MAX(TO_NUMBER(SUBSTR(ticket_number, :skip))), 0) + 1 AS next
           FROM TICKET
          WHERE ticket_number LIKE :prefix || '%' AND REGEXP_LIKE(ticket_number, :pattern)`,
        { skip: prefix.length + 1, prefix, pattern: `^${prefix}[0-9]+$` },
        {},
        tx,
      );
      return rows[0]!.NEXT;
    },

    async hasCallbackForCall(tx, callId) {
      const { rows = [] } = await query(`SELECT 1 FROM TICKET WHERE call_id = :callId AND created_by IS NULL FETCH FIRST 1 ROW ONLY`, { callId }, {}, tx);
      return rows.length > 0;
    },

    async save(tx, ticket) {
      const s = ticket.snapshot();
      const loaded = ticket.loadedVersion;
      const events = ticket.pullEvents();
      let id: number;

      if (loaded === null) {
        try {
          const result = await query<{ id: number[] }>(
            `INSERT INTO TICKET (ticket_number, call_id, customer_id, contact_phone, category, priority, subject, description, status,
               created_by, assigned_to, resolution_notes, sla_due_at, resolved_at, created_at, updated_at)
             VALUES (:ticketNumber, :callId, :customerId, :contactPhone, :category, :priority, :subject, :description, :status,
               :createdBy, :assignedTo, :resolutionNotes, :slaDueAt, :resolvedAt, :createdAt, :updatedAt)
             RETURNING id INTO :id`,
            {
              ticketNumber: s.number,
              callId: s.callId,
              customerId: s.customerId,
              contactPhone: s.contactPhone,
              category: s.category,
              priority: s.priority,
              subject: s.subject,
              description: s.description,
              status: s.status,
              createdBy: s.createdBy,
              assignedTo: s.assignedTo,
              resolutionNotes: s.resolutionNotes,
              slaDueAt: s.slaDueAt,
              resolvedAt: s.resolvedAt,
              createdAt: s.createdAt,
              updatedAt: s.updatedAt,
              id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
            },
            {},
            tx,
          );
          id = result.outBinds!.id[0]!;
        } catch (err) {
          if (isUniqueViolation(err)) throw new TicketNumberTaken(s.number);
          throw err;
        }
      } else {
        // Conditional on what was loaded: whoever changed the ticket first wins and we get a 409. The UPDATE also
        // takes the row lock, so a reply and an expiry of the same ticket cannot both go through.
        id = s.id!;
        const result = await query(
          `UPDATE TICKET
              SET assigned_to = :assignedTo, priority = :priority, status = :status, resolution_notes = :resolutionNotes,
                  sla_due_at = :slaDueAt, resolved_at = :resolvedAt, updated_at = :updatedAt
            WHERE id = :id AND status = :loadedStatus AND updated_at = :loadedUpdatedAt`,
          {
            id,
            assignedTo: s.assignedTo,
            priority: s.priority,
            status: s.status,
            resolutionNotes: s.resolutionNotes,
            slaDueAt: s.slaDueAt,
            resolvedAt: s.resolvedAt,
            updatedAt: s.updatedAt,
            loadedStatus: loaded.status,
            loadedUpdatedAt: loaded.updatedAt,
          },
          {},
          tx,
        );
        if (result.rowsAffected === 0) throw conflict("The ticket was changed by another request; reload it and try again");
      }

      for (const event of events) await insertEvent(tx, id, event);
      ticket.markSaved(id);
    },

    async list(p) {
      const binds: Record<string, unknown> = {};
      const where: string[] = [];
      if (p.statuses.length > 0) {
        const names = p.statuses.map((status, i) => {
          binds[`status${i}`] = status;
          return `:status${i}`;
        });
        where.push(`t.status IN (${names.join(", ")})`);
      }
      if (p.category !== null) {
        where.push(`t.category = :category`);
        binds.category = p.category;
      }
      if (p.priority !== null) {
        where.push(`t.priority = :priority`);
        binds.priority = p.priority;
      }
      if (p.assignedTo !== null) {
        where.push(`t.assigned_to = :assignedTo`);
        binds.assignedTo = p.assignedTo;
      }
      if (p.unassigned) where.push(`t.assigned_to IS NULL`);
      if (p.overdue) {
        where.push(`t.status IN ('CREATED', 'IN_PROGRESS') AND t.sla_due_at < :overdueNow`);
        binds.overdueNow = p.now;
      }
      if (p.dueWithinHours !== null) {
        where.push(`t.status IN ('CREATED', 'IN_PROGRESS') AND t.sla_due_at > :soonFrom AND t.sla_due_at <= :soonTo`);
        binds.soonFrom = p.now;
        binds.soonTo = new Date(p.now.getTime() + p.dueWithinHours * 3_600_000);
      }
      if (p.cif !== null) {
        where.push(`t.customer_id = (SELECT id FROM CUSTOMER WHERE cif_number = :cif)`);
        binds.cif = p.cif;
      }
      if (p.callUuid !== null) {
        where.push(`t.call_id = (SELECT id FROM CALL_SESSION WHERE call_uuid = :callUuid)`);
        binds.callUuid = p.callUuid;
      }
      if (p.q !== null) {
        where.push(`(t.ticket_number = UPPER(:q) OR t.contact_phone = :q OR UPPER(t.subject) LIKE '%' || UPPER(:pattern) || '%' ESCAPE '\\')`);
        binds.q = p.q;
        binds.pattern = likeEscape(p.q);
      }
      const order =
        p.order === "NEWEST"
          ? `t.created_at DESC, t.id DESC`
          : `CASE WHEN t.status IN ('COMPLETED', 'CANCELLED') THEN 1 ELSE 0 END, t.sla_due_at, t.id`;

      const { rows = [] } = await query<SummaryRow>(
        `SELECT ${SUMMARY_COLUMNS}, COUNT(*) OVER () AS total
           ${SUMMARY_FROM}
          ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
          ORDER BY ${order}
         OFFSET :offset ROWS FETCH NEXT :pageSize ROWS ONLY`,
        { ...binds, offset: (p.page - 1) * p.pageSize, pageSize: p.pageSize } as oracledb.BindParameters,
      );
      return { items: rows.map(toSummary), page: p.page, pageSize: p.pageSize, total: rows[0]?.TOTAL ?? 0 };
    },

    async findDetailByNumber(ticketNumber) {
      const { rows = [] } = await query<SummaryRow>(`SELECT ${SUMMARY_COLUMNS} ${SUMMARY_FROM} WHERE t.ticket_number = :ticketNumber`, { ticketNumber });
      const row = rows[0];
      if (!row) return null;
      const { rows: events = [] } = await query<EventRow>(
        `SELECT e.event_type, e.from_status, e.to_status, e.actor_type, e.actor_id, u.full_name AS actor_name, e.is_public, e.message, e.created_at
           FROM TICKET_EVENT e
           LEFT JOIN STAFF_USER u ON u.id = e.actor_id
          WHERE e.ticket_id = :id
          ORDER BY e.created_at, e.id`,
        { id: row.ID },
      );
      return {
        ...toSummary(row),
        description: row.DESCRIPTION,
        events: events.map((e) => ({
          type: e.EVENT_TYPE as TicketEventType,
          fromStatus: e.FROM_STATUS as TicketStatus | null,
          toStatus: e.TO_STATUS as TicketStatus | null,
          actorType: e.ACTOR_TYPE as Actor["type"],
          actorId: e.ACTOR_ID,
          actorName: e.ACTOR_NAME,
          isPublic: e.IS_PUBLIC === 1,
          message: e.MESSAGE,
          occurredAt: e.CREATED_AT,
        })),
      };
    },

    async listWaitingSince(cutoff, limit) {
      const { rows = [] } = await query<{ TICKET_NUMBER: string }>(
        `SELECT t.ticket_number FROM TICKET t
          WHERE t.status = 'WAITING_CUSTOMER'
            AND (SELECT MAX(e.created_at) FROM TICKET_EVENT e
                  WHERE e.ticket_id = t.id AND e.event_type = 'STATUS_CHANGED' AND e.to_status = 'WAITING_CUSTOMER') < :cutoff
          ORDER BY t.id
          FETCH FIRST :limit ROWS ONLY`,
        { cutoff, limit },
      );
      return rows.map((r) => r.TICKET_NUMBER);
    },
  };
  return Object.freeze(db);
}
