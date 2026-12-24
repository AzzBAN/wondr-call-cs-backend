import oracledb from "oracledb";

export type CoreBlockCardReason = "LOST" | "STOLEN" | "FRAUD" | "OTHER";

export type CoreVerifiedCustomer = {
  cif: string;
  wondrUserId: string | null;
  fullName: string;
  phone: string;
};

export type CoreCardRecord = {
  id: number;
  cardType: string;
  maskedNumber: string;
  status: string;
  accountNumber: string;
};

/** What the caller named: their account number, or the last 4 digits of one of their cards. */
export type CoreTransactionKey = { accountNumber: string } | { cardLast4: string };

export type CoreTransactionRecord = {
  occurredAt: Date;
  amount: number;
  direction: "DEBIT" | "CREDIT";
  type: string;
  counterparty: string | null;
};

export type FindTransactionsOutcome =
  | { outcome: "NOT_FOUND" }
  | { outcome: "NO_MATCH" }
  | { outcome: "MATCH"; transactions: CoreTransactionRecord[] };

export type BlockCardOutcome =
  | { outcome: "BLOCKED"; blockRef: string; blockedAt: Date }
  | { outcome: "NOT_FOUND" }
  | { outcome: "FORBIDDEN" }
  | { outcome: "ALREADY_BLOCKED" };

export type CoreLoginCustomer = {
  id: number;
  cif: string;
  wondrUserId: string | null;
  fullName: string;
  phone: string;
  passwordHash: string | null;
  isActive: boolean;
};

export type RotateTokenOutcome =
  | { outcome: "ROTATED"; customer: CoreVerifiedCustomer & { wondrUserId: string } }
  | { outcome: "INVALID" }
  | { outcome: "REVOKED_REUSE" };

export interface CoreStore {
  ping(): Promise<Date>;

  // /mb/**
  verifyCustomer(input: {
    phone: string;
    birthDate: string;
    motherMaidenName: string;
  }): Promise<CoreVerifiedCustomer | null>;
  listCardsByCif(cif: string): Promise<CoreCardRecord[] | null>;
  blockCard(input: {
    cardId: number;
    cif: string;
    reason: CoreBlockCardReason;
    blockedByRef: string;
    sourceRef: string;
    blockRef: string;
    now: Date;
  }): Promise<BlockCardOutcome>;
  /** The CIF's accounts that match `key`, combined: their newest `limit` transactions at or after `since`. */
  findRecentTransactions(input: {
    cif: string;
    key: CoreTransactionKey;
    since: Date;
    limit: number;
  }): Promise<FindTransactionsOutcome>;

  // /wondr/auth/**
  findCustomerByPhone(phone: string): Promise<CoreLoginCustomer | null>;
  createRefreshToken(input: {
    customerId: number;
    tokenHash: string;
    deviceId: string;
    expiresAt: Date;
    now: Date;
  }): Promise<void>;
  rotateRefreshToken(input: {
    oldTokenHash: string;
    newTokenHash: string;
    deviceId: string;
    newExpiresAt: Date;
    now: Date;
  }): Promise<RotateTokenOutcome>;
  revokeRefreshToken(input: { tokenHash: string; now: Date }): Promise<boolean>;
}

type VerifyRow = {
  CIF_NUMBER: string;
  WONDR_USER_ID: string | null;
  FULL_NAME: string;
  PHONE: string;
};

type CardJoinRow = {
  ID: number;
  CARD_TYPE: string;
  MASKED_NUMBER: string;
  STATUS: string;
  ACCOUNT_NUMBER: string;
};

type TransactionRow = {
  OCCURRED_AT: Date;
  AMOUNT: number;
  DIRECTION: "DEBIT" | "CREDIT";
  TRANSACTION_TYPE: string;
  COUNTERPARTY: string | null;
};

type BlockLockRow = {
  ID: number;
  STATUS: string;
  CIF_NUMBER: string;
};

type LoginRow = {
  ID: number;
  CIF_NUMBER: string;
  WONDR_USER_ID: string | null;
  FULL_NAME: string;
  PHONE: string;
  PASSWORD_HASH: string | null;
  IS_ACTIVE: number;
};

