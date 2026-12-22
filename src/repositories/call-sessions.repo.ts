import oracledb from "oracledb";
import { likeEscape } from "../database";
import {
  CallSession,
  CallUuid,
  toCallSessionSummary,
  type CallColumn,
  type CallerLocation,
  type CallerType,
  type CallReason,
  type CallSessionSummary,
  type CallStatus,
  type CandidateType,
  type EndedBy,
  type VerificationStatus,
} from "../entities/call/call-session.entity";
import type { CallEvent, CallEventType, CallEventView } from "../entities/call/call-session.events";
import type { CustomerSummary } from "../entities/customer/customer.entity";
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

/** The call that makes a new one a 409 (spec rule #1): enough to tell whether it is the same caller's. */
export type ActiveCallRef = { uuid: string; callerType: CallerType; customerId: number | null; deviceId: string };

/** Read-side projection of a call for staff screens: the call summary plus its linked customer (null for an unverified guest). */
export type StaffCallSummary = CallSessionSummary & {
  customer: CustomerSummary | null;
};

/**
 * Everything use cases can do with CALL_SESSION + CALL_EVENT (one CallSession entity = one row + its events).
 *
 * Lock order: a transaction that changes both an agent and a call updates the AGENT/STAFF_USER rows first and the
 * CALL_SESSION row last (that is the order of the UPDATEs, loads take no lock). Every use case follows it, dispatch
 * included, so two transactions can never wait for each other.
 */
export interface CallSessionRepository {
  // ---- Entity (write side): runs inside the caller's transaction `tx`
  findByUuid(tx: Tx, uuid: CallUuid): Promise<CallSession | null>;

  /**
   * Next call to dispatch: status QUEUED, BLOCK_CARD/FRAUD_REPORT first, then oldest queued_at
   * (spec rule #13), among the calls some active AVAILABLE agent may take: one who has not REJECTED it after
   * `rejectedSince` (the reject cooldown), so a call cooling down does not hold up the calls behind it.
   * Not locked (Oracle rejects FETCH FIRST + FOR UPDATE, ORA-02014): save()'s conditional UPDATE makes the
   * second of two dispatchers fail with a conflict instead.
   */
  findNextQueued(tx: Tx, cooldown: { rejectedSince: Date }): Promise<CallSession | null>;

  /** Calls RINGING since before `cutoff`, by their latest RINGING event (spec rule #11). */
  findRingingSince(tx: Tx, cutoff: Date): Promise<CallSession[]>;

  /**
   * QUEUED calls that waited too long (spec rule #12): BLOCK_CARD/FRAUD_REPORT since before `emergency`, every
   * other reason since before `standard`. queued_at is never reset by a reject or a ring timeout.
   */
  findQueuedSince(tx: Tx, cutoffs: { emergency: Date; standard: Date }): Promise<CallSession[]>;

  /**
   * Spec rule #1: a QUEUED/RINGING/ONGOING call for this customer (when given) or device. When both match,
   * the call that matches both is returned. The unique indexes ux_call_active_* are the real guard (ORA-00001).
   */
  findActiveCall(tx: Tx, by: { customerId: number | null; deviceId: string }): Promise<ActiveCallRef | null>;

  /** The RINGING or ONGOING call of an agent, if any (at most one: ux_call_active_agent). */
  findActiveByAgent(tx: Tx, agentId: number): Promise<CallSession | null>;

  /**
   * INSERT a new call, or UPDATE only the columns that changed (`call.changedColumns()`), conditional on the
   * loaded status, verification status and agent; then insert the pending events as CALL_EVENT rows, all in
   * `tx` (spec rule #14). Zero rows updated means another request got there first: 409 conflict.
   */
  save(tx: Tx, call: CallSession): Promise<void>;
  /** Sets the location columns of every call that ended before `cutoff` back to NULL. Returns how many. */
  clearLocationsEndedBefore(tx: Tx, cutoff: Date): Promise<number>;

