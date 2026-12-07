import { query } from "./database";

/** Newest migration in `db/migrations/` this code needs (V4 = active-call indexes, mini-ticket, consent tables). */
export const REQUIRED_SCHEMA_VERSION = 4;

type QueryFn = (sql: string) => Promise<{ rows?: { NEWEST: number | null }[] }>;

/**
 * Fails fast at startup when the database was not migrated far enough, instead of letting the first request
 * hit a missing table. Pass `run` only in tests.
 */
export async function assertSchemaCurrent(run: QueryFn = (sql) => query<{ NEWEST: number | null }>(sql)): Promise<void> {
  let newest: number | null;
  try {
    const result = await run("SELECT MAX(version) AS newest FROM schema_migration WHERE status IN ('APPLIED', 'BASELINE')");
    newest = result.rows?.[0]?.NEWEST ?? null;
  } catch (err) {
    // ORA-00942: table or view does not exist
    if ((err as { errorNum?: number }).errorNum === 942) {
      throw new Error("Database schema is not migrated: table SCHEMA_MIGRATION is missing. Run `bun run db:migrate`.", { cause: err });
    }
    throw err;
  }
  if (newest === null || newest < REQUIRED_SCHEMA_VERSION) {
    throw new Error(
      `Database schema is at version ${newest ?? 0}, this code needs version ${REQUIRED_SCHEMA_VERSION}. Run \`bun run db:migrate\`.`,
    );
  }
}
