import type oracledb from "oracledb";

/**
 * `db:reset --keep-calls`: carries the calls the app created (not the SIM-/UJI- rows of db/02-seed.sql and
 * db/04-test-data.sql) over a rebuild. They are copied to KEEP_* tables first and inserted again afterwards with
 * new ids. Every reference is looked up again through a natural key (call UUID, staff email, customer CIF, ticket
 * number), never by assuming an id stayed the same.
 */

export const STASH_PREFIX = "KEEP_";
/** Created last: while it exists the stash is complete, and the original rows may already be gone. */
export const STASH_READY = "KEEP_READY";

const APP_CALL = "call_uuid NOT LIKE 'SIM-%' AND call_uuid NOT LIKE 'UJI-%'";

/** New id of an old id, per parent table. `ref` is the old id in the stashed row. */
const NEW_ID = {
  STAFF: (ref: string) => `(SELECT n.id FROM keep_staff_user o JOIN staff_user n ON n.email = o.email WHERE o.id = ${ref})`,
  CUSTOMER: (ref: string) => `(SELECT n.id FROM keep_customer o JOIN customer n ON n.cif_number = o.cif_number WHERE o.id = ${ref})`,
  CALL: (ref: string) => `(SELECT n.id FROM keep_call_session o JOIN call_session n ON n.call_uuid = o.call_uuid WHERE o.id = ${ref})`,
  CONSENT: (ref: string) =>
    `(SELECT n.id FROM keep_recording_consent o JOIN recording_consent n ON n.nonce = o.nonce WHERE o.id = ${ref})`,
  TICKET: (ref: string) => `(SELECT n.id FROM keep_ticket o JOIN ticket n ON n.ticket_number = o.ticket_number WHERE o.id = ${ref})`,
} as const;

type Parent = keyof typeof NEW_ID;
export type KeptTable = { table: string; hasId: boolean; refs: Readonly<Record<string, Parent>> };

/** A call and everything that hangs off it, parents before children (the insert order). */
export const KEPT_TABLES: readonly KeptTable[] = [
  { table: "CALL_SESSION", hasId: true, refs: { CUSTOMER_ID: "CUSTOMER", AGENT_ID: "STAFF", VERIFIED_BY: "STAFF" } },
  { table: "CALL_EVENT", hasId: true, refs: { CALL_ID: "CALL", ACTOR_ID: "STAFF" } },
  { table: "CALL_FEEDBACK", hasId: false, refs: { CALL_ID: "CALL" } },
  { table: "CALL_QUALITY", hasId: true, refs: { CALL_ID: "CALL" } },
  { table: "RECORDING_CONSENT", hasId: true, refs: { CALL_ID: "CALL" } },
  { table: "CALL_RECORDING", hasId: false, refs: { CALL_ID: "CALL", CONSENT_ID: "CONSENT", UPLOADED_BY: "STAFF" } },
  { table: "RECORDING_ACCESS", hasId: true, refs: { CALL_ID: "CALL", STAFF_ID: "STAFF" } },
  { table: "TICKET", hasId: true, refs: { CALL_ID: "CALL", CUSTOMER_ID: "CUSTOMER", CREATED_BY: "STAFF", ASSIGNED_TO: "STAFF" } },
  { table: "TICKET_EVENT", hasId: true, refs: { TICKET_ID: "TICKET", ACTOR_ID: "STAFF" } },
];

/** References that keep their value: CONSENT_TEXT is keyed by a version number, not a generated id. */
const UNCHANGED_REFS = new Set(["RECORDING_CONSENT.TEXT_VERSION"]);

export type ForeignKey = { table: string; column: string; parent: string };

/**
 * Foreign keys this module does not know about. A later migration can add one; without this check the reset would
 * drop those rows or give them stale ids.
 */
export function unknownReferences(foreignKeys: readonly ForeignKey[]): string[] {
  const kept = new Map(KEPT_TABLES.map((t) => [t.table, t]));
  return foreignKeys
    .filter(({ table, column, parent }) => {
      const known = kept.get(table);
      if (!known) return kept.has(parent);
      return !(column in known.refs) && !UNCHANGED_REFS.has(`${table}.${column}`);
    })
    .map(({ table, column, parent }) => `${table}.${column} -> ${parent}`);
}

