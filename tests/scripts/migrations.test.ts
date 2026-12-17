import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  BASE_TABLES,
  checksumOf,
  parseMigrationFileName,
  planMigrations,
  type HistoryRow,
  type MigrationFile,
} from "../../scripts/lib/migrations";
import { parseScript } from "../../scripts/lib/sql-script";
import { REQUIRED_SCHEMA_VERSION } from "../../src/schema-version";

const file = (version: number, sum = `sum${version}`): MigrationFile => ({ version, name: `m${version}`, checksum: sum });
const row = (version: number, status: HistoryRow["status"] = "APPLIED", sum = `sum${version}`): HistoryRow => ({
  version,
  name: `m${version}`,
  checksum: sum,
  status,
});
const allBase = new Set(BASE_TABLES);
const plan = (files: MigrationFile[], history: HistoryRow[], tables: Set<string> = new Set()) =>
  planMigrations({ files, history, existingTables: tables });

describe("parseMigrationFileName", () => {
  test("reads version and name", () => {
    expect(parseMigrationFileName("V3__voip_consent.sql")).toEqual({ version: 3, name: "voip_consent" });
    expect(parseMigrationFileName("V12__x.sql")).toEqual({ version: 12, name: "x" });
  });
  test("rejects other names", () => {
    for (const bad of ["V1_init.sql", "v1__init.sql", "V0__x.sql", "V01__x.sql", "V1__Init.sql", "V1__x.txt", "README.md", "V1__.sql"]) {
      expect(parseMigrationFileName(bad)).toBeNull();
    }
  });
});

describe("checksumOf", () => {
  test("is SHA-256 hex and ignores line-ending style", () => {
    expect(checksumOf("a\nb\n")).toMatch(/^[0-9a-f]{64}$/);
    expect(checksumOf("a\r\nb\r\n")).toBe(checksumOf("a\nb\n"));
    expect(checksumOf("a\nb\n")).not.toBe(checksumOf("a\nc\n"));
  });
});

describe("planMigrations", () => {
  test("an empty database applies every file in order", () => {
    const p = plan([file(2), file(1), file(3)], []);
    expect(p.errors).toEqual([]);
    expect(p.steps.map((s) => [s.version, s.action])).toEqual([[1, "APPLY"], [2, "APPLY"], [3, "APPLY"]]);
  });

  test("a database that has the base tables but no history baselines V1 and applies the rest", () => {
    const p = plan([file(1), file(2)], [], allBase);
    expect(p.steps.map((s) => [s.version, s.action])).toEqual([[1, "BASELINE"], [2, "APPLY"]]);
  });

  test("a half-built base is not baselined: V1 runs and completes it", () => {
    const some = new Set(BASE_TABLES.slice(0, 3));
    expect(plan([file(1)], [], some).steps[0]?.action).toBe("APPLY");
  });

  test("with V1 already recorded, base tables never trigger another baseline", () => {
    const p = plan([file(1), file(2)], [row(1)], allBase);
    expect(p.steps.map((s) => [s.version, s.action])).toEqual([[1, "SKIP"], [2, "APPLY"]]);
  });

  test("everything applied is a no-op, baselined rows count as applied", () => {
    const p = plan([file(1), file(2)], [row(1, "BASELINE"), row(2)], allBase);
    expect(p.errors).toEqual([]);
    expect(p.steps.map((s) => s.action)).toEqual(["SKIP", "SKIP"]);
  });

  test("a changed checksum of an applied file is an error", () => {
    const p = plan([file(1), file(2, "edited")], [row(1), row(2)]);
    expect(p.errors).toHaveLength(1);
    expect(p.errors[0]).toMatch(/V2/);
    expect(p.errors[0]).toMatch(/changed/i);
  });

  test("a changed checksum of a baselined file is an error too", () => {
    expect(plan([file(1, "edited")], [row(1, "BASELINE")], allBase).errors).toHaveLength(1);
  });

  test("a FAILED version is retried, even when the file was fixed since", () => {
    const p = plan([file(1), file(2, "fixed")], [row(1), row(2, "FAILED", "old")]);
    expect(p.errors).toEqual([]);
    expect(p.steps.map((s) => s.action)).toEqual(["SKIP", "RETRY"]);
  });

  test("a gap in the file versions is an error", () => {
    const p = plan([file(1), file(3)], []);
    expect(p.errors.join("\n")).toMatch(/gap|missing V2/i);
  });

  test("versions must start at 1", () => {
    expect(plan([file(2)], []).errors.join("\n")).toMatch(/V1/);
  });

  test("duplicate versions are an error", () => {
    expect(plan([file(1), { ...file(1), name: "other" }], []).errors.join("\n")).toMatch(/duplicate/i);
  });

  test("an applied version whose file is gone is an error", () => {
    expect(plan([file(1)], [row(1), row(2)]).errors.join("\n")).toMatch(/V2.*no file|no file.*V2/i);
  });

  test("a pending version below an applied one is an error (out of order)", () => {
    const p = plan([file(1), file(2), file(3)], [row(1), row(3)]);
    expect(p.errors.join("\n")).toMatch(/V2.*before|out of order/i);
  });

  test("a pending version after a FAILED one is still planned, after the retry", () => {
    const p = plan([file(1), file(2), file(3)], [row(1), row(2, "FAILED")]);
    expect(p.steps.map((s) => s.action)).toEqual(["SKIP", "RETRY", "APPLY"]);
  });
});

describe("db/migrations on-disk parity", () => {
  test("every file in db/migrations parses cleanly, is contiguous from V1, and matches REQUIRED_SCHEMA_VERSION", () => {
    const dir = resolve(import.meta.dir, "../../db/migrations");
    const entries = readdirSync(dir).filter((f) => !f.startsWith(".")).sort();
    const files: MigrationFile[] = [];

    for (const name of entries) {
      const parsed = parseMigrationFileName(name);
      expect(parsed, `Invalid migration filename: ${name}`).not.toBeNull();
      const text = readFileSync(resolve(dir, name), "utf8");
      const statements = parseScript(text, name);
      expect(statements.length, `${name} should contain SQL statements`).toBeGreaterThan(0);
      files.push({ version: parsed!.version, name: parsed!.name, checksum: checksumOf(text) });
    }

    const planned = planMigrations({ files, history: [], existingTables: new Set() });
    expect(planned.errors).toEqual([]);
    expect(Math.max(...files.map((f) => f.version))).toBe(REQUIRED_SCHEMA_VERSION);
  });
});