type RefreshLockRow = {
  ID: number;
  CUSTOMER_ID: number;
  DEVICE_ID: string;
  EXPIRES_AT: Date;
  REVOKED_AT: Date | null;
  CIF_NUMBER: string;
  WONDR_USER_ID: string | null;
  FULL_NAME: string;
  PHONE: string;
  IS_ACTIVE: number;
};

const OBJECT_FORMAT: oracledb.ExecuteOptions = { outFormat: oracledb.OUT_FORMAT_OBJECT };

async function withConn<T>(
  pool: oracledb.Pool,
  fn: (conn: oracledb.Connection) => Promise<T>,
): Promise<T> {
  const conn = await pool.getConnection();
  try {
    return await fn(conn);
  } finally {
    await conn.close();
  }
}

async function withManualTx<T>(
  pool: oracledb.Pool,
  fn: (conn: oracledb.Connection) => Promise<T>,
): Promise<T> {
  return withConn(pool, async (conn) => {
    try {
      return await fn(conn);
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    }
  });
}

/** Oracle-backed CoreStore over CB_CUSTOMER, CB_ACCOUNT, CB_CARD, CB_TRANSACTION, and CB_REFRESH_TOKEN. */
export function makeOracleCoreStore(pool: oracledb.Pool): CoreStore {
  return {
    async ping() {
      return withConn(pool, async (conn) => {
        const res = await conn.execute<{ NOW: Date }>(
          "SELECT SYSTIMESTAMP AS NOW FROM dual",
          {},
          OBJECT_FORMAT,
        );
        const now = res.rows?.[0]?.NOW;
        if (!now) throw new Error("Database ping returned no rows");
        return now;
      });
    },

    async verifyCustomer({ phone, birthDate, motherMaidenName }) {
      return withConn(pool, async (conn) => {
        const res = await conn.execute<VerifyRow>(
          `SELECT cif_number, wondr_user_id, full_name, phone
             FROM CB_CUSTOMER
            WHERE phone = :phone
              AND is_active = 1
              AND TRUNC(birth_date) = TO_DATE(:birthDate, 'YYYY-MM-DD')
              AND LOWER(TRIM(mother_maiden_name)) = LOWER(TRIM(:motherMaidenName))`,
          { phone, birthDate, motherMaidenName },
          OBJECT_FORMAT,
        );
        const row = res.rows?.[0];
        if (!row) return null;
        return {
          cif: row.CIF_NUMBER,
          wondrUserId: row.WONDR_USER_ID,
          fullName: row.FULL_NAME,
          phone: row.PHONE,
        };
      });
    },

    async listCardsByCif(cif) {
      return withConn(pool, async (conn) => {
        const customerRes = await conn.execute<{ ID: number }>(
          "SELECT id FROM CB_CUSTOMER WHERE cif_number = :cif",
          { cif },
          OBJECT_FORMAT,
        );
        const customerId = customerRes.rows?.[0]?.ID;
        if (customerId === undefined) return null;

        const cardsRes = await conn.execute<CardJoinRow>(
          `SELECT cd.id, cd.card_type, cd.masked_number, cd.status, a.account_number
             FROM CB_ACCOUNT a
             JOIN CB_CARD cd ON cd.account_id = a.id
            WHERE a.customer_id = :customerId
            ORDER BY cd.id`,
          { customerId },
          OBJECT_FORMAT,
        );
        return (cardsRes.rows ?? []).map((row) => ({
          id: row.ID,
          cardType: row.CARD_TYPE,
          maskedNumber: row.MASKED_NUMBER,
          status: row.STATUS,
          accountNumber: row.ACCOUNT_NUMBER,
        }));
      });
    },

    async blockCard({ cardId, cif, reason, blockedByRef, sourceRef, blockRef, now }) {
      return withManualTx(pool, async (conn) => {
        const lockRes = await conn.execute<BlockLockRow>(
          `SELECT cd.id, cd.status, c.cif_number
             FROM CB_CARD cd
             JOIN CB_ACCOUNT a ON a.id = cd.account_id
             JOIN CB_CUSTOMER c ON c.id = a.customer_id
            WHERE cd.id = :cardId
              FOR UPDATE OF cd.status`,
          { cardId },
          OBJECT_FORMAT,
        );
        const row = lockRes.rows?.[0];
        if (!row) {
          await conn.rollback();
          return { outcome: "NOT_FOUND" };
        }
        if (row.CIF_NUMBER !== cif) {
          await conn.rollback();
          return { outcome: "FORBIDDEN" };
        }
        if (row.STATUS === "BLOCKED") {
          await conn.rollback();
          return { outcome: "ALREADY_BLOCKED" };
        }

        await conn.execute(
          `UPDATE CB_CARD
              SET status = 'BLOCKED',
                  blocked_at = :now,
                  blocked_reason = :reason,
                  block_ref = :blockRef,
                  blocked_channel = 'CS_CALL',
                  blocked_by_ref = :blockedByRef,
                  source_ref = :sourceRef
            WHERE id = :cardId`,
          { now, reason, blockRef, blockedByRef, sourceRef, cardId },
          { autoCommit: false },
        );
        await conn.commit();
        return { outcome: "BLOCKED", blockRef, blockedAt: now };
      });
    },

    async findRecentTransactions({ cif, key, since, limit }) {
      return withConn(pool, async (conn) => {
        const customerRes = await conn.execute<{ ID: number }>(
          "SELECT id FROM CB_CUSTOMER WHERE cif_number = :cif",
          { cif },
          OBJECT_FORMAT,
        );
        const customerId = customerRes.rows?.[0]?.ID;
        if (customerId === undefined) return { outcome: "NOT_FOUND" };

        // Accounts first: joining CB_CARD to the transactions would repeat them for two cards with the same digits.
        const byAccount = "accountNumber" in key;
        const accountRes = await conn.execute<{ ID: number }>(
          byAccount
            ? "SELECT id FROM CB_ACCOUNT WHERE customer_id = :customerId AND account_number = :value"
            : `SELECT a.id
                 FROM CB_ACCOUNT a
                WHERE a.customer_id = :customerId
                  AND EXISTS (SELECT 1 FROM CB_CARD cd WHERE cd.account_id = a.id AND cd.last4 = :value)`,
          { customerId, value: byAccount ? key.accountNumber : key.cardLast4 },
          OBJECT_FORMAT,
        );
        const accountIds = (accountRes.rows ?? []).map((row) => row.ID);
        if (accountIds.length === 0) return { outcome: "NO_MATCH" };

        const names = accountIds.map((_, i) => `:account${i}`);
        const res = await conn.execute<TransactionRow>(
          `SELECT occurred_at, amount, direction, transaction_type, counterparty
             FROM CB_TRANSACTION
            WHERE account_id IN (${names.join(", ")}) AND occurred_at >= :since
            ORDER BY occurred_at DESC, id DESC
            FETCH FIRST :limit ROWS ONLY`,
          { ...Object.fromEntries(accountIds.map((id, i) => [`account${i}`, id])), since, limit },
          OBJECT_FORMAT,
        );
        return {
          outcome: "MATCH",
          transactions: (res.rows ?? []).map((row) => ({
            occurredAt: row.OCCURRED_AT,
            amount: row.AMOUNT,
            direction: row.DIRECTION,
            type: row.TRANSACTION_TYPE,
            counterparty: row.COUNTERPARTY,
          })),
        };
      });
    },

    async findCustomerByPhone(phone) {
      return withConn(pool, async (conn) => {
        const res = await conn.execute<LoginRow>(
          `SELECT id, cif_number, wondr_user_id, full_name, phone, password_hash, is_active
             FROM CB_CUSTOMER
            WHERE phone = :phone`,
          { phone },
          OBJECT_FORMAT,
        );
        const row = res.rows?.[0];
        if (!row) return null;
        return {
          id: row.ID,
          cif: row.CIF_NUMBER,
          wondrUserId: row.WONDR_USER_ID,
          fullName: row.FULL_NAME,
          phone: row.PHONE,
          passwordHash: row.PASSWORD_HASH,
          isActive: row.IS_ACTIVE === 1,
        };
      });
    },

    async createRefreshToken({ customerId, tokenHash, deviceId, expiresAt, now }) {
      await withConn(pool, async (conn) => {
        await conn.execute(
          `INSERT INTO CB_REFRESH_TOKEN (customer_id, token_hash, device_id, expires_at, created_at)
           VALUES (:customerId, :tokenHash, :deviceId, :expiresAt, :now)`,
          { customerId, tokenHash, deviceId, expiresAt, now },
          { autoCommit: true },
        );
      });
    },

    async rotateRefreshToken({ oldTokenHash, newTokenHash, deviceId, newExpiresAt, now }) {
      return withManualTx(pool, async (conn) => {
        const lockRes = await conn.execute<RefreshLockRow>(
          `SELECT rt.id, rt.customer_id, rt.device_id, rt.expires_at, rt.revoked_at,
                  c.cif_number, c.wondr_user_id, c.full_name, c.phone, c.is_active
             FROM CB_REFRESH_TOKEN rt
             JOIN CB_CUSTOMER c ON c.id = rt.customer_id
            WHERE rt.token_hash = :oldTokenHash
              FOR UPDATE OF rt.revoked_at`,
          { oldTokenHash },
          OBJECT_FORMAT,
        );
        const row = lockRes.rows?.[0];
        if (!row) {
          await conn.rollback();
          return { outcome: "INVALID" };
        }

        // Reuse of a revoked token signals theft: revoke every active token for this customer and commit.
        if (row.REVOKED_AT !== null) {
          await conn.execute(
            `UPDATE CB_REFRESH_TOKEN
                SET revoked_at = :now
              WHERE customer_id = :customerId
                AND revoked_at IS NULL`,
            { now, customerId: row.CUSTOMER_ID },
            { autoCommit: false },
          );
          await conn.commit();
          return { outcome: "REVOKED_REUSE" };
        }

        if (
          row.EXPIRES_AT.getTime() <= now.getTime() ||
          row.DEVICE_ID !== deviceId ||
          row.IS_ACTIVE !== 1 ||
          row.WONDR_USER_ID === null
        ) {
          await conn.rollback();
          return { outcome: "INVALID" };
        }

        const insertRes = await conn.execute<{ newId: number[] }>(
          `INSERT INTO CB_REFRESH_TOKEN (customer_id, token_hash, device_id, expires_at, created_at)
           VALUES (:customerId, :newTokenHash, :deviceId, :newExpiresAt, :now)
           RETURNING id INTO :newId`,
          {
            customerId: row.CUSTOMER_ID,
            newTokenHash,
            deviceId,
            newExpiresAt,
            now,
            newId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
          },
          { autoCommit: false },
        );
        const newId = insertRes.outBinds?.newId?.[0];
        if (newId === undefined) {
          throw new Error("Failed to capture replacement refresh token id");
        }

        await conn.execute(
          `UPDATE CB_REFRESH_TOKEN
              SET revoked_at = :now,
                  replaced_by = :newId
            WHERE id = :oldId`,
          { now, newId, oldId: row.ID },
          { autoCommit: false },
        );

        await conn.commit();
        return {
          outcome: "ROTATED",
          customer: {
            cif: row.CIF_NUMBER,
            wondrUserId: row.WONDR_USER_ID,
            fullName: row.FULL_NAME,
            phone: row.PHONE,
          },
        };
      });
    },

    async revokeRefreshToken({ tokenHash, now }) {
      return withConn(pool, async (conn) => {
        const res = await conn.execute(
          `UPDATE CB_REFRESH_TOKEN
              SET revoked_at = NVL(revoked_at, :now)
            WHERE token_hash = :tokenHash`,
          { now, tokenHash },
          { autoCommit: true },
        );
        return (res.rowsAffected ?? 0) > 0;
      });
    },
  };
}
