import type { CallReason, VerificationStatus } from "../entities/call/call-session.entity";
import { CallRecording, type RecordingAccessAction, type RecordingAccessEntry, type RecordingAccessView, type RecordingMimeType, type RecordingSummary } from "../entities/recording/call-recording.entity";
import { conflict } from "../shared/app-error";
import type { Page } from "../shared/page";
import type { Query, Tx } from "./types";

export type ListRecordingsParams = {
  /** started_at >= from, started_at < to. */
  from: Date | null;
  to: Date | null;
  agentId: number | null;
  /** false (default for screens): hide recordings whose object was already purged. */
  includePurged: boolean;
  page: number;
  pageSize: number;
};

/** Everything use cases can do with CALL_RECORDING and RECORDING_ACCESS. */
export interface CallRecordingRepository {
  // ---- write side: runs inside the caller's transaction `tx`
  /**
   * A new recording is INSERTed (a second one for the call is a 409: pk_call_recording). A stored one only gets
   * `purged_at` written, and only while it is still NULL (zero rows = 409).
   */
  save(tx: Tx, recording: CallRecording): Promise<void>;
  findByCallId(tx: Tx, callId: number): Promise<CallRecording | null>;
  /** Appends an access audit row. false when that (token, action) pair was already logged (uq_racc_token_action). */
  appendAccess(tx: Tx, access: RecordingAccessEntry): Promise<boolean>;
  /**
   * Up to `limit` recordings past retention that are not purged yet, locked with SKIP LOCKED so two backend
   * instances never purge the same row.
   */
  findExpired(tx: Tx, now: Date, limit: number): Promise<CallRecording[]>;

  // ---- read side: own pooled connection, no transaction
  findSummaryByCallUuid(uuid: string): Promise<RecordingSummary | null>;
  /** Newest first, through ix_rec_started. */
  list(params: ListRecordingsParams): Promise<Page<RecordingSummary>>;
  /** The access trail of one recording, newest first. */
  listAccess(callUuid: string, page: { page: number; pageSize: number }): Promise<Page<RecordingAccessView>>;
}

type RecordingRow = {
  CALL_ID: number;
  CONSENT_ID: number;
  STORAGE_PATH: string;
  CHECKSUM: string;
  MIME_TYPE: string;
  SIZE_BYTES: number;
  DURATION_SEC: number;
  STARTED_AT: Date;
  STOPPED_AT: Date;
  RETAIN_UNTIL: Date;
  PURGED_AT: Date | null;
  CREATED_AT: Date;
};

type SummaryRow = {
  CALL_ID: number;
  CALL_UUID: string;
  AGENT_ID: number | null;
  AGENT_NAME: string | null;
  CALL_REASON: string;
  VERIFICATION_STATUS: string;
  TEXT_VERSION: string;
  MIME_TYPE: string;
  SIZE_BYTES: number;
  DURATION_SEC: number;
  STARTED_AT: Date;
  STOPPED_AT: Date;
  RETAIN_UNTIL: Date;
  PURGED_AT: Date | null;
  TOTAL?: number;
};

type AccessRow = {
  STAFF_ID: number;
  STAFF_NAME: string;
  ACTION: string;
  CLIENT_IP: string | null;
  USER_AGENT: string | null;
  CREATED_AT: Date;
  TOTAL: number;
};

const RECORDING_COLUMNS = `r.call_id, r.consent_id, r.storage_path, r.checksum, r.mime_type, r.size_bytes, r.duration_sec,
  r.started_at, r.stopped_at, r.retain_until, r.purged_at, r.created_at`;

const SUMMARY_COLUMNS = `r.call_id, cs.call_uuid, cs.agent_id, u.full_name AS agent_name, cs.call_reason, cs.verification_status, c.text_version, r.mime_type, r.size_bytes,
  r.duration_sec, r.started_at, r.stopped_at, r.retain_until, r.purged_at`;