/** Which rows of a kept table belong to an app call. */
function keptRows(table: string): string {
  if (table === "CALL_SESSION") return APP_CALL;
  const appCalls = `SELECT id FROM call_session WHERE ${APP_CALL}`;
  if (table === "TICKET") return `call_id IS NULL OR call_id IN (${appCalls})`;
  if (table === "TICKET_EVENT") return `ticket_id IN (SELECT id FROM keep_ticket)`;
  return `call_id IN (${appCalls})`;
}

/** Old ids of `parent` rows that the stashed rows point at. */
function referenced(parent: Parent): string {
  return KEPT_TABLES.flatMap(({ table, refs }) =>
    Object.entries(refs)
      .filter(([, p]) => p === parent)
      .map(([column]) => `SELECT ${column} FROM ${STASH_PREFIX}${table} WHERE ${column} IS NOT NULL`),
  ).join(" UNION ");
}

export function stashStatements(): string[] {
  const indexed = ["CALL_SESSION", "RECORDING_CONSENT", "TICKET", "STAFF_USER", "CUSTOMER"];
  return [
    ...KEPT_TABLES.map(({ table }) => `CREATE TABLE ${STASH_PREFIX}${table} AS SELECT * FROM ${table} WHERE ${keptRows(table)}`),
    `CREATE TABLE keep_staff_user AS SELECT * FROM staff_user WHERE id IN (${referenced("STAFF")})`,
    `CREATE TABLE keep_agent AS SELECT * FROM agent WHERE user_id IN (SELECT id FROM keep_staff_user)`,
    `CREATE TABLE keep_customer AS SELECT * FROM customer WHERE id IN (${referenced("CUSTOMER")})`,
    ...indexed.map((table) => `CREATE UNIQUE INDEX ux_keep_${table.toLowerCase()} ON ${STASH_PREFIX}${table} (id)`),
    `CREATE TABLE ${STASH_READY} AS SELECT SYSTIMESTAMP AS ready_at FROM dual`,
  ];
}

/** INSERT of one stashed table: old ids are left out (the database numbers them again, oldest first), references translated. */
export function restoreStatement({ table, hasId, refs }: KeptTable, columns: readonly string[]): string {
  const names = columns.filter((c) => !(hasId && c === "ID"));
  const values = names.map((c) => (refs[c] ? NEW_ID[refs[c]](`k.${c}`) : `k.${c}`));
  return `INSERT INTO ${table} (${names.join(", ")}) SELECT ${values.join(", ")} FROM ${STASH_PREFIX}${table} k ORDER BY ${hasId ? "k.id" : "k.call_id"}`;
}

async function rowsOf<T>(conn: oracledb.Connection, sql: string, binds: Record<string, string> = {}): Promise<T[]> {
  return (await conn.execute<T>(sql, binds, { maxRows: 0 })).rows ?? [];
}

const countOf = async (conn: oracledb.Connection, from: string): Promise<number> =>
  (await rowsOf<{ N: number }>(conn, `SELECT COUNT(*) AS n FROM ${from}`))[0]!.N;

async function stashTables(conn: oracledb.Connection): Promise<string[]> {
  const rows = await rowsOf<{ TABLE_NAME: string }>(conn, "SELECT table_name FROM user_tables WHERE table_name LIKE 'KEEP\\_%' ESCAPE '\\'");
  return rows.map((r) => r.TABLE_NAME);
}

/** The marker goes first: from then on a leftover stash is known to be disposable. */
export async function dropStash(conn: oracledb.Connection): Promise<void> {
  const tables = await stashTables(conn);
  const known = new Set([STASH_READY, "KEEP_STAFF_USER", "KEEP_AGENT", "KEEP_CUSTOMER", ...KEPT_TABLES.map((t) => STASH_PREFIX + t.table)]);
  for (const table of tables.filter((t) => known.has(t)).sort((a, b) => Number(b === STASH_READY) - Number(a === STASH_READY))) {
    await conn.execute(`DROP TABLE ${table} PURGE`);
  }
}

export const hasReadyStash = async (conn: oracledb.Connection): Promise<boolean> => (await stashTables(conn)).includes(STASH_READY);

