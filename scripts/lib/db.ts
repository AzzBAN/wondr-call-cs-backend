import oracledb from "oracledb";
import { relative } from "node:path";
import type { SqlStatement } from "./sql-script";

// Thin mode, objects keyed by UPPERCASE column name, same as src/database.ts.
oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
oracledb.fetchAsString = [oracledb.CLOB];

export type DbTarget = { user: string; password: string; connectString: string };

/** Reads the app's DB env (Bun already loaded `.env`; explicit env vars win). */
export function dbTargetFromEnv(env: Record<string, string | undefined> = process.env): DbTarget {
  const missing = ["DB_USER", "DB_PASSWORD", "DB_CONNECT_STRING"].filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`missing env: ${missing.join(", ")}`);
  return { user: env.DB_USER!, password: env.DB_PASSWORD!, connectString: env.DB_CONNECT_STRING! };
}

/** First thing every script prints, so nobody runs against the wrong database unknowingly. */
export function describeTarget(target: DbTarget): string {
  return `${target.user}@${target.connectString}`;
}

export async function connect(target: DbTarget): Promise<oracledb.Connection> {
  // TIMESTAMP columns hold UTC; keep the session in UTC like src/database.ts does.
  process.env.TZ = "UTC";
  return oracledb.getConnection(target);
}

/** A failed statement with the place in the SQL file it came from. */
export class StatementError extends Error {
  constructor(
    readonly statement: SqlStatement,
    readonly line: number,
    readonly oraMessage: string,
    readonly errorNum: number | undefined,
  ) {
    super(`${relative(process.cwd(), statement.file)}:${line}: ${oraMessage}`);
    this.name = "StatementError";
  }
}

type OracleError = Error & { errorNum?: number; offset?: number };

/** Runs statements in order and stops at the first error. Returns how many ran. */
export async function runStatements(
  conn: oracledb.Connection,
  statements: SqlStatement[],
  onStatement?: (statement: SqlStatement, rows: number | undefined) => void,
): Promise<number> {
  for (const statement of statements) {
    try {
      const result = await conn.execute(statement.sql, {}, { maxRows: 5000 });
      onStatement?.(statement, result.rows?.length ?? result.rowsAffected);
    } catch (err) {
      const e = err as OracleError;
      const offset = typeof e.offset === "number" ? e.offset : 0;
      const inner = statement.sql.slice(0, offset).split("\n").length - 1;
      const message = e.message.split("\n")[0] ?? e.message;
      throw new StatementError(statement, statement.line + inner, message, e.errorNum);
    }
  }
  return statements.length;
}
