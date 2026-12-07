import oracledb from "oracledb";
import { likeEscape } from "../database";
import {
  CallSession,
  CallUuid,
  toCallSessionSummary,
  type CallerType,
  type CallReason,
  type CallSessionSummary,
  type CallStatus,
  type EndedBy,
  type VerificationStatus,
} from "../entities/call/call-session.entity";
import type { CallEvent, CallEventType, CallEventView } from "../entities/call/call-session.events";
import { conflict } from "../shared/app-error";
import type { Page, PageParams } from "../shared/page";
import type { Query, Tx } from "./types";

export type ListCallSessionsParams = PageParams & { status: CallStatus | null };
export type ListCustomerCallsParams = {
  customerId: number;
  from: Date | null;
  to: Date | null;
  page: number;
  pageSize: number;
};

/** Everything use cases can do with CALL_SESSION + CALL_EVENT (one CallSession entity = one row + its events). */
export interface CallSessionRepository {
  // ---- Entity (write side): runs inside the caller's transaction `tx`
  findByUuid(tx: Tx, uuid: CallUuid): Promise<CallSession | null>;

  /**
   * Next call to dispatch: status QUEUED, BLOCK_CARD/FRAUD_REPORT first, then oldest queued_at
   * (spec rule #13). Not locked (Oracle rejects FETCH FIRST + FOR UPDATE, ORA-02014): save()'s
   * conditional UPDATE makes the second of two dispatchers fail with a conflict instead.
   */
  findNextQueued(tx: Tx): Promise<CallSession | null>;

  /** Calls RINGING since before `cutoff`, by their latest RINGING event (spec rule #11). */
  findRingingSince(tx: Tx, cutoff: Date): Promise<CallSession[]>;

  /** Calls QUEUED since before `cutoff` (spec rule #12). */
  findQueuedSince(tx: Tx, cutoff: Date): Promise<CallSession[]>;

  /** Spec rule #1: is there a QUEUED/RINGING/ONGOING call for this customer (when given) or device? */
  hasActiveCall(tx: Tx, by: { customerId: number | null; deviceId: string }): Promise<boolean>;

  /**
   * INSERT a new call or UPDATE an existing one (conditional on its loadedVersion), then insert its
   * pending events as CALL_EVENT rows, all in `tx` (spec rule #14). Throws a 409 conflict if the row
   * changed since it was loaded.
   */
  save(tx: Tx, call: CallSession): Promise<void>;

  // ---- Read side for screens: own pooled connection, plain summaries, no transaction
  list(params: ListCallSessionsParams): Promise<Page<CallSessionSummary>>;
  listByCustomer(params: ListCustomerCallsParams): Promise<Page<CallSessionSummary>>;
  findSummaryByUuid(uuid: string): Promise<CallSessionSummary | null>;
  /** Audit trail of one call, oldest first. */
  listEvents(callId: number): Promise<CallEventView[]>;
  /** 1-based position among QUEUED calls, in dispatch order. Only meaningful while the call is QUEUED. */
  queuePosition(callId: number): Promise<number>;
}

// Tables CALL_SESSION + CALL_EVENT (db/01-ddl.sql). Oracle returns column names in UPPERCASE.
type CallSessionRow = {
  ID: number;
  CALL_UUID: string;
  CALLER_TYPE: string;
  CUSTOMER_ID: number | null;
  DEVICE_ID: string;
  GUEST_NAME: string | null;
  GUEST_PHONE: string | null;
  CALL_REASON: string;
  VERIFICATION_STATUS: string;
  VERIFIED_BY: number | null;
  VERIFIED_AT: Date | null;
  AGENT_ID: number | null;
  STATUS: string;
  QUEUED_AT: Date;
  ANSWERED_AT: Date | null;
  ENDED_AT: Date | null;
  DURATION_SEC: number | null;
  ENDED_BY: string | null;
  AGENT_NOTES: string | null;
  FAILED_VERIFICATIONS: number;
};

type EventRow = { EVENT_TYPE: string; ACTOR_TYPE: string; ACTOR_ID: number | null; DETAIL: string | null; CREATED_AT: Date };