const SUMMARY_FROM = `FROM CALL_RECORDING r
  JOIN CALL_SESSION cs ON cs.id = r.call_id
  JOIN RECORDING_CONSENT c ON c.id = r.consent_id
  LEFT JOIN STAFF_USER u ON u.id = cs.agent_id`;

function toEntity(row: RecordingRow): CallRecording {
  return CallRecording.restore({
    callId: row.CALL_ID,
    consentId: row.CONSENT_ID,
    storagePath: row.STORAGE_PATH,
    checksum: row.CHECKSUM.trim().toLowerCase(), // CHAR(64)
    mimeType: row.MIME_TYPE as RecordingMimeType,
    sizeBytes: row.SIZE_BYTES,
    durationSec: row.DURATION_SEC,
    startedAt: row.STARTED_AT,
    stoppedAt: row.STOPPED_AT,
    retainUntil: row.RETAIN_UNTIL,
    purgedAt: row.PURGED_AT,
    createdAt: row.CREATED_AT,
  });
}

const toSummary = (row: SummaryRow): RecordingSummary => ({
  callId: row.CALL_ID,
  callUuid: row.CALL_UUID,
  agentId: row.AGENT_ID,
  agentName: row.AGENT_NAME,
  callReason: row.CALL_REASON as CallReason,
  verificationStatus: row.VERIFICATION_STATUS as VerificationStatus,
  consentTextVersion: row.TEXT_VERSION,
  mimeType: row.MIME_TYPE as RecordingMimeType,
  sizeBytes: row.SIZE_BYTES,
  durationSec: row.DURATION_SEC,
  startedAt: row.STARTED_AT,
  stoppedAt: row.STOPPED_AT,
  retainUntil: row.RETAIN_UNTIL,
  purgedAt: row.PURGED_AT,
});

function isUniqueViolation(err: unknown, constraint?: string): boolean {
  const e = err as { code?: unknown; errorNum?: unknown; message?: unknown } | null;
  const unique = e?.code === "ORA-00001" || e?.errorNum === 1;
  return unique && (constraint === undefined || String(e?.message ?? "").toUpperCase().includes(constraint.toUpperCase()));
}