  // ---- Read side for screens: own pooled connection, plain summaries, no transaction
  list(params: ListCallSessionsParams): Promise<Page<StaffCallSummary>>;
  listByCustomer(params: ListCustomerCallsParams): Promise<Page<StaffCallSummary>>;
  findSummaryByUuid(uuid: string): Promise<StaffCallSummary | null>;
  /** The caller's last shared position, or null. The only read of it: no summary carries it. */
  findLocation(callUuid: string): Promise<CallerLocation | null>;
  /** Audit trail of one call, oldest first. */
  listEvents(callId: number): Promise<CallEventView[]>;
  /** 1-based position among QUEUED calls, in dispatch order. Only meaningful while the call is QUEUED. */
  queuePosition(callId: number): Promise<number>;
  /** Every QUEUED call with its position, in dispatch order, in one query. */
  listQueuePositions(): Promise<{ uuid: string; position: number }[]>;
  /** ONGOING calls whose audio connected at least once (candidate_type is set), for restart recovery. */
  listOngoingWithMedia(): Promise<{ uuid: string; agentId: number }[]>;
  /** ONGOING calls held at or before `cutoff`, oldest hold first. Uses ix_call_status. */
  listHeldSince(cutoff: Date): Promise<{ uuid: string; agentId: number; heldAt: Date }[]>;
  /**
   * Whether the SFU is recording this call: the newest of its RECORDING_STARTED / RECORDING_STOPPED events decides.
   * `startedAt` is that RECORDING_STARTED time while active, otherwise null. Used when a socket rejoins.
   */
  findRecordingFlag(callUuid: string): Promise<{ active: boolean; startedAt: Date | null }>;
  /**
   * ONGOING calls whose caller gave consent at or before `consentBefore` but that have no RECORDING_STARTED event
   * yet (arming failed or never ran), oldest consent first, at most `limit`. For the re-arm sweep.
   */
  listUnarmedRecordings(params: { consentBefore: Date; limit: number }): Promise<string[]>;
  /** The call_uuid of a call id (primary key), for log lines that only have the id. null when unknown. */
  findUuidById(callId: number): Promise<string | null>;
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
  CANDIDATE_TYPE: string | null;
  HELD_AT: Date | null;
  LOCATION_LATITUDE: number | null;
  LOCATION_LONGITUDE: number | null;
  LOCATION_ACCURACY: number | null;
  LOCATION_CAPTURED_AT: Date | null;
  LOCATION_SHARED_AT: Date | null;
  FAILED_VERIFICATIONS: number;
};

type CustomerJoinColumns = {
  CUST_ID: number | null;
  CUST_CIF_NUMBER: string | null;
  CUST_WONDR_USER_ID: string | null;
  CUST_FULL_NAME: string | null;
  CUST_PHONE: string | null;
};

type StaffCallRow = CallSessionRow & CustomerJoinColumns;

type EventRow = { EVENT_TYPE: string; ACTOR_TYPE: string; ACTOR_ID: number | null; DETAIL: string | null; CREATED_AT: Date };

const COLUMNS = `cs.id, cs.call_uuid, cs.caller_type, cs.customer_id, cs.device_id, cs.guest_name, cs.guest_phone,
  cs.call_reason, cs.verification_status, cs.verified_by, cs.verified_at, cs.agent_id, cs.status, cs.queued_at,
  cs.answered_at, cs.ended_at, cs.duration_sec, cs.ended_by, cs.agent_notes, cs.candidate_type, cs.held_at,
  cs.location_latitude, cs.location_longitude, cs.location_accuracy, cs.location_captured_at, cs.location_shared_at`;

const CUSTOMER_COLUMNS = `c.id AS cust_id, c.cif_number AS cust_cif_number, c.wondr_user_id AS cust_wondr_user_id,
  c.full_name AS cust_full_name, c.phone AS cust_phone`;

// Spec rule #6: failed attempts are counted from CALL_EVENT, not stored on the session.
// Only use it on a handful of rows (CALL_EVENT.call_id has no index).
const FAILED_VERIFICATIONS = `(SELECT COUNT(*) FROM CALL_EVENT e
  WHERE e.call_id = cs.id AND e.event_type = 'VERIFICATION_FAILED') AS failed_verifications`;

const SELECT_ALL = `SELECT ${COLUMNS}, ${FAILED_VERIFICATIONS} FROM CALL_SESSION cs`;

/** Dispatch order (spec rule #13): emergencies first, then oldest; id breaks ties. */
const PRIORITY = (alias: string) => `CASE WHEN ${alias}.call_reason IN ('BLOCK_CARD', 'FRAUD_REPORT') THEN 0 ELSE 1 END`;