const COLUMNS = `cs.id, cs.call_uuid, cs.caller_type, cs.customer_id, cs.device_id, cs.guest_name, cs.guest_phone,
  cs.call_reason, cs.verification_status, cs.verified_by, cs.verified_at, cs.agent_id, cs.status, cs.queued_at,
  cs.answered_at, cs.ended_at, cs.duration_sec, cs.ended_by, cs.agent_notes`;

// Spec rule #6: failed attempts are counted from CALL_EVENT, not stored on the session.
// Only use it on a handful of rows (CALL_EVENT.call_id has no index).
const FAILED_VERIFICATIONS = `(SELECT COUNT(*) FROM CALL_EVENT e
  WHERE e.call_id = cs.id AND e.event_type = 'VERIFICATION_FAILED') AS failed_verifications`;

const SELECT_ALL = `SELECT ${COLUMNS}, ${FAILED_VERIFICATIONS} FROM CALL_SESSION cs`;

/** Dispatch order (spec rule #13): emergencies first, then oldest; id breaks ties. */
const PRIORITY = (alias: string) => `CASE WHEN ${alias}.call_reason IN ('BLOCK_CARD', 'FRAUD_REPORT') THEN 0 ELSE 1 END`;

function toEntity(row: CallSessionRow): CallSession {
  return CallSession.restore(
    {
      id: row.ID,
      uuid: CallUuid.of(row.CALL_UUID),
      callerType: row.CALLER_TYPE as CallerType,
      customerId: row.CUSTOMER_ID,
      deviceId: row.DEVICE_ID,
      guestName: row.GUEST_NAME,
      guestPhone: row.GUEST_PHONE,
      callReason: row.CALL_REASON as CallReason,
      verificationStatus: row.VERIFICATION_STATUS as VerificationStatus,
      verifiedBy: row.VERIFIED_BY,
      verifiedAt: row.VERIFIED_AT,
      agentId: row.AGENT_ID,
      status: row.STATUS as CallStatus,
      queuedAt: row.QUEUED_AT,
      answeredAt: row.ANSWERED_AT,
      endedAt: row.ENDED_AT,
      durationSec: row.DURATION_SEC,
      endedBy: row.ENDED_BY as EndedBy | null,
      agentNotes: row.AGENT_NOTES,
    },
    row.FAILED_VERIFICATIONS,
  );
}

