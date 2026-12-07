// bun run db:run db/00-run-all.sql  (add -v to list every statement)
import { resolve } from "node:path";
import { connect, dbTargetFromEnv, describeTarget, runStatements, StatementError } from "./lib/db";
import { expandScript } from "./lib/sql-script";

const args = process.argv.slice(2);
const verbose = args.includes("-v");
const file = args.find((arg) => !arg.startsWith("-"));
if (!file) {
  console.error("usage: bun run db:run <file.sql> [-v]");
  process.exit(2);
}

const target = dbTargetFromEnv();
console.log(`target: ${describeTarget(target)}`);
const conn = await connect(target);
const started = Date.now();
try {
  const statements = await expandScript(resolve(file), (path) => Bun.file(path).text());
  const count = await runStatements(conn, statements, (statement, rows) => {
    if (verbose) console.log(`  ${statement.file}:${statement.line} ${statement.sql.split("\n")[0]!.slice(0, 80)}${rows === undefined ? "" : ` [${rows}]`}`);
  });
  await conn.commit();
  console.log(`ok: ${count} statements in ${Date.now() - started} ms`);
} catch (err) {
  await conn.rollback().catch(() => undefined);
  console.error(err instanceof StatementError ? `error: ${err.message}` : `error: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await conn.close();
}