/** SQL column of every column save() may UPDATE (the Record type makes a new CallColumn a compile error here). */
const UPDATABLE: Record<CallColumn, string> = {
  customerId: "customer_id",
  guestName: "guest_name",
  guestPhone: "guest_phone",
  verificationStatus: "verification_status",
  verifiedBy: "verified_by",
  verifiedAt: "verified_at",
  agentId: "agent_id",
  status: "status",
  answeredAt: "answered_at",
  endedAt: "ended_at",
  durationSec: "duration_sec",
  endedBy: "ended_by",
  agentNotes: "agent_notes",
  candidateType: "candidate_type",
  heldAt: "held_at",
  locationLatitude: "location_latitude",
  locationLongitude: "location_longitude",
  locationAccuracy: "location_accuracy",
  locationCapturedAt: "location_captured_at",
  locationSharedAt: "location_shared_at",
};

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
      candidateType: row.CANDIDATE_TYPE as CandidateType | null,
      heldAt: row.HELD_AT,
      locationLatitude: row.LOCATION_LATITUDE,
      locationLongitude: row.LOCATION_LONGITUDE,
      locationAccuracy: row.LOCATION_ACCURACY,
      locationCapturedAt: row.LOCATION_CAPTURED_AT,
      locationSharedAt: row.LOCATION_SHARED_AT,
    },
    row.FAILED_VERIFICATIONS,
  );
}

