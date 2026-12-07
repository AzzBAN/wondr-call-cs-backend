// DEV_STAFF_PASSWORD='...' bun run db:seed-dev-staff
// Creates/updates four loginable dev accounts (the seed's placeholder hashes cannot log in).
// Re-running resets their password and keeps their ids.
import oracledb from "oracledb";
import { connect, dbTargetFromEnv, describeTarget } from "./lib/db";
import { bcryptPasswordHasher } from "../src/shared/password";

type DevAccount = { email: string; fullName: string; role: "AGENT" | "SUPERVISOR" | "ADMIN"; employeeCode: string | null };

const ACCOUNTS: DevAccount[] = [
  { email: "agent1@dev.local", fullName: "Dev Agent 1", role: "AGENT", employeeCode: "DEV-AGENT-01" },
  { email: "agent2@dev.local", fullName: "Dev Agent 2", role: "AGENT", employeeCode: "DEV-AGENT-02" },
  { email: "supervisor@dev.local", fullName: "Dev Supervisor", role: "SUPERVISOR", employeeCode: null },
  { email: "admin@dev.local", fullName: "Dev Admin", role: "ADMIN", employeeCode: null },
];

if (process.env.NODE_ENV === "production") {
  console.error("error: refusing to create dev accounts when NODE_ENV=production");
  process.exit(1);
}
const password = process.env.DEV_STAFF_PASSWORD ?? "";
if (password.length < 8) {
  console.error("error: set DEV_STAFF_PASSWORD (at least 8 characters)");
  process.exit(1);
}

const target = dbTargetFromEnv();
console.log(`target: ${describeTarget(target)}`);
const conn = await connect(target);
try {
  for (const account of ACCOUNTS) {
    const passwordHash = await bcryptPasswordHasher.hash(password);
    const found = await conn.execute<{ ID: number; ROLE: string }>("SELECT id, role FROM staff_user WHERE email = :email", { email: account.email });
    const existing = found.rows?.[0];
    let id: number;
    if (existing) {
      // The role never changes: calls reference the AGENT row (CLAUDE.md, Staff rules).
      if (existing.ROLE !== account.role) throw new Error(`${account.email} exists with role ${existing.ROLE}, expected ${account.role}`);
      id = existing.ID;
      await conn.execute(
        `UPDATE staff_user SET full_name = :fullName, password_hash = :passwordHash, is_active = 1,
                updated_at = SYS_EXTRACT_UTC(SYSTIMESTAMP) WHERE id = :id`,
        { fullName: account.fullName, passwordHash, id },
      );
    } else {
      const inserted = await conn.execute<{ id: number[] }>(
        `INSERT INTO staff_user (full_name, email, password_hash, role, is_active, created_at, updated_at)
         VALUES (:fullName, :email, :passwordHash, :role, 1, SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP))
         RETURNING id INTO :id`,
        { fullName: account.fullName, email: account.email, passwordHash, role: account.role, id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } },
      );
      id = (inserted.outBinds as { id: number[] }).id[0]!;
    }
    if (account.employeeCode) {
      const agent = await conn.execute("SELECT 1 FROM agent WHERE user_id = :id", { id });
      if (agent.rows?.length) {
        await conn.execute("UPDATE agent SET employee_code = :code WHERE user_id = :id", { code: account.employeeCode, id });
      } else {
        await conn.execute(
          `INSERT INTO agent (user_id, employee_code, availability, status_changed_at, created_at)
           VALUES (:id, :code, 'OFFLINE', SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP))`,
          { id, code: account.employeeCode },
        );
      }
    }
    console.log(`${existing ? "updated" : "created"}: ${account.email} (${account.role}, id ${id})`);
  }
  await conn.commit();
} catch (err) {
  await conn.rollback().catch(() => undefined);
  console.error(`error: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await conn.close();
}
