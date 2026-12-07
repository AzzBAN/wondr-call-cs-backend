// bun run db:migrate   applies pending db/migrations/V<n>__*.sql (baselines V1 on a database built by 00-run-all.sql)
// bun run db:status    lists every version and its state; changes nothing
import type oracledb from "oracledb";
import { basename, resolve } from "node:path";
import { connect, dbTargetFromEnv, describeTarget, runStatements, StatementError } from "./lib/db";
import {
  BASE_TABLES,
  checksumOf,
  describeStatus,
  parseMigrationFileName,
  planMigrations,
  type HistoryRow,
  type MigrationFile,
  type MigrationStatus,
} from "./lib/migrations";
import { expandScript } from "./lib/sql-script";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../db/migrations");
const LOCK_WAIT_SEC = Number(process.env.MIGRATE_LOCK_WAIT_SEC ?? 120);

type LoadedFile = MigrationFile & { path: string };

async function loadFiles(): Promise<LoadedFile[]> {
  const files: LoadedFile[] = [];
  for await (const path of new Bun.Glob("*.sql").scan({ cwd: MIGRATIONS_DIR, absolute: true })) {
    const parsed = parseMigrationFileName(basename(path));
    if (!parsed) throw new Error(`db/migrations/${basename(path)}: name must look like V<n>__<snake_case>.sql`);
    files.push({ ...parsed, path, checksum: checksumOf(await Bun.file(path).text()) });
  }
  return files.sort((a, b) => a.version - b.version);
}

/** Null when the history table does not exist yet. */
async function readHistory(conn: oracledb.Connection): Promise<HistoryRow[] | null> {
  try {
    const result = await conn.execute<{ VERSION: number; NAME: string; CHECKSUM: string; STATUS: MigrationStatus }>(
      "SELECT version, name, checksum, status FROM schema_migration ORDER BY version",
    );
    return (result.rows ?? []).map((r) => ({ version: r.VERSION, name: r.NAME, checksum: r.CHECKSUM, status: r.STATUS }));
  } catch (err) {
    if ((err as { errorNum?: number }).errorNum === 942) return null;
    throw err;
  }
}

async function readTables(conn: oracledb.Connection): Promise<Set<string>> {
  const result = await conn.execute<{ TABLE_NAME: string }>(
    `SELECT table_name FROM user_tables WHERE table_name IN (${BASE_TABLES.map((t) => `'${t}'`).join(",")})`,
  );
  return new Set((result.rows ?? []).map((r) => r.TABLE_NAME));
}

/** Two runners racing to create the same table: the loser gets ORA-00955, which is fine. */
async function ignoring(codes: number[], run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (err) {
    if (!codes.includes((err as { errorNum?: number }).errorNum ?? -1)) throw err;
  }
}

async function ensureHistory(conn: oracledb.Connection): Promise<void> {
  await ignoring([955], () =>
    conn.execute(`CREATE TABLE IF NOT EXISTS schema_migration (
      version      NUMBER(10)    NOT NULL,
      name         VARCHAR2(100) NOT NULL,
      checksum     CHAR(64)      NOT NULL,
      status       VARCHAR2(10)  NOT NULL,
      applied_at   TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
      duration_ms  NUMBER(10)    NOT NULL,
      CONSTRAINT pk_schema_migration PRIMARY KEY (version),
      CONSTRAINT ck_schema_migration_status CHECK (status IN ('APPLIED', 'BASELINE', 'FAILED'))
    )`),
  );
  // One row that runners lock (SELECT ... FOR UPDATE) for the whole run; Oracle frees it if the process dies.
  await ignoring([955], () =>
    conn.execute("CREATE TABLE IF NOT EXISTS schema_migration_lock (id NUMBER(1) NOT NULL, CONSTRAINT pk_schema_migration_lock PRIMARY KEY (id))"),
  );
  await ignoring([1], () => conn.execute("INSERT INTO schema_migration_lock (id) SELECT 1 FROM dual WHERE NOT EXISTS (SELECT 1 FROM schema_migration_lock)"));
  await conn.commit();
}