export function makeCallRecordingRepository({ query }: { query: Query }): CallRecordingRepository {
  const repository: CallRecordingRepository = {
    async save(tx, recording) {
      const s = recording.snapshot();
      if (s.createdAt === null) {
        try {
          await query(
            `INSERT INTO CALL_RECORDING (call_id, consent_id, storage_path, checksum, mime_type, size_bytes, duration_sec, started_at, stopped_at, retain_until)
             VALUES (:callId, :consentId, :storagePath, :checksum, :mimeType, :sizeBytes, :durationSec, :startedAt, :stoppedAt, :retainUntil)`,
            {
              callId: s.callId,
              consentId: s.consentId,
              storagePath: s.storagePath,
              checksum: s.checksum,
              mimeType: s.mimeType,
              sizeBytes: s.sizeBytes,
              durationSec: s.durationSec,
              startedAt: s.startedAt,
              stoppedAt: s.stoppedAt,
              retainUntil: s.retainUntil,
            },
            {},
            tx,
          );
        } catch (err) {
          if (isUniqueViolation(err)) throw conflict("This call already has a recording");
          throw err;
        }
        return;
      }
      // Only purged_at ever changes after the INSERT; the condition makes a second purge a 409 instead of a lost write.
      const result = await query(
        `UPDATE CALL_RECORDING SET purged_at = :purgedAt WHERE call_id = :callId AND purged_at IS NULL`,
        { purgedAt: s.purgedAt, callId: s.callId },
        {},
        tx,
      );
      if (result.rowsAffected === 0) throw conflict("The recording was changed by another request");
    },

    async findByCallId(tx, callId) {
      const { rows = [] } = await query<RecordingRow>(`SELECT ${RECORDING_COLUMNS} FROM CALL_RECORDING r WHERE r.call_id = :callId`, { callId }, {}, tx);
      return rows[0] ? toEntity(rows[0]) : null;
    },

    async appendAccess(tx, access) {
      try {
        await query(
          `INSERT INTO RECORDING_ACCESS (call_id, staff_id, action, token_id, client_ip, user_agent, created_at)
           VALUES (:callId, :staffId, :action, :tokenId, :clientIp, :userAgent, :createdAt)`,
          {
            callId: access.callId,
            staffId: access.staffId,
            action: access.action,
            tokenId: access.tokenId,
            clientIp: access.clientIp?.slice(0, 45) ?? null,
            userAgent: access.userAgent?.slice(0, 200) ?? null,
            createdAt: access.at,
          },
          {},
          tx,
        );
        return true;
      } catch (err) {
        // The same token streamed again: already logged. Any other unique violation is not ours to swallow.
        if (isUniqueViolation(err, "UQ_RACC_TOKEN_ACTION")) return false;
        throw err;
      }
    },

    async findExpired(tx, now, limit) {
      // FETCH FIRST cannot be combined with FOR UPDATE (ORA-02014), so ROWNUM limits the rows that get locked.
      const { rows = [] } = await query<RecordingRow>(
        `SELECT ${RECORDING_COLUMNS} FROM CALL_RECORDING r
          WHERE r.purged_at IS NULL AND r.retain_until <= :now AND ROWNUM <= :limit
            FOR UPDATE SKIP LOCKED`,
        { now, limit },
        {},
        tx,
      );
      return rows.map(toEntity);
    },

    async findSummaryByCallUuid(uuid) {
      const { rows = [] } = await query<SummaryRow>(`SELECT ${SUMMARY_COLUMNS} ${SUMMARY_FROM} WHERE cs.call_uuid = :uuid`, { uuid });
      return rows[0] ? toSummary(rows[0]) : null;
    },

    async list({ from, to, agentId, includePurged, page, pageSize }) {
      const where: string[] = [];
      const binds: Record<string, unknown> = { offset: (page - 1) * pageSize, pageSize };
      if (from) {
        where.push("r.started_at >= :fromAt");
        binds.fromAt = from;
      }
      if (to) {
        where.push("r.started_at < :toAt");
        binds.toAt = to;
      }
      if (agentId !== null) {
        where.push("cs.agent_id = :agentId");
        binds.agentId = agentId;
      }
      if (!includePurged) where.push("r.purged_at IS NULL");
      const { rows = [] } = await query<SummaryRow>(
        `SELECT ${SUMMARY_COLUMNS}, COUNT(*) OVER () AS total
           ${SUMMARY_FROM}
          ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
          ORDER BY r.started_at DESC, r.call_id DESC
         OFFSET :offset ROWS FETCH NEXT :pageSize ROWS ONLY`,
        binds as never,
      );
      return { items: rows.map(toSummary), page, pageSize, total: rows[0]?.TOTAL ?? 0 };
    },

    async listAccess(callUuid, { page, pageSize }) {
      const { rows = [] } = await query<AccessRow>(
        `SELECT a.staff_id, u.full_name AS staff_name, a.action, a.client_ip, a.user_agent, a.created_at, COUNT(*) OVER () AS total
           FROM RECORDING_ACCESS a
           JOIN CALL_SESSION cs ON cs.id = a.call_id
           JOIN STAFF_USER u ON u.id = a.staff_id
          WHERE cs.call_uuid = :callUuid
          ORDER BY a.created_at DESC, a.id DESC
         OFFSET :offset ROWS FETCH NEXT :pageSize ROWS ONLY`,
        { callUuid, offset: (page - 1) * pageSize, pageSize },
      );
      return {
        items: rows.map((r) => ({
          staffId: r.STAFF_ID,
          staffName: r.STAFF_NAME,
          action: r.ACTION as RecordingAccessAction,
          clientIp: r.CLIENT_IP,
          userAgent: r.USER_AGENT,
          occurredAt: r.CREATED_AT,
        })),
        page,
        pageSize,
        total: rows[0]?.TOTAL ?? 0,
      };
    },
  };
  return Object.freeze(repository);
}
