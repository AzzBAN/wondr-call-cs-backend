import oracledb from "oracledb";
import type { ConsentDecision } from "../entities/call/call-session.entity";
import type { ConsentText, RecordingConsent } from "../entities/consent/recording-consent.entity";
import { conflict } from "../shared/app-error";
import type { Query, Tx } from "./types";

/** Everything use cases can do with CONSENT_TEXT and RECORDING_CONSENT. Both tables are append-only. */
export interface RecordingConsentRepository {
  // ---- write side: runs inside the caller's transaction `tx`
  /** The decision already stored for this call, if any (uq_rconsent_call allows one). */
  findDecisionByCall(tx: Tx, callId: number): Promise<ConsentDecision | null>;
  /** A text by its version. null when no such version exists. */
  findTextByVersion(tx: Tx, version: string): Promise<ConsentText | null>;
  /** INSERT. A second consent for the call, or a reused nonce, is a 409 (ORA-00001 on uq_rconsent_*). */
  save(tx: Tx, consent: RecordingConsent): Promise<void>;

  /**
   * The call's consent row when the caller said GIVEN, else null (declined or never asked).
   * Pass `tx` null to read on its own pooled connection.
   */
  findGivenConsent(tx: Tx | null, callId: number): Promise<{ id: number; decision: "GIVEN" } | null>;

  // ---- read side: own pooled connection, no transaction
  findDecisionByCallId(callId: number): Promise<ConsentDecision | null>;
  /** What the caller was shown and when they answered: the proof next to a recording. null when never asked. */
  findConsentProof(callId: number): Promise<ConsentProof | null>;
  /** The text to show now: the newest version whose effective_from is not in the future. */
  findCurrentText(now: Date): Promise<ConsentText | null>;
}

/** The stored decision with the text it was given for (RECORDING_CONSENT row, read side). */
export type ConsentProof = { id: number; decision: ConsentDecision; textVersion: string; textHash: string; decidedAt: Date };

type TextRow = { VERSION: string; TEXT_BODY: string; TEXT_HASH: string; EFFECTIVE_FROM: Date };

const toText = (row: TextRow): ConsentText => ({
  version: row.VERSION,
  textBody: row.TEXT_BODY,
  // CHAR(64) pads nothing for a 64-char digest, but compare lowercase anyway: hashes are stored lowercase hex.
  textHash: row.TEXT_HASH.trim().toLowerCase(),
  effectiveFrom: row.EFFECTIVE_FROM,
});

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: unknown; errorNum?: unknown } | null;
  return e?.code === "ORA-00001" || e?.errorNum === 1;
}

export function makeRecordingConsentRepository({ query }: { query: Query }): RecordingConsentRepository {
  const repository: RecordingConsentRepository = {
    async findDecisionByCall(tx, callId) {
      const { rows = [] } = await query<{ DECISION: string }>(`SELECT decision FROM RECORDING_CONSENT WHERE call_id = :callId`, { callId }, {}, tx);
      return (rows[0]?.DECISION as ConsentDecision | undefined) ?? null;
    },

    async findTextByVersion(tx, version) {
      const { rows = [] } = await query<TextRow>(`SELECT version, text_body, text_hash, effective_from FROM CONSENT_TEXT WHERE version = :version`, { version }, {}, tx);
      return rows[0] ? toText(rows[0]) : null;
    },

    async save(tx, consent) {
      const s = consent.snapshot();
      try {
        const result = await query<{ id: number[] }>(
          `INSERT INTO RECORDING_CONSENT (call_id, text_version, text_hash, decision, verification_status, device_info, client_ip, nonce, created_at)
           VALUES (:callId, :textVersion, :textHash, :decision, :verificationStatus, :deviceInfo, :clientIp, :nonce, :createdAt)
           RETURNING id INTO :id`,
          {
            callId: s.callId,
            textVersion: s.textVersion,
            textHash: s.textHash,
            decision: s.decision,
            verificationStatus: s.verificationStatus,
            deviceInfo: s.deviceInfo,
            clientIp: s.clientIp,
            nonce: s.nonce,
            createdAt: s.createdAt,
            id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
          },
          {},
          tx,
        );
        consent.markSaved(result.outBinds!.id[0]!);
      } catch (err) {
        if (isUniqueViolation(err)) throw conflict("Recording consent was already answered for this call");
        throw err;
      }
    },

    async findGivenConsent(tx, callId) {
      const { rows = [] } = await query<{ ID: number }>(
        `SELECT id FROM RECORDING_CONSENT WHERE call_id = :callId AND decision = 'GIVEN'`,
        { callId },
        {},
        tx ?? undefined,
      );
      return rows[0] ? { id: rows[0].ID, decision: "GIVEN" } : null;
    },

    async findDecisionByCallId(callId) {
      const { rows = [] } = await query<{ DECISION: string }>(`SELECT decision FROM RECORDING_CONSENT WHERE call_id = :callId`, { callId });
      return (rows[0]?.DECISION as ConsentDecision | undefined) ?? null;
    },

    async findConsentProof(callId) {
      const { rows = [] } = await query<{ ID: number; DECISION: string; TEXT_VERSION: string; TEXT_HASH: string; CREATED_AT: Date }>(
        `SELECT id, decision, text_version, text_hash, created_at FROM RECORDING_CONSENT WHERE call_id = :callId`,
        { callId },
      );
      const row = rows[0];
      if (!row) return null;
      return {
        id: row.ID,
        decision: row.DECISION as ConsentDecision,
        textVersion: row.TEXT_VERSION,
        textHash: row.TEXT_HASH.trim().toLowerCase(), // CHAR(64)
        decidedAt: row.CREATED_AT,
      };
    },

    async findCurrentText(now) {
      const { rows = [] } = await query<TextRow>(
        `SELECT version, text_body, text_hash, effective_from FROM CONSENT_TEXT
          WHERE effective_from <= :now
          ORDER BY effective_from DESC, created_at DESC
          FETCH FIRST 1 ROW ONLY`,
        { now },
      );
      return rows[0] ? toText(rows[0]) : null;
    },
  };
  return Object.freeze(repository);
}
