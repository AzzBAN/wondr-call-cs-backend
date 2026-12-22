import type {
  CreateStaffRefreshTokenInput,
  StaffRefreshTokenRecord,
  StaffRefreshTokenRepository,
} from "../../src/repositories/staff-refresh-tokens.repo";
import type { Tx } from "../../src/repositories/types";

/** In-memory stand-in for STAFF_REFRESH_TOKEN with unique token_hash, replaced_by check, and transaction rollback undo. */
export class FakeStaffRefreshTokenRepository implements StaffRefreshTokenRepository {
  rows = new Map<number, StaffRefreshTokenRecord>();
  nextId = 1;
  undo: (() => void)[] = [];

  async create(_tx: Tx, { staffId, tokenHash, expiresAt, createdAt }: CreateStaffRefreshTokenInput): Promise<number> {
    if (!/^[0-9a-f]{64}$/.test(tokenHash)) {
      throw new Error(`ck_staff_rt_token_hash violated: ${tokenHash}`);
    }
    if ([...this.rows.values()].some((r) => r.tokenHash === tokenHash)) {
      throw Object.assign(new Error("ORA-00001: unique constraint (UQ_STAFF_RT_TOKEN_HASH) violated"), { errorNum: 1, code: "ORA-00001" });
    }
    const id = this.nextId++;
    this.rows.set(id, {
      id,
      staffId,
      tokenHash,
      expiresAt,
      revokedAt: null,
      replacedBy: null,
      createdAt,
    });
    this.undo.push(() => {
      this.rows.delete(id);
    });
    return id;
  }

  async findByHashForUpdate(_tx: Tx, tokenHash: string): Promise<StaffRefreshTokenRecord | null> {
    const found = [...this.rows.values()].find((r) => r.tokenHash === tokenHash);
    return found ? { ...found } : null;
  }

  async markRotated(_tx: Tx, { id, replacedBy, revokedAt }: { id: number; replacedBy: number; revokedAt: Date }): Promise<boolean> {
    const row = this.rows.get(id);
    if (!row || row.revokedAt !== null) return false;
    if (!this.rows.has(replacedBy)) {
      throw new Error(`fk_staff_rt_replaced_by violated: ${replacedBy}`);
    }
    const before = { ...row };
    this.rows.set(id, { ...row, revokedAt, replacedBy });
    this.undo.push(() => {
      this.rows.set(id, before);
    });
    return true;
  }

  async revokeByHash(_tx: Tx, { tokenHash, revokedAt }: { tokenHash: string; revokedAt: Date }): Promise<boolean> {
    const row = [...this.rows.values()].find((r) => r.tokenHash === tokenHash);
    if (!row) return false;
    if (row.revokedAt === null) {
      const before = { ...row };
      this.rows.set(row.id, { ...row, revokedAt });
      this.undo.push(() => {
        this.rows.set(row.id, before);
      });
    }
    return true;
  }

  async revokeAllForStaff(_tx: Tx, { staffId, revokedAt }: { staffId: number; revokedAt: Date }): Promise<number> {
    const snapshots: StaffRefreshTokenRecord[] = [];
    for (const row of this.rows.values()) {
      if (row.staffId === staffId && row.revokedAt === null) {
        snapshots.push({ ...row });
        this.rows.set(row.id, { ...row, revokedAt });
      }
    }
    if (snapshots.length > 0) {
      this.undo.push(() => {
        for (const s of snapshots) this.rows.set(s.id, s);
      });
    }
    return snapshots.length;
  }

  async purgeStale(_tx: Tx, { before, limit }: { before: Date; limit: number }): Promise<number> {
    const stale = [...this.rows.values()]
      .filter((r) => (r.revokedAt !== null && r.revokedAt < before) || r.expiresAt < before)
      .slice(0, limit);
    for (const row of stale) {
      this.rows.delete(row.id);
      // ON DELETE SET NULL on replaced_by
      for (const other of this.rows.values()) {
        if (other.replacedBy === row.id) this.rows.set(other.id, { ...other, replacedBy: null });
      }
    }
    if (stale.length > 0) {
      this.undo.push(() => {
        for (const r of stale) this.rows.set(r.id, r);
      });
    }
    return stale.length;
  }
}
