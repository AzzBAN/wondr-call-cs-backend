import oracledb from "oracledb";
import { likeEscape } from "../database";
import { Cif, Customer, type CustomerSummary } from "../entities/customer/customer.entity";
import { CustomerHasCalls, DuplicateCustomer, DuplicateWondrUserId } from "../entities/customer/customer.errors";
import type { Page, PageParams } from "../shared/page";
import type { Query, Tx } from "./types";

/** Everything use cases can do with the CUSTOMER table. */
export interface CustomerRepository {
  // ---- Entity (write side): runs inside the caller's transaction `tx`
  findByCif(tx: Tx, cif: Cif): Promise<Customer | null>;
  findById(tx: Tx, id: number): Promise<Customer | null>;
  /** INSERT when id is null (throws DuplicateCustomer on a CIF clash), otherwise UPDATE. */
  save(tx: Tx, customer: Customer): Promise<void>;
  /** DELETE CUSTOMER by id. Throws CustomerHasCalls when referenced by CALL_SESSION (ORA-02292). */
  remove(tx: Tx, customer: Customer): Promise<void>;

  // ---- Read side for screens: own pooled connection, plain summaries, no transaction
  list(params: PageParams): Promise<Page<CustomerSummary>>;
  findSummaryByCif(cif: string): Promise<CustomerSummary | null>;
  findSummaryById(id: number): Promise<CustomerSummary | null>;
}

// Table CUSTOMER (db/01-ddl.sql). Oracle returns column names in UPPERCASE.
type CustomerRow = {
  ID: number;
  CIF_NUMBER: string;
  WONDR_USER_ID: string | null;
  FULL_NAME: string;
  PHONE: string | null;
  CREATED_AT: Date;
  UPDATED_AT: Date;
};

type SummaryRow = Pick<CustomerRow, "ID" | "CIF_NUMBER" | "WONDR_USER_ID" | "FULL_NAME" | "PHONE"> & { TOTAL?: number };

const SELECT_ALL = `
  SELECT id, cif_number, wondr_user_id, full_name, phone, created_at, updated_at
  FROM CUSTOMER`;

function toEntity(row: CustomerRow): Customer {
  return Customer.restore({
    id: row.ID,
    cif: Cif.of(row.CIF_NUMBER),
    wondrUserId: row.WONDR_USER_ID,
    fullName: row.FULL_NAME,
    phone: row.PHONE,
    createdAt: row.CREATED_AT,
    updatedAt: row.UPDATED_AT,
  });
}

const toSummary = (r: SummaryRow): CustomerSummary => ({
  id: r.ID,
  cif: r.CIF_NUMBER,
  wondrUserId: r.WONDR_USER_ID,
  fullName: r.FULL_NAME,
  phone: r.PHONE,
});

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: unknown; errorNum?: unknown } | null;
  return e?.code === "ORA-00001" || e?.errorNum === 1;
}

function isForeignKeyChildFound(err: unknown): boolean {
  const e = err as { code?: unknown; errorNum?: unknown } | null;
  return e?.code === "ORA-02292" || e?.errorNum === 2292;
}

function mapDuplicateCustomer(err: unknown, cif: string, wondrUserId: string | null): never {
  const rawMessage = err instanceof Error ? err.message : typeof err === "object" && err !== null && "message" in err ? String(err.message) : "";
  if (rawMessage.toUpperCase().includes("WONDR")) throw new DuplicateWondrUserId(wondrUserId ?? "");
  throw new DuplicateCustomer(cif);
}

export function makeCustomerRepository({ query }: { query: Query }): CustomerRepository {
  const db: CustomerRepository = {
    async findByCif(tx, cif) {
      const { rows } = await query<CustomerRow>(`${SELECT_ALL} WHERE cif_number = :cif`, { cif: cif.value }, {}, tx);
      return rows?.[0] ? toEntity(rows[0]) : null;
    },

    async findById(tx, id) {
      const { rows } = await query<CustomerRow>(`${SELECT_ALL} WHERE id = :id`, { id }, {}, tx);
      return rows?.[0] ? toEntity(rows[0]) : null;
    },

    async save(tx, customer) {
      const s = customer.snapshot();

      if (s.id === null) {
        try {
          const result = await query<{ id: number[] }>(
            `INSERT INTO CUSTOMER (cif_number, wondr_user_id, full_name, phone, created_at, updated_at)
             VALUES (:cif, :wondrUserId, :fullName, :phone, :createdAt, :updatedAt)
             RETURNING id INTO :id`,
            {
              cif: s.cif.value,
              wondrUserId: s.wondrUserId,
              fullName: s.fullName,
              phone: s.phone,
              createdAt: s.createdAt,
              updatedAt: s.updatedAt,
              id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
            },
            {},
            tx,
          );
          customer.markSaved(result.outBinds!.id[0]!);
        } catch (err) {
          if (isUniqueViolation(err)) mapDuplicateCustomer(err, s.cif.value, s.wondrUserId);
          throw err;
        }
        return;
      }

      // cif_number is the business key and never changes, so it is not updated.
      try {
        await query(
          `UPDATE CUSTOMER
              SET wondr_user_id = :wondrUserId, full_name = :fullName, phone = :phone, updated_at = :updatedAt
            WHERE id = :id`,
          { wondrUserId: s.wondrUserId, fullName: s.fullName, phone: s.phone, updatedAt: s.updatedAt, id: s.id },
          {},
          tx,
        );
      } catch (err) {
        if (isUniqueViolation(err)) mapDuplicateCustomer(err, s.cif.value, s.wondrUserId);
        throw err;
      }
    },

    async remove(tx, customer) {
      const s = customer.snapshot();
      if (s.id === null) return;
      try {
        await query(`DELETE FROM CUSTOMER WHERE id = :id`, { id: s.id }, {}, tx);
      } catch (err) {
        if (isForeignKeyChildFound(err)) throw new CustomerHasCalls(s.cif.value);
        throw err;
      }
    },

    async list({ q, page, pageSize }) {
      const { rows = [] } = await query<SummaryRow>(
        `SELECT id, cif_number, wondr_user_id, full_name, phone, COUNT(*) OVER () AS total
           FROM CUSTOMER
          WHERE :search IS NULL
             OR cif_number = :exact
             OR phone = :exact
             OR UPPER(full_name) LIKE '%' || UPPER(:pattern) || '%' ESCAPE '\\'
          ORDER BY full_name, id
         OFFSET :offset ROWS FETCH NEXT :pageSize ROWS ONLY`,
        {
          search: q,
          exact: q,
          pattern: q === null ? null : likeEscape(q),
          offset: (page - 1) * pageSize,
          pageSize,
        },
      );
      return { items: rows.map(toSummary), page, pageSize, total: rows[0]?.TOTAL ?? 0 };
    },

    async findSummaryByCif(cif) {
      const { rows = [] } = await query<SummaryRow>(
        `SELECT id, cif_number, wondr_user_id, full_name, phone FROM CUSTOMER WHERE cif_number = :cif`,
        { cif },
      );
      return rows[0] ? toSummary(rows[0]) : null;
    },

    async findSummaryById(id) {
      const { rows = [] } = await query<SummaryRow>(
        `SELECT id, cif_number, wondr_user_id, full_name, phone FROM CUSTOMER WHERE id = :id`,
        { id },
      );
      return rows[0] ? toSummary(rows[0]) : null;
    },
  };
  return Object.freeze(db);
}