async function record(conn: oracledb.Connection, file: MigrationFile, status: MigrationStatus, durationMs: number): Promise<void> {
  await conn.execute(
    `MERGE INTO schema_migration m
     USING (SELECT :version AS version FROM dual) s ON (m.version = s.version)
     WHEN MATCHED THEN UPDATE SET name = :name, checksum = :checksum, status = :status,
       applied_at = SYS_EXTRACT_UTC(SYSTIMESTAMP), duration_ms = :durationMs
     WHEN NOT MATCHED THEN INSERT (version, name, checksum, status, applied_at, duration_ms)
       VALUES (:version, :name, :checksum, :status, SYS_EXTRACT_UTC(SYSTIMESTAMP), :durationMs)`,
    { version: file.version, name: file.name, checksum: file.checksum, status, durationMs },
  );
  await conn.commit();
}

async function status(conn: oracledb.Connection, files: LoadedFile[]): Promise<void> {
  const history = await readHistory(conn);
  if (history === null) console.log("no schema_migration table yet: nothing applied");
  const plan = planMigrations({ files, history: history ?? [], existingTables: await readTables(conn) });
  for (const line of describeStatus({ files, history: history ?? [] })) {
    const step = plan.steps.find((s) => s.version === line.version);
    const hint = step?.action === "BASELINE" ? "  (db:migrate will baseline it)" : "";
    console.log(`V${line.version}  ${line.name.padEnd(36)} ${line.state}${hint}`);
  }
  for (const error of plan.errors) console.log(`problem: ${error}`);
  if (plan.errors.length > 0) process.exitCode = 1;
}

async function migrate(target: Parameters<typeof connect>[0], conn: oracledb.Connection, files: LoadedFile[]): Promise<void> {
  await ensureHistory(conn);
  const lockConn = await connect(target);
  try {
    console.log(`waiting for the migration lock (up to ${LOCK_WAIT_SEC} s)...`);
    try {
      await lockConn.execute(`SELECT id FROM schema_migration_lock WHERE id = 1 FOR UPDATE WAIT ${Math.max(1, Math.floor(LOCK_WAIT_SEC))}`);
    } catch (err) {
      if ((err as { errorNum?: number }).errorNum === 30006) {
        throw new Error(`another db:migrate has held the lock for more than ${LOCK_WAIT_SEC} s; stopping without changes`);
      }
      throw err;
    }
    // Read history only now: a runner that held the lock before us may have applied everything already.
    const history = (await readHistory(conn)) ?? [];
    const plan = planMigrations({ files, history, existingTables: await readTables(conn) });
    if (plan.errors.length > 0) {
      for (const error of plan.errors) console.error(`error: ${error}`);
      process.exitCode = 1;
      return;
    }
    let ran = 0;
    for (const step of plan.steps) {
      const file = files.find((f) => f.version === step.version)!;
      if (step.action === "SKIP") continue;
      if (step.action === "BASELINE") {
        await record(conn, file, "BASELINE", 0);
        console.log(`V${file.version} ${file.name}: BASELINE (base tables already exist, not run)`);
        ran++;
        continue;
      }
      const started = Date.now();
      try {
        const statements = await expandScript(file.path, (path) => Bun.file(path).text());
        await runStatements(conn, statements);
        await record(conn, file, "APPLIED", Date.now() - started);
        console.log(`V${file.version} ${file.name}: ${step.action === "RETRY" ? "APPLIED (retry)" : "APPLIED"} in ${Date.now() - started} ms`);
        ran++;
      } catch (err) {
        await conn.rollback().catch(() => undefined);
        await record(conn, file, "FAILED", Date.now() - started).catch(() => undefined);
        console.error(`V${file.version} ${file.name}: FAILED`);
        console.error(`error: ${err instanceof StatementError ? err.message : (err as Error).message}`);
        process.exitCode = 1;
        return;
      }
    }
    console.log(ran === 0 ? "nothing to do: schema is up to date" : `done: ${ran} migration(s)`);
  } finally {
    await lockConn.close();
  }
}

const target = dbTargetFromEnv();
console.log(`target: ${describeTarget(target)}`);
const statusOnly = process.argv.includes("--status");
const conn = await connect(target);
try {
  const files = await loadFiles();
  if (statusOnly) await status(conn, files);
  else await migrate(target, conn, files);
} catch (err) {
  console.error(`error: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await conn.close();
}