function toStaffSummary(row: StaffCallRow): StaffCallSummary {
  const customer: CustomerSummary | null =
    row.CUST_ID === null
      ? null
      : {
          id: row.CUST_ID,
          cif: row.CUST_CIF_NUMBER!,
          wondrUserId: row.CUST_WONDR_USER_ID,
          fullName: row.CUST_FULL_NAME!,
          phone: row.CUST_PHONE,
        };
  return { ...toCallSessionSummary(toEntity(row)), customer };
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

    async findNextQueued(tx, { rejectedSince }) {
      // CALL_EVENT is read through ix_call_event_call (call_id, event_type).
      const { rows = [] } = await query<CallSessionRow>(
        `${SELECT_ALL}
          WHERE cs.status = 'QUEUED'
            AND EXISTS (
              SELECT 1 FROM AGENT a JOIN STAFF_USER u ON u.id = a.user_id
               WHERE u.is_active = 1 AND a.availability = 'AVAILABLE'
                 AND NOT EXISTS (SELECT 1 FROM CALL_EVENT e
                                  WHERE e.call_id = cs.id AND e.event_type = 'REJECTED'
                                    AND e.actor_id = a.user_id AND e.created_at > :rejectedSince))
          ORDER BY ${PRIORITY("cs")}, cs.queued_at, cs.id FETCH FIRST 1 ROW ONLY`,
        { rejectedSince },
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

    async findQueuedSince(tx, { emergency, standard }) {
      const { rows = [] } = await query<CallSessionRow>(
        `${SELECT_ALL}
          WHERE cs.status = 'QUEUED'
            AND ((cs.call_reason IN ('BLOCK_CARD', 'FRAUD_REPORT') AND cs.queued_at < :emergency)
              OR (cs.call_reason NOT IN ('BLOCK_CARD', 'FRAUD_REPORT') AND cs.queued_at < :standard))
          ORDER BY cs.queued_at, cs.id`,
        { emergency, standard },
        {},
        tx,
      );
      return rows.map(toEntity);
    },

    async findActiveCall(tx, { customerId, deviceId }) {
      const { rows = [] } = await query<{ CALL_UUID: string; CALLER_TYPE: string; CUSTOMER_ID: number | null; DEVICE_ID: string }>(
        `SELECT call_uuid, caller_type, customer_id, device_id FROM CALL_SESSION
          WHERE status IN ('QUEUED', 'RINGING', 'ONGOING')
            AND (device_id = :deviceId OR customer_id = :customerId)
          ORDER BY CASE WHEN device_id = :deviceId AND customer_id = :customerId THEN 0 ELSE 1 END, id
          FETCH FIRST 1 ROW ONLY`,
        { deviceId, customerId },
        {},
        tx,
      );
      const row = rows[0];
      return row ? { uuid: row.CALL_UUID, callerType: row.CALLER_TYPE as CallerType, customerId: row.CUSTOMER_ID, deviceId: row.DEVICE_ID } : null;
    },

    async findActiveByAgent(tx, agentId) {
      const { rows = [] } = await query<CallSessionRow>(
        `${SELECT_ALL} WHERE cs.agent_id = :agentId AND cs.status IN ('RINGING', 'ONGOING') FETCH FIRST 1 ROW ONLY`,
        { agentId },
        {},
        tx,
      );
      return rows[0] ? toEntity(rows[0]) : null;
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
             duration_sec, ended_by, agent_notes, candidate_type, held_at)
           VALUES (:uuid, :callerType, :customerId, :deviceId, :guestName, :guestPhone, :callReason,
             :verificationStatus, :verifiedBy, :verifiedAt, :agentId, :status, :queuedAt, :answeredAt, :endedAt,
             :durationSec, :endedBy, :agentNotes, :candidateType, :heldAt)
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
            candidateType: s.candidateType,
            heldAt: s.heldAt,
            id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
          },
          {},
          tx,
        );
        id = result.outBinds!.id[0]!;
      } else {
        // Conditional on what was loaded: another request that changed the call first wins (409 here).
        // Only the changed columns are SET, so a media event does not overwrite notes written meanwhile.
        // With nothing to change (e.g. only CARD_BLOCKED events) it still runs, `status = status`, so the
        // condition is checked and the row lock serialises the writers.
        // call_uuid, caller_type, device_id, call_reason and queued_at never change, so they are not updated.
        id = s.id!;
        const changed = call.changedColumns();
        const sets = changed.map((column) => `${UPDATABLE[column]} = :set_${column}`);
        const binds: Record<string, unknown> = {
          id,
          loadedStatus: loaded.status,
          loadedVerification: loaded.verificationStatus,
          loadedAgent: loaded.agentId,
          loadedHeldAt: loaded.heldAt,
        };
        for (const column of changed) binds[`set_${column}`] = s[column];
        // LOCATION_SHARED is for the first share only: of two that race, the second must lose and reload.
        const firstShare = events.some((event) => event.type === "LOCATION_SHARED") ? " AND location_shared_at IS NULL" : "";
        const result = await query(
          `UPDATE CALL_SESSION
              SET ${sets.length > 0 ? sets.join(", ") : "status = status"}
            WHERE id = :id AND status = :loadedStatus AND verification_status = :loadedVerification
              AND (agent_id = :loadedAgent OR (agent_id IS NULL AND :loadedAgent IS NULL))
              AND (held_at = :loadedHeldAt OR (held_at IS NULL AND :loadedHeldAt IS NULL))${firstShare}`,
          binds as oracledb.BindParameters,
          {},
          tx,
        );
        if (result.rowsAffected === 0) throw conflict("The call was changed by another request; reload it and try again");
      }

      for (const event of events) await insertEvent(tx, id, event);
      call.markSaved(id);
    },

    async list({ q, status, page, pageSize }) {
      // Page first, then join CUSTOMER and count failed verifications only for that page's rows.
      const { rows = [] } = await query<StaffCallRow & { TOTAL: number }>(
        `SELECT p.*,
                ${CUSTOMER_COLUMNS},
                (SELECT COUNT(*) FROM CALL_EVENT e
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
           LEFT JOIN CUSTOMER c ON c.id = p.customer_id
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
      return { items: rows.map(toStaffSummary), page, pageSize, total: rows[0]?.TOTAL ?? 0 };
    },

    async listByCustomer({ customerId, from, to, page, pageSize }) {
      const { rows = [] } = await query<StaffCallRow & { TOTAL: number }>(
        `SELECT p.*,
                ${CUSTOMER_COLUMNS},
                (SELECT COUNT(*) FROM CALL_EVENT e
                  WHERE e.call_id = p.id AND e.event_type = 'VERIFICATION_FAILED') AS failed_verifications
           FROM (SELECT ${COLUMNS}, COUNT(*) OVER () AS total
                   FROM CALL_SESSION cs
                  WHERE cs.customer_id = :customerId
                    AND (:fromDate IS NULL OR cs.queued_at >= :fromDate)
                    AND (:toDate IS NULL OR cs.queued_at < :toDate)
                  ORDER BY cs.queued_at DESC, cs.id DESC
                 OFFSET :offset ROWS FETCH NEXT :pageSize ROWS ONLY) p
           LEFT JOIN CUSTOMER c ON c.id = p.customer_id
          ORDER BY p.queued_at DESC, p.id DESC`,
        {
          customerId,
          fromDate: from,
          toDate: to,
          offset: (page - 1) * pageSize,
          pageSize,
        },
      );
      return { items: rows.map(toStaffSummary), page, pageSize, total: rows[0]?.TOTAL ?? 0 };
    },

    async findSummaryByUuid(uuid) {
      const { rows = [] } = await query<StaffCallRow>(
        `SELECT ${COLUMNS}, ${CUSTOMER_COLUMNS}, ${FAILED_VERIFICATIONS}
           FROM CALL_SESSION cs
           LEFT JOIN CUSTOMER c ON c.id = cs.customer_id
          WHERE cs.call_uuid = :uuid`,
        { uuid },
      );
      return rows[0] ? toStaffSummary(rows[0]) : null;
    },

    async findLocation(callUuid) {
      const { rows = [] } = await query<{
        LOCATION_LATITUDE: number;
        LOCATION_LONGITUDE: number;
        LOCATION_ACCURACY: number | null;
        LOCATION_CAPTURED_AT: Date;
        LOCATION_SHARED_AT: Date;
      }>(
        `SELECT location_latitude, location_longitude, location_accuracy, location_captured_at, location_shared_at
           FROM CALL_SESSION
          WHERE call_uuid = :callUuid AND location_shared_at IS NOT NULL`,
        { callUuid },
      );
      const row = rows[0];
      return row
        ? {
            latitude: row.LOCATION_LATITUDE,
            longitude: row.LOCATION_LONGITUDE,
            accuracy: row.LOCATION_ACCURACY,
            capturedAt: row.LOCATION_CAPTURED_AT,
            sharedAt: row.LOCATION_SHARED_AT,
          }
        : null;
    },

    async clearLocationsEndedBefore(tx, cutoff) {
      // location_shared_at IS NOT NULL keeps the scan on ix_call_location_shared, which holds only those calls.
      const result = await query(
        `UPDATE CALL_SESSION
            SET location_latitude = NULL, location_longitude = NULL, location_accuracy = NULL,
                location_captured_at = NULL, location_shared_at = NULL
          WHERE location_shared_at IS NOT NULL AND ended_at < :cutoff`,
        { cutoff },
        {},
        tx,
      );
      return result.rowsAffected ?? 0;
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

    async findRecordingFlag(callUuid) {
      const { rows = [] } = await query<{ EVENT_TYPE: string; CREATED_AT: Date }>(
        `SELECT e.event_type, e.created_at
           FROM CALL_EVENT e JOIN CALL_SESSION cs ON cs.id = e.call_id
          WHERE cs.call_uuid = :callUuid AND e.event_type IN ('RECORDING_STARTED', 'RECORDING_STOPPED')
          ORDER BY e.created_at DESC, e.id DESC FETCH FIRST 1 ROW ONLY`,
        { callUuid },
      );
      const latest = rows[0];
      return latest?.EVENT_TYPE === "RECORDING_STARTED" ? { active: true, startedAt: latest.CREATED_AT } : { active: false, startedAt: null };
    },

    async listUnarmedRecordings({ consentBefore, limit }) {
      // Few rows: ONGOING calls only (ix_call_status), each probed once for its RECORDING_STARTED event.
      const { rows = [] } = await query<{ CALL_UUID: string }>(
        `SELECT cs.call_uuid
           FROM CALL_SESSION cs
           JOIN RECORDING_CONSENT rc ON rc.call_id = cs.id
          WHERE cs.status = 'ONGOING' AND rc.decision = 'GIVEN' AND rc.created_at <= :consentBefore
            AND NOT EXISTS (SELECT 1 FROM CALL_EVENT e WHERE e.call_id = cs.id AND e.event_type = 'RECORDING_STARTED')
          ORDER BY rc.created_at, cs.id
          FETCH FIRST :limit ROWS ONLY`,
        { consentBefore, limit },
      );
      return rows.map((r) => r.CALL_UUID);
    },

    async findUuidById(callId) {
      const { rows = [] } = await query<{ CALL_UUID: string }>(`SELECT call_uuid FROM CALL_SESSION WHERE id = :callId`, { callId });
      return rows[0]?.CALL_UUID ?? null;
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

    async listQueuePositions() {
      const { rows = [] } = await query<{ CALL_UUID: string; POSITION: number }>(
        `SELECT cs.call_uuid, ROW_NUMBER() OVER (ORDER BY ${PRIORITY("cs")}, cs.queued_at, cs.id) AS position
           FROM CALL_SESSION cs
          WHERE cs.status = 'QUEUED'
          ORDER BY position`,
      );
      return rows.map((r) => ({ uuid: r.CALL_UUID, position: r.POSITION }));
    },

    async listOngoingWithMedia() {
      const { rows = [] } = await query<{ CALL_UUID: string; AGENT_ID: number }>(
        `SELECT call_uuid, agent_id FROM CALL_SESSION WHERE status = 'ONGOING' AND candidate_type IS NOT NULL ORDER BY id`,
      );
      return rows.map((r) => ({ uuid: r.CALL_UUID, agentId: r.AGENT_ID }));
    },

    async listHeldSince(cutoff) {
      const { rows = [] } = await query<{ CALL_UUID: string; AGENT_ID: number; HELD_AT: Date }>(
        `SELECT call_uuid, agent_id, held_at
           FROM CALL_SESSION
          WHERE status = 'ONGOING' AND held_at IS NOT NULL AND held_at <= :cutoff
          ORDER BY held_at, id`,
        { cutoff },
      );
      return rows.map((r) => ({ uuid: r.CALL_UUID, agentId: r.AGENT_ID, heldAt: r.HELD_AT }));
    },

  };
  return Object.freeze(db);
}