/** Copies the app's calls to KEEP_* tables. Changes nothing else; throws before anything is lost. */
export async function stashCalls(conn: oracledb.Connection): Promise<number> {
  const active = await countOf(conn, `call_session WHERE ${APP_CALL} AND status IN ('QUEUED', 'RINGING', 'ONGOING')`);
  if (active > 0) throw new Error(`${active} call(s) are still active; end them and stop the backend first`);

  const foreignKeys = await rowsOf<{ TABLE_NAME: string; COLUMN_NAME: string; PARENT: string }>(
    conn,
    `SELECT c.table_name, cc.column_name, p.table_name AS parent
       FROM user_constraints c
       JOIN user_cons_columns cc ON cc.constraint_name = c.constraint_name
       JOIN user_constraints p ON p.constraint_name = c.r_constraint_name
      WHERE c.constraint_type = 'R'`,
  );
  const unknown = unknownReferences(foreignKeys.map((r) => ({ table: r.TABLE_NAME, column: r.COLUMN_NAME, parent: r.PARENT })));
  if (unknown.length > 0) throw new Error(`scripts/lib/keep-calls.ts does not know these references yet: ${unknown.join(", ")}`);

  await dropStash(conn);
  for (const sql of stashStatements()) await conn.execute(sql);
  return countOf(conn, "keep_call_session");
}

/** Puts the stashed calls into the rebuilt schema, in one transaction. Returns the rows restored per table. */
export async function restoreCalls(conn: oracledb.Connection): Promise<Record<string, number>> {
  const restored: Record<string, number> = {};
  try {
    // Accounts and customers the calls point at. Those the seed already recreated (same email / CIF) are reused.
    const staff = await conn.execute(
      `INSERT INTO staff_user (full_name, email, password_hash, role, is_active, last_login_at, created_at, updated_at)
       SELECT k.full_name, k.email, k.password_hash, k.role, k.is_active, k.last_login_at, k.created_at, k.updated_at
         FROM keep_staff_user k WHERE NOT EXISTS (SELECT 1 FROM staff_user s WHERE s.email = k.email) ORDER BY k.id`,
    );
    restored.STAFF_USER = staff.rowsAffected ?? 0;
    // No browser is connected after a reset, so they start OFFLINE; the database generates their employee codes.
    const agents = await conn.execute(
      `INSERT INTO agent (user_id, availability, status_changed_at, created_at)
       SELECT s.id, 'OFFLINE', SYS_EXTRACT_UTC(SYSTIMESTAMP), a.created_at
         FROM keep_agent a JOIN keep_staff_user k ON k.id = a.user_id JOIN staff_user s ON s.email = k.email
        WHERE NOT EXISTS (SELECT 1 FROM agent x WHERE x.user_id = s.id) ORDER BY s.id`,
    );
    restored.AGENT = agents.rowsAffected ?? 0;
    const customers = await conn.execute(
      `INSERT INTO customer (cif_number, wondr_user_id, full_name, phone, created_at, updated_at)
       SELECT k.cif_number, k.wondr_user_id, k.full_name, k.phone, k.created_at, k.updated_at
         FROM keep_customer k WHERE NOT EXISTS (SELECT 1 FROM customer c WHERE c.cif_number = k.cif_number) ORDER BY k.id`,
    );
    restored.CUSTOMER = customers.rowsAffected ?? 0;

    for (const kept of KEPT_TABLES) {
      const stash = STASH_PREFIX + kept.table;
      for (const [column, parent] of Object.entries(kept.refs)) {
        const lost = await countOf(conn, `${stash} k WHERE k.${column} IS NOT NULL AND ${NEW_ID[parent](`k.${column}`)} IS NULL`);
        if (lost > 0) throw new Error(`${lost} ${kept.table} row(s) point at a ${column} that was not restored`);
      }
      const columns = await rowsOf<{ COLUMN_NAME: string }>(conn, "SELECT column_name FROM user_tab_columns WHERE table_name = :stash ORDER BY column_id", { stash });
      const result = await conn.execute(restoreStatement(kept, columns.map((c) => c.COLUMN_NAME)));
      const expected = await countOf(conn, stash);
      if (result.rowsAffected !== expected) throw new Error(`${kept.table}: restored ${result.rowsAffected} of ${expected} rows`);
      restored[kept.table] = expected;
    }
    await conn.commit();
    return restored;
  } catch (err) {
    await conn.rollback().catch(() => undefined);
    throw err;
  }
}
