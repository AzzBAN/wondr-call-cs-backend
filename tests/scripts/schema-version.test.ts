import { describe, expect, test } from "bun:test";
import { assertSchemaCurrent, REQUIRED_SCHEMA_VERSION } from "../../src/schema-version";

const newest = (value: number | null) => async () => ({ rows: [{ NEWEST: value }] });

describe("assertSchemaCurrent", () => {
  test("passes at the required version and above", async () => {
    await assertSchemaCurrent(newest(REQUIRED_SCHEMA_VERSION));
    await assertSchemaCurrent(newest(REQUIRED_SCHEMA_VERSION + 1));
  });

  test("names db:migrate when the schema is behind or nothing is applied", async () => {
    await expect(assertSchemaCurrent(newest(REQUIRED_SCHEMA_VERSION - 1))).rejects.toThrow(/bun run db:migrate/);
    await expect(assertSchemaCurrent(newest(null))).rejects.toThrow(/version 0/);
  });

  test("names db:migrate when the history table does not exist", async () => {
    const missing = async () => {
      throw Object.assign(new Error("ORA-00942: table or view does not exist"), { errorNum: 942 });
    };
    await expect(assertSchemaCurrent(missing)).rejects.toThrow(/SCHEMA_MIGRATION is missing.*bun run db:migrate/);
  });

  test("passes other database errors through untouched", async () => {
    const down = async () => {
      throw Object.assign(new Error("ORA-12541: no listener"), { errorNum: 12541 });
    };
    await expect(assertSchemaCurrent(down)).rejects.toThrow(/ORA-12541/);
  });
});
