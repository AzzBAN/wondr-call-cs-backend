import oracledb from "oracledb";

// Thin mode (default): pure JS, no Oracle Instant Client needed.
// Rows come back as objects keyed by UPPERCASE column name, e.g. { CUSTOMER_ID: 1 }.
oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
// Return CLOBs as strings instead of Lob streams.
oracledb.fetchAsString = [oracledb.CLOB];

export type DbConfig = {
  user: string;
  password: string;
  connectString: string; // host:port/service, e.g. localhost:1521/FREEPDB1
  /** Pool sizing; every request, socket event and sweep needs a connection for the length of its query/transaction. */
  pool?: { min: number; max: number; queueTimeoutMs: number };
};

/**
 * Creates the default pool and opens one connection to prove the credentials work
 * (createPool alone does not connect). Call once at startup, before app.listen().
 */
export async function initPool(db: DbConfig): Promise<void> {
  // Our TIMESTAMP columns hold UTC (the seed data uses SYS_EXTRACT_UTC). node-oracledb binds and reads
  // Dates in the process time zone and sets the DB session to the same zone, so run the process in UTC.
  // Without this, a Date saved from a UTC+7 machine is stored 7 hours off. Must run before connecting.
  process.env.TZ = "UTC";

  const pool = await oracledb.createPool({
    user: db.user,
    password: db.password,
    connectString: db.connectString,
    poolMin: db.pool?.min ?? 1,
    poolMax: db.pool?.max ?? 10,
    poolIncrement: 1,
    // How long a request waits for a free connection before failing with NJS-040.
    queueTimeout: db.pool?.queueTimeoutMs ?? 60_000,
  });
  try {
    const conn = await pool.getConnection();
    await conn.close();
  } catch (err) {
    await pool.close(0);
    throw err;
  }
}

/** Closes the pool, giving in-flight queries up to 10s to finish. */
export async function closePool(): Promise<void> {
  await oracledb.getPool().close(10);
}

/**
 * Runs one statement and releases the connection.
 * Pass `conn` to run inside an existing transaction (no auto-commit then).
 * Use named binds (:id) — never concatenate user input into SQL.
 */
export async function query<T = Record<string, unknown>>(
  sql: string,
  binds: oracledb.BindParameters = {},
  options: oracledb.ExecuteOptions = {},
  conn?: oracledb.Connection,
): Promise<oracledb.Result<T>> {
  if (conn) return conn.execute<T>(sql, binds, options);

  const own = await oracledb.getConnection();
  try {
    return await own.execute<T>(sql, binds, { autoCommit: true, ...options });
  } finally {
    await own.close();
  }
}

/** Runs fn on one connection; commits if it resolves, rolls back if it throws. */
export async function withTransaction<T>(
  fn: (conn: oracledb.Connection) => Promise<T>,
): Promise<T> {
  const conn = await oracledb.getConnection();
  try {
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    await conn.close();
  }
}

/** How use cases open a transaction: `withTransaction` in production, `(fn) => fn(fakeTx)` in tests. */
export type TransactionRunner = <T>(fn: (tx: oracledb.Connection) => Promise<T>) => Promise<T>;

/** Escapes \ % _ so user input is matched literally inside `LIKE ... ESCAPE '\'`. */
export const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export type { Connection } from "oracledb";
