import { PRIORITY_CALL_REASONS, type CallerType, type CallReason } from "../entities/call/call-session.entity";
import type { AgentAvailability } from "../entities/staff/staff.entity";
import type { Page } from "../shared/page";
import type { Query } from "./types";

// Read-only queries for the supervisor wallboard (PRD §5.3). They run on one pooled connection each, never in a
// transaction, and every one is shaped for an index (see the notes on each): the call table holds tens of thousands of rows.

/** QUEUED calls of one priority tier. `queuedEpochSecSum` lets the caller work out the average wait without fetching the rows. */
export type QueueGroupStats = { count: number; queuedEpochSecSum: number; oldestQueuedAt: Date | null };

export type QueueStats = { emergency: QueueGroupStats; standard: QueueGroupStats; ongoing: number; onHold: number };

export type QueuedCall = { uuid: string; position: number; callReason: CallReason; callerType: CallerType; queuedAt: Date };

/** Calls queued within a window, by outcome. Answer times are seconds from queued to answered. */
export type DayStats = {
  total: number;
  ended: number;
  missed: number;
  cancelled: number;
  failed: number;
  averageHandleSec: number | null;
  averageAnswerEmergencySec: number | null;
  averageAnswerStandardSec: number | null;
};

export type RosterRow = {
  id: number;
  fullName: string;
  employeeCode: string;
  availability: AgentAvailability;
  statusChangedAt: Date;
  currentCallUuid: string | null;
  onHoldSince: Date | null;
};

export type TicketStats = { open: number; overdue: number; unassigned: number };

export type CallbackRow = {
  uuid: string;
  status: "MISSED" | "FAILED";
  callReason: CallReason;
  callerName: string | null;
  callbackPhone: string | null;
  cif: string | null;
  endedAt: Date;
  ticketNumber: string | null;
};

export type ListCallbacksParams = {
  /** Calls queued in [from, to). */
  from: Date;
  to: Date;
  /** true: only calls with a ticket; false: only those without; null: all. */
  handled: boolean | null;
  page: number;
  pageSize: number;
};

export interface DashboardRepository {
  /** Whole-queue numbers, from one range scan of ix_call_status (status = QUEUED / ONGOING). */
  queueStats(): Promise<QueueStats>;
  /** The first `limit` QUEUED calls in dispatch order (emergencies first, then oldest), with their positions. */
  queueHead(limit: number): Promise<QueuedCall[]>;
  /** Calls queued in [from, to): ix_call_status serves the time range, once per status. */
  dayStats(range: { from: Date; to: Date }): Promise<DayStats>;
  /** Active agent accounts with the call they are on (RINGING/ONGOING). */
  roster(): Promise<RosterRow[]>;
  /** Tickets that are not closed. `now` decides which are overdue. */
  ticketStats(now: Date): Promise<TicketStats>;
  /** MISSED/FAILED calls queued in the window, newest first, with the ticket that handled each one (if any). */
  listCallbacks(params: ListCallbacksParams): Promise<Page<CallbackRow>>;
}

const EMERGENCY = `(${PRIORITY_CALL_REASONS.map((r) => `'${r}'`).join(", ")})`;

/** Seconds (with fraction) in an INTERVAL DAY TO SECOND, i.e. the difference of two TIMESTAMPs. */
const seconds = (interval: string) =>
  `(EXTRACT(DAY FROM ${interval}) * 86400 + EXTRACT(HOUR FROM ${interval}) * 3600 + EXTRACT(MINUTE FROM ${interval}) * 60 + EXTRACT(SECOND FROM ${interval}))`;

/** Tickets that still need work (the last two states close a ticket). */
const OPEN_TICKET = `status IN ('CREATED', 'IN_PROGRESS', 'WAITING_CUSTOMER')`;

/** A cancelled ticket does not count as handling the call. */
const TICKET_OF_CALL = `SELECT 1 FROM TICKET t WHERE t.call_id = cs.id AND t.status <> 'CANCELLED'`;