export function makeCallSessionRepository({ query }: { query: Query }): CallSessionRepository {
  async function insertEvent(tx: Tx, callId: number, event: CallEvent): Promise<void> {
    await query(
      `INSERT INTO CALL_EVENT (call_id, event_type, actor_type, actor_id, detail, created_at)
       VALUES (:callId, :type, :actorType, :actorId, :detail, :createdAt)`,
      {
        callId,
        type: event.type,
        actorType: event.actor.type,
        actorId: "id" in event.actor ? event.actor.id : null,
        detail: event.detail,
        createdAt: event.occurredAt,
      },
      {},
      tx,
    );
  }

  const db: CallSessionRepository = {
    async findByUuid(tx, uuid) {
      const { rows = [] } = await query<CallSessionRow>(`${SELECT_ALL} WHERE cs.call_uuid = :uuid`, { uuid: uuid.value }, {}, tx);
      return rows[0] ? toEntity(rows[0]) : null;
    },

    async findNextQueued(tx) {
      const { rows = [] } = await query<CallSessionRow>(
        `${SELECT_ALL} WHERE cs.status = 'QUEUED' ORDER BY ${PRIORITY("cs")}, cs.queued_at, cs.id FETCH FIRST 1 ROW ONLY`,
        {},
        {},
        tx,
      );
      return rows[0] ? toEntity(rows[0]) : null;
    },

    async findRingingSince(tx, cutoff) {
      const { rows = [] } = await query<CallSessionRow>(
        `${SELECT_ALL}
          WHERE cs.status = 'RINGING'
            AND (SELECT MAX(r.created_at) FROM CALL_EVENT r WHERE r.call_id = cs.id AND r.event_type = 'RINGING') < :cutoff
          ORDER BY cs.id`,
        { cutoff },
        {},
        tx,
      );
      return rows.map(toEntity);
    },

    async findQueuedSince(tx, cutoff) {
      const { rows = [] } = await query<CallSessionRow>(
        `${SELECT_ALL} WHERE cs.status = 'QUEUED' AND cs.queued_at < :cutoff ORDER BY cs.queued_at, cs.id`,
        { cutoff },
        {},
        tx,
      );
      return rows.map(toEntity);
    },

    async hasActiveCall(tx, { customerId, deviceId }) {
      const { rows = [] } = await query(
        `SELECT 1 AS found FROM CALL_SESSION
          WHERE status IN ('QUEUED', 'RINGING', 'ONGOING')
            AND (device_id = :deviceId OR customer_id = :customerId)
          FETCH FIRST 1 ROW ONLY`,
        { deviceId, customerId },
        {},
        tx,
      );
      return rows.length > 0;
    },

    async save(tx, call) {
      const s = call.snapshot();
      const loaded = call.loadedVersion;
      const events = call.pullEvents();
      let id: number;

      if (loaded === null) {
        const result = await query<{ id: number[] }>(
          `INSERT INTO CALL_SESSION (call_uuid, caller_type, customer_id, device_id, guest_name, guest_phone, call_reason,
             verification_status, verified_by, verified_at, agent_id, status, queued_at, answered_at, ended_at,
             duration_sec, ended_by, agent_notes)
           VALUES (:uuid, :callerType, :customerId, :deviceId, :guestName, :guestPhone, :callReason,
             :verificationStatus, :verifiedBy, :verifiedAt, :agentId, :status, :queuedAt, :answeredAt, :endedAt,
             :durationSec, :endedBy, :agentNotes)
           RETURNING id INTO :id`,
          {
            uuid: s.uuid.value,
            callerType: s.callerType,
            customerId: s.customerId,
            deviceId: s.deviceId,
            guestName: s.guestName,
            guestPhone: s.guestPhone,
            callReason: s.callReason,
            verificationStatus: s.verificationStatus,
            verifiedBy: s.verifiedBy,
            verifiedAt: s.verifiedAt,
            agentId: s.agentId,
            status: s.status,
            queuedAt: s.queuedAt,
            answeredAt: s.answeredAt,
            endedAt: s.endedAt,
            durationSec: s.durationSec,
            endedBy: s.endedBy,
            agentNotes: s.agentNotes,
            id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
          },
          {},
          tx,
        );
        id = result.outBinds!.id[0]!;
      } else {
        // Conditional on what was loaded: another request that changed the call first wins (409 here).
        // Also runs when only events were added (e.g. CARD_BLOCKED), so the row lock serialises them.
        // call_uuid, caller_type, device_id, call_reason and queued_at never change, so they are not updated.
        id = s.id!;
        const result = await query(
          `UPDATE CALL_SESSION
              SET customer_id = :customerId, guest_name = :guestName, guest_phone = :guestPhone,
                  verification_status = :verificationStatus, verified_by = :verifiedBy, verified_at = :verifiedAt,
                  agent_id = :agentId, status = :status, answered_at = :answeredAt, ended_at = :endedAt,
                  duration_sec = :durationSec, ended_by = :endedBy, agent_notes = :agentNotes
            WHERE id = :id AND status = :loadedStatus AND verification_status = :loadedVerification`,
          {
            customerId: s.customerId,
            guestName: s.guestName,
            guestPhone: s.guestPhone,
            verificationStatus: s.verificationStatus,
            verifiedBy: s.verifiedBy,
            verifiedAt: s.verifiedAt,
            agentId: s.agentId,
            status: s.status,
            answeredAt: s.answeredAt,
            endedAt: s.endedAt,
            durationSec: s.durationSec,
            endedBy: s.endedBy,
            agentNotes: s.agentNotes,
            id,
            loadedStatus: loaded.status,
            loadedVerification: loaded.verificationStatus,
          },
          {},
          tx,
        );
        if (result.rowsAffected === 0) throw conflict("The call was changed by another request; reload it and try again");
      }

      for (const event of events) await insertEvent(tx, id, event);
      call.markSaved(id);
    },

    async list({ q, status, page, pageSize }) {
      // Page first, then count failed verifications only for that page's rows.
      const { rows = [] } = await query<CallSessionRow & { TOTAL: number }>(
        `SELECT p.*, (SELECT COUNT(*) FROM CALL_EVENT e
                       WHERE e.call_id = p.id AND e.event_type = 'VERIFICATION_FAILED') AS failed_verifications
           FROM (SELECT ${COLUMNS}, COUNT(*) OVER () AS total
                   FROM CALL_SESSION cs
                  WHERE (:status IS NULL OR cs.status = :status)
                    AND (:search IS NULL
                         OR cs.call_uuid = :exact
                         OR cs.device_id = :exact
                         OR cs.guest_phone = :exact
                         OR cs.customer_id IN (SELECT c.id FROM CUSTOMER c WHERE c.cif_number = :exact)
                         OR UPPER(cs.guest_name) LIKE '%' || UPPER(:pattern) || '%' ESCAPE '\\')
                  ORDER BY cs.queued_at DESC, cs.id DESC
                 OFFSET :offset ROWS FETCH NEXT :pageSize ROWS ONLY) p
          ORDER BY p.queued_at DESC, p.id DESC`,
        {
          status,
          search: q,
          exact: q,
          pattern: q === null ? null : likeEscape(q),
          offset: (page - 1) * pageSize,
          pageSize,
        },
      );
      return { items: rows.map((r) => toCallSessionSummary(toEntity(r))), page, pageSize, total: rows[0]?.TOTAL ?? 0 };
    },

    async listByCustomer({ customerId, from, to, page, pageSize }) {
      const { rows = [] } = await query<CallSessionRow & { TOTAL: number }>(
        `SELECT p.*, (SELECT COUNT(*) FROM CALL_EVENT e
                       WHERE e.call_id = p.id AND e.event_type = 'VERIFICATION_FAILED') AS failed_verifications
           FROM (SELECT ${COLUMNS}, COUNT(*) OVER () AS total
                   FROM CALL_SESSION cs
                  WHERE cs.customer_id = :customerId
                    AND (:fromDate IS NULL OR cs.queued_at >= :fromDate)
                    AND (:toDate IS NULL OR cs.queued_at < :toDate)
                  ORDER BY cs.queued_at DESC, cs.id DESC
                 OFFSET :offset ROWS FETCH NEXT :pageSize ROWS ONLY) p
          ORDER BY p.queued_at DESC, p.id DESC`,
        {
          customerId,
          fromDate: from,
          toDate: to,
          offset: (page - 1) * pageSize,
          pageSize,
        },
      );
      return { items: rows.map((r) => toCallSessionSummary(toEntity(r))), page, pageSize, total: rows[0]?.TOTAL ?? 0 };
    },

    async findSummaryByUuid(uuid) {
      const { rows = [] } = await query<CallSessionRow>(`${SELECT_ALL} WHERE cs.call_uuid = :uuid`, { uuid });
      return rows[0] ? toCallSessionSummary(toEntity(rows[0])) : null;
    },

    async listEvents(callId) {
      const { rows = [] } = await query<EventRow>(
        `SELECT event_type, actor_type, actor_id, detail, created_at FROM CALL_EVENT WHERE call_id = :callId ORDER BY created_at, id`,
        { callId },
      );
      return rows.map((r) => ({
        type: r.EVENT_TYPE as CallEventType,
        actorType: r.ACTOR_TYPE as CallEventView["actorType"],
        actorId: r.ACTOR_ID,
        detail: r.DETAIL,
        occurredAt: r.CREATED_AT,
      }));
    },

    async queuePosition(callId) {
      const { rows = [] } = await query<{ POSITION: number }>(
        `SELECT COUNT(*) + 1 AS position
           FROM CALL_SESSION q
           JOIN CALL_SESSION me ON me.id = :callId
          WHERE q.status = 'QUEUED'
            AND (${PRIORITY("q")} < ${PRIORITY("me")}
                 OR (${PRIORITY("q")} = ${PRIORITY("me")}
                     AND (q.queued_at < me.queued_at OR (q.queued_at = me.queued_at AND q.id < me.id))))`,
        { callId },
      );
      return rows[0]!.POSITION;
    },
  };
  return Object.freeze(db);
}
