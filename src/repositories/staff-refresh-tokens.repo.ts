import oracledb from "oracledb";
import type { Query, Tx } from "./types";

export type StaffRefreshTokenRecord = {
  id: number;
  staffId: number;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  replacedBy: number | null;
  createdAt: Date;
};

export type CreateStaffRefreshTokenInput = {
  staffId: number;
  tokenHash: string;
  expiresAt: Date;
  createdAt: Date;
};

/**
 * Stateful refresh tokens for staff sessions (`STAFF_REFRESH_TOKEN`, V7).
 * Raw opaque tokens never reach this layer — only lowercase 64-char SHA-256 digests (`tokenHash`).
 */
export interface StaffRefreshTokenRepository {
  /** Inserts a new active refresh token row and returns its generated `id`. */
  create(tx: Tx, input: CreateStaffRefreshTokenInput): Promise<number>;
  /** Reads and locks (`FOR UPDATE OF revoked_at`) the refresh token row matching `tokenHash`, or null. */
  findByHashForUpdate(tx: Tx, tokenHash: string): Promise<StaffRefreshTokenRecord | null>;
  /** Marks an active refresh token revoked and links it to `replacedBy`. False if it was already revoked. */
  markRotated(tx: Tx, input: { id: number; replacedBy: number; revokedAt: Date }): Promise<boolean>;
  /** Revokes a refresh token by hash if present (`POST /api/auth/staff/logout`). True when a row matched. */
  revokeByHash(tx: Tx, input: { tokenHash: string; revokedAt: Date }): Promise<boolean>;
  /** Revokes every currently active refresh token belonging to `staffId` (theft reuse, deactivation, password reset). */
  revokeAllForStaff(tx: Tx, input: { staffId: number; revokedAt: Date }): Promise<number>;
  /**
   * Deletes at most `limit` rows that no longer matter: revoked (rotated or logged out) before `before`, or
   * expired before `before`. A row younger than that is kept so a replayed rotated token is still caught as
   * theft. Rows pointing at a deleted row keep working (`replaced_by` is set null). Returns the rows deleted.
   */
  purgeStale(tx: Tx, input: { before: Date; limit: number }): Promise<number>;
}

type RefreshTokenRow = {
  ID: number;
  STAFF_ID: number;
  TOKEN_HASH: string;
  EXPIRES_AT: Date;
  REVOKED_AT: Date | null;
  REPLACED_BY: number | null;
  CREATED_AT: Date;
};

function toRecord(row: RefreshTokenRow): StaffRefreshTokenRecord {
  return {
    id: row.ID,
    staffId: row.STAFF_ID,
    tokenHash: row.TOKEN_HASH,
    expiresAt: row.EXPIRES_AT,
    revokedAt: row.REVOKED_AT,
    replacedBy: row.REPLACED_BY,
    createdAt: row.CREATED_AT,
  };
}

export function makeStaffRefreshTokenRepository({ query }: { query: Query }): StaffRefreshTokenRepository {
  const repository: StaffRefreshTokenRepository = {
    async create(tx, { staffId, tokenHash, expiresAt, createdAt }) {
      const result = await query<{ id: number[] }>(
        `INSERT INTO STAFF_REFRESH_TOKEN (staff_id, token_hash, expires_at, created_at)
         VALUES (:staffId, :tokenHash, :expiresAt, :createdAt)
         RETURNING id INTO :id`,
        {
          staffId,
          tokenHash,
          expiresAt,
          createdAt,
          id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        },
        {},
        tx,
      );
      return result.outBinds!.id[0]!;
    },

    async findByHashForUpdate(tx, tokenHash) {
      const { rows = [] } = await query<RefreshTokenRow>(
        `SELECT id, staff_id, token_hash, expires_at, revoked_at, replaced_by, created_at
           FROM STAFF_REFRESH_TOKEN
          WHERE token_hash = :tokenHash
            FOR UPDATE OF revoked_at`,
        { tokenHash },
        {},
        tx,
      );
      return rows[0] ? toRecord(rows[0]) : null;
    },

    async markRotated(tx, { id, replacedBy, revokedAt }) {
      const result = await query(
        `UPDATE STAFF_REFRESH_TOKEN
            SET revoked_at = :revokedAt,
                replaced_by = :replacedBy
          WHERE id = :id
            AND revoked_at IS NULL`,
        { id, replacedBy, revokedAt },
        {},
        tx,
      );
      return (result.rowsAffected ?? 0) > 0;
    },

    async revokeByHash(tx, { tokenHash, revokedAt }) {
      const result = await query(
        `UPDATE STAFF_REFRESH_TOKEN
            SET revoked_at = NVL(revoked_at, :revokedAt)
          WHERE token_hash = :tokenHash`,
        { tokenHash, revokedAt },
        {},
        tx,
      );
      return (result.rowsAffected ?? 0) > 0;
    },

    async revokeAllForStaff(tx, { staffId, revokedAt }) {
      const result = await query(
        `UPDATE STAFF_REFRESH_TOKEN
            SET revoked_at = :revokedAt
          WHERE staff_id = :staffId
            AND revoked_at IS NULL`,
        { staffId, revokedAt },
        {},
        tx,
      );
      return result.rowsAffected ?? 0;
    },

    async purgeStale(tx, { before, limit }) {
      const result = await query(
        `DELETE FROM STAFF_REFRESH_TOKEN
          WHERE (   (revoked_at IS NOT NULL AND revoked_at < :before)
                 OR expires_at < :before)
            AND ROWNUM <= :limit`,
        { before, limit },
        {},
        tx,
      );
      return result.rowsAffected ?? 0;
    },
  };
  return Object.freeze(repository);
}