export function makeDashboardRepository({ query }: { query: Query }): DashboardRepository {
  const repository: DashboardRepository = {
    async queueStats() {
      const { rows = [] } = await query<{ STATUS: string; EMERGENCY: number; N: number; ON_HOLD: number; EPOCH_SUM: number | null; OLDEST: Date | null }>(
        `SELECT status,
                CASE WHEN call_reason IN ${EMERGENCY} THEN 1 ELSE 0 END AS emergency,
                COUNT(*) AS n,
                COUNT(held_at) AS on_hold,
                SUM(${seconds("(queued_at - TIMESTAMP '1970-01-01 00:00:00')")}) AS epoch_sum,
                MIN(queued_at) AS oldest
           FROM CALL_SESSION
          WHERE status IN ('QUEUED', 'ONGOING')
          GROUP BY status, CASE WHEN call_reason IN ${EMERGENCY} THEN 1 ELSE 0 END`,
      );
      const empty = (): QueueGroupStats => ({ count: 0, queuedEpochSecSum: 0, oldestQueuedAt: null });
      const stats: QueueStats = { emergency: empty(), standard: empty(), ongoing: 0, onHold: 0 };
      for (const row of rows) {
        if (row.STATUS === "ONGOING") {
          stats.ongoing += row.N;
          stats.onHold += row.ON_HOLD;
        } else {
          stats[row.EMERGENCY === 1 ? "emergency" : "standard"] = { count: row.N, queuedEpochSecSum: row.EPOCH_SUM ?? 0, oldestQueuedAt: row.OLDEST };
        }
      }
      return stats;
    },

    async queueHead(limit) {
      const { rows = [] } = await query<{ CALL_UUID: string; POSITION: number; CALL_REASON: string; CALLER_TYPE: string; QUEUED_AT: Date }>(
        `SELECT call_uuid, position, call_reason, caller_type, queued_at
           FROM (SELECT cs.call_uuid, cs.call_reason, cs.caller_type, cs.queued_at,
                        ROW_NUMBER() OVER (ORDER BY CASE WHEN cs.call_reason IN ${EMERGENCY} THEN 0 ELSE 1 END, cs.queued_at, cs.id) AS position
                   FROM CALL_SESSION cs
                  WHERE cs.status = 'QUEUED')
          ORDER BY position
          FETCH FIRST :limit ROWS ONLY`,
        { limit },
      );
      return rows.map((r) => ({
        uuid: r.CALL_UUID,
        position: r.POSITION,
        callReason: r.CALL_REASON as CallReason,
        callerType: r.CALLER_TYPE as CallerType,
        queuedAt: r.QUEUED_AT,
      }));
    },

    async dayStats({ from, to }) {
      const { rows = [] } = await query<{
        TOTAL: number;
        ENDED: number;
        MISSED: number;
        CANCELLED: number;
        FAILED: number;
        AVG_HANDLE: number | null;
        AVG_ANSWER_EMERGENCY: number | null;
        AVG_ANSWER_STANDARD: number | null;
      }>(
        // All seven statuses are listed so the optimizer can use ix_call_status (status, queued_at) for the time range.
        `SELECT COUNT(*) AS total,
                COUNT(CASE WHEN status = 'ENDED' THEN 1 END) AS ended,
                COUNT(CASE WHEN status = 'MISSED' THEN 1 END) AS missed,
                COUNT(CASE WHEN status = 'CANCELLED' THEN 1 END) AS cancelled,
                COUNT(CASE WHEN status = 'FAILED' THEN 1 END) AS failed,
                AVG(duration_sec) AS avg_handle,
                AVG(CASE WHEN call_reason IN ${EMERGENCY} THEN ${seconds("(answered_at - queued_at)")} END) AS avg_answer_emergency,
                AVG(CASE WHEN call_reason NOT IN ${EMERGENCY} THEN ${seconds("(answered_at - queued_at)")} END) AS avg_answer_standard
           FROM CALL_SESSION
          WHERE status IN ('QUEUED', 'RINGING', 'ONGOING', 'ENDED', 'MISSED', 'CANCELLED', 'FAILED')
            AND queued_at >= :fromAt AND queued_at < :toAt`,
        { fromAt: from, toAt: to },
      );
      const r = rows[0]!;
      return {
        total: r.TOTAL,
        ended: r.ENDED,
        missed: r.MISSED,
        cancelled: r.CANCELLED,
        failed: r.FAILED,
        averageHandleSec: r.AVG_HANDLE,
        averageAnswerEmergencySec: r.AVG_ANSWER_EMERGENCY,
        averageAnswerStandardSec: r.AVG_ANSWER_STANDARD,
      };
    },

    async roster() {
      const { rows = [] } = await query<{
        ID: number;
        FULL_NAME: string;
        EMPLOYEE_CODE: string;
        AVAILABILITY: string;
        STATUS_CHANGED_AT: Date;
        CALL_UUID: string | null;
        HELD_AT: Date | null;
      }>(
        `SELECT u.id, u.full_name, a.employee_code, a.availability, a.status_changed_at, c.call_uuid, c.held_at
           FROM STAFF_USER u
           JOIN AGENT a ON a.user_id = u.id
           LEFT JOIN (SELECT agent_id, call_uuid, held_at FROM CALL_SESSION WHERE status IN ('RINGING', 'ONGOING')) c ON c.agent_id = a.user_id
          WHERE u.is_active = 1 AND u.role = 'AGENT'
          ORDER BY u.full_name, u.id`,
      );
      return rows.map((r) => ({
        id: r.ID,
        fullName: r.FULL_NAME,
        employeeCode: r.EMPLOYEE_CODE,
        availability: r.AVAILABILITY as AgentAvailability,
        statusChangedAt: r.STATUS_CHANGED_AT,
        currentCallUuid: r.CALL_UUID,
        onHoldSince: r.HELD_AT,
      }));
    },


    async ticketStats(now) {
      const { rows = [] } = await query<{ OPEN_COUNT: number; OVERDUE: number; UNASSIGNED: number }>(
        // WAITING_CUSTOMER pauses the SLA clock, so only CREATED and IN_PROGRESS can be overdue.
        `SELECT COUNT(*) AS open_count,
                COUNT(CASE WHEN status IN ('CREATED', 'IN_PROGRESS') AND sla_due_at < :now THEN 1 END) AS overdue,
                COUNT(CASE WHEN assigned_to IS NULL THEN 1 END) AS unassigned
           FROM TICKET
          WHERE ${OPEN_TICKET}`,
        { now },
      );
      const r = rows[0]!;
      return { open: r.OPEN_COUNT, overdue: r.OVERDUE, unassigned: r.UNASSIGNED };
    },

    async listCallbacks({ from, to, handled, page, pageSize }) {
      // Fixed fragments, never user input: the plan differs for handled / not handled / all.
      const handledClause = handled === null ? "" : handled ? `AND EXISTS (${TICKET_OF_CALL})` : `AND NOT EXISTS (${TICKET_OF_CALL})`;
      const { rows = [] } = await query<{
        CALL_UUID: string;
        STATUS: string;
        CALL_REASON: string;
        CALLER_NAME: string | null;
        CALLBACK_PHONE: string | null;
        CIF_NUMBER: string | null;
        ENDED_AT: Date;
        TICKET_NUMBER: string | null;
        TOTAL: number;
      }>(
        `SELECT cs.call_uuid, cs.status, cs.call_reason,
                COALESCE(c.full_name, cs.guest_name) AS caller_name,
                COALESCE(c.phone, cs.guest_phone) AS callback_phone,
                c.cif_number, cs.ended_at,
                (SELECT MIN(t.ticket_number) KEEP (DENSE_RANK FIRST ORDER BY t.id)
                   FROM TICKET t WHERE t.call_id = cs.id AND t.status <> 'CANCELLED') AS ticket_number,
                COUNT(*) OVER () AS total
           FROM CALL_SESSION cs
           LEFT JOIN CUSTOMER c ON c.id = cs.customer_id
          WHERE cs.status IN ('MISSED', 'FAILED')
            AND cs.queued_at >= :fromAt AND cs.queued_at < :toAt
            ${handledClause}
          ORDER BY cs.ended_at DESC, cs.id DESC
         OFFSET :offset ROWS FETCH NEXT :pageSize ROWS ONLY`,
        { fromAt: from, toAt: to, offset: (page - 1) * pageSize, pageSize },
      );
      return {
        items: rows.map((r) => ({
          uuid: r.CALL_UUID,
          status: r.STATUS as CallbackRow["status"],
          callReason: r.CALL_REASON as CallReason,
          callerName: r.CALLER_NAME,
          callbackPhone: r.CALLBACK_PHONE,
          cif: r.CIF_NUMBER,
          endedAt: r.ENDED_AT,
          ticketNumber: r.TICKET_NUMBER,
        })),
        page,
        pageSize,
        total: rows[0]?.TOTAL ?? 0,
      };
    },
  };
  return Object.freeze(repository);
}
