// DEV_STAFF_PASSWORD='...' bun run db:reset [--keep-calls] [--yes=<USER@connect-string>]
// Development only. Drops every table, rebuilds and seeds it (db/00-run-all.sql), applies the migrations and creates
// the dev staff, so all ids start at 1 again. --keep-calls carries the calls the app created over the rebuild
// (scripts/lib/keep-calls.ts); when a run stops halfway, run it again: the saved calls are still in KEEP_* tables.
import { resolve } from "node:path";
import { connect, dbTargetFromEnv, describeTarget } from "./lib/db";
import { dropStash, hasReadyStash, restoreCalls, stashCalls } from "./lib/keep-calls";
import { quietSampleData } from "./lib/sample-calls";

const ROOT = resolve(import.meta.dir, "..");

async function step(name: string, script: string, ...args: string[]): Promise<void> {
  console.log(`\n== ${name}`);
  const { exitCode } = await Bun.$`bun ${resolve(ROOT, "scripts", script)} ${args}`.cwd(ROOT).nothrow();
  if (exitCode !== 0) throw new Error(`${name} failed (exit ${exitCode})`);
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV === "production") throw new Error("refusing to reset a database when NODE_ENV=production");
  // Checked now: finding out after the tables are gone would leave a database nobody can sign in to.
  if ((process.env.DEV_STAFF_PASSWORD ?? "").length < 8) throw new Error("set DEV_STAFF_PASSWORD (at least 8 characters)");

  const args = process.argv.slice(2);
  const unknown = args.find((a) => a !== "--keep-calls" && !a.startsWith("--yes="));
  if (unknown) throw new Error(`unknown option ${unknown}`);
  const keepCalls = args.includes("--keep-calls");
  const target = dbTargetFromEnv();
  const name = describeTarget(target);

  const conn = await connect(target);
  try {
    const resuming = await hasReadyStash(conn);
    if (resuming && !keepCalls) throw new Error("an earlier --keep-calls run did not finish; run it again with --keep-calls (or drop table KEEP_READY to discard those calls)");

    console.log(`This DELETES everything in ${name}${keepCalls ? ", except the calls made by the app," : ""} and seeds it again.`);
    console.log("Stop the backend and core-sim first.");
    if (!keepCalls) console.log("Recording files in RustFS are not deleted; without their database rows they can no longer be played.");
    const answer = args.find((a) => a.startsWith("--yes="))?.slice("--yes=".length) ?? prompt(`Type ${name} to continue:`);
    if (answer !== name) throw new Error("not confirmed; nothing was changed");

    if (resuming) console.log("\n== Using the calls saved by the earlier run");
    else if (keepCalls) console.log(`\n== Saved ${await stashCalls(conn)} calls`);

    await step("Rebuild and seed", "run-sql.ts", "db/00-run-all.sql");
    await step("Migrate", "migrate.ts");
    await step("Sample transactions", "run-sql.ts", "db/08-transactions.sql");
    await step("Dev staff", "seed-dev-staff.ts");
    const { calls, agents } = await quietSampleData(conn);
    console.log(`\n== Cancelled ${calls} waiting sample calls, took ${agents} sample agents offline`);

    if (keepCalls) {
      console.log("\n== Restore the calls");
      for (const [table, rows] of Object.entries(await restoreCalls(conn))) console.log(`${table.padEnd(18)} ${rows}`);
      await dropStash(conn);
    }
    console.log(`\ndone: ${name} was reset`);
  } finally {
    await conn.close();
  }
}

try {
  await main();
} catch (err) {
  console.error(`error: ${(err as Error).message}`);
  process.exitCode = 1;
}
