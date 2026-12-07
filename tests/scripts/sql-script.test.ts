import { describe, expect, test } from "bun:test";
import { expandScript, parseScript, SqlScriptError } from "../../scripts/lib/sql-script";

const sqls = (text: string) =>
  parseScript(text, "t.sql").flatMap((item) => (item.kind === "include" ? [] : [item.sql]));

describe("parseScript", () => {
  test("splits statements on ; and records the line where each starts", () => {
    const items = parseScript("SELECT 1 FROM dual;\n\nSELECT 2\n  FROM dual;\n", "t.sql");
    expect(items).toEqual([
      { kind: "sql", sql: "SELECT 1 FROM dual", line: 1, file: "t.sql" },
      { kind: "sql", sql: "SELECT 2\n  FROM dual", line: 3, file: "t.sql" },
    ]);
  });

  test("drops -- and /* */ comments but keeps optimizer hints", () => {
    const out = sqls("-- header; with semicolon\nSELECT /* note; */ 1, /*+ INDEX(t) */ 2 FROM t; -- trailing\n/* only a comment; */");
    expect(out).toEqual(["SELECT  1, /*+ INDEX(t) */ 2 FROM t"]);
  });

  test("keeps ; and comment markers inside string literals", () => {
    const out = sqls("INSERT INTO t VALUES ('a;b -- not a comment /* x */', 'it''s; fine');\nSELECT 'x' FROM dual;");
    expect(out).toEqual(["INSERT INTO t VALUES ('a;b -- not a comment /* x */', 'it''s; fine')", "SELECT 'x' FROM dual"]);
  });

  test("handles q-quoted literals and quoted identifiers", () => {
    const out = sqls(`SELECT q'[it's; here]' AS "a;b" FROM dual;\nSELECT nq'!x;y!' FROM dual;`);
    expect(out).toEqual([`SELECT q'[it's; here]' AS "a;b" FROM dual`, `SELECT nq'!x;y!' FROM dual`]);
  });

  test("a PL/SQL block ends at a lone slash, not at the first ;", () => {
    const text = "BEGIN\n  x := 1;\n  y := 2;\nEND;\n/\nSELECT 1 FROM dual;";
    const items = parseScript(text, "t.sql");
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: "plsql", sql: "BEGIN\n  x := 1;\n  y := 2;\nEND;", line: 1 });
    expect(items[1]).toMatchObject({ kind: "sql", sql: "SELECT 1 FROM dual", line: 6 });
  });

  test("DECLARE blocks and stored program units are PL/SQL", () => {
    const text = [
      "DECLARE n NUMBER; BEGIN n := 1; END;\n/",
      "CREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END;\n/",
      "CREATE OR REPLACE EDITIONABLE TRIGGER trg BEFORE INSERT ON t BEGIN NULL; END;\n/",
      "CREATE OR REPLACE VIEW v AS SELECT 1 a FROM dual;",
    ].join("\n");
    expect(parseScript(text, "t.sql").map((i) => i.kind)).toEqual(["plsql", "plsql", "plsql", "sql"]);
  });

  test("a lone slash also runs a plain SQL statement without ;", () => {
    expect(sqls("SELECT 1 FROM dual\n/\nSELECT 2 FROM dual\n/")).toEqual(["SELECT 1 FROM dual", "SELECT 2 FROM dual"]);
  });

  test("the last statement may lack a terminator", () => {
    expect(sqls("SELECT 1 FROM dual")).toEqual(["SELECT 1 FROM dual"]);
  });

  test("ignores SQL*Plus commands, but not SET inside UPDATE", () => {
    const text = [
      "SET VERIFY OFF FEEDBACK OFF",
      "WHENEVER SQLERROR EXIT FAILURE",
      "PROMPT done; really",
      "COLUMN username FORMAT A12",
      "REM a remark",
      "UPDATE t",
      "SET a = 1;",
      "set serveroutput on",
    ].join("\n");
    expect(sqls(text)).toEqual(["UPDATE t\nSET a = 1"]);
  });

  test("reports @@file as an include item relative to the script", () => {
    const items = parseScript("@@01-ddl.sql\n@@sub/x\nSELECT 1 FROM dual;", "db/00.sql");
    expect(items[0]).toEqual({ kind: "include", path: "01-ddl.sql", line: 1, file: "db/00.sql" });
    expect(items[1]).toMatchObject({ kind: "include", path: "sub/x", line: 2 });
    expect(items[2]).toMatchObject({ kind: "sql", line: 3 });
  });

  test("a comment-only or empty script has no statements", () => {
    expect(parseScript("-- nothing\n/* here */\n\n", "t.sql")).toEqual([]);
  });

  test("fails with file and line on an unterminated string or comment", () => {
    expect(() => parseScript("SELECT 1 FROM dual;\nSELECT 'oops FROM dual;", "t.sql")).toThrow(SqlScriptError);
    try {
      parseScript("SELECT 1 FROM dual;\n/* never closed", "t.sql");
      throw new Error("expected failure");
    } catch (err) {
      expect(err).toBeInstanceOf(SqlScriptError);
      expect((err as SqlScriptError).message).toContain("t.sql:2");
    }
  });

  test("handles CRLF line endings", () => {
    const items = parseScript("SELECT 1 FROM dual;\r\nSELECT 2 FROM dual;\r\n", "t.sql");
    expect(items.map((i) => (i.kind === "include" ? "" : i.sql))).toEqual(["SELECT 1 FROM dual", "SELECT 2 FROM dual"]);
  });
});

describe("expandScript", () => {
  const files: Record<string, string> = {
    "/db/00.sql": "@@a.sql\nSELECT 0 FROM dual;\n@@sub/b",
    "/db/a.sql": "SELECT 'a' FROM dual;",
    "/db/sub/b.sql": "SELECT 'b' FROM dual;\n@@c.sql",
    "/db/sub/c.sql": "SELECT 'c' FROM dual;",
  };
  const read = async (path: string) => {
    const text = files[path];
    if (text === undefined) throw new Error(`no such file ${path}`);
    return text;
  };

  test("inlines includes in order, relative to the including file", async () => {
    const out = await expandScript("/db/00.sql", read);
    expect(out.map((s) => `${s.file}:${s.line}:${s.sql}`)).toEqual([
      "/db/a.sql:1:SELECT 'a' FROM dual",
      "/db/00.sql:2:SELECT 0 FROM dual",
      "/db/sub/b.sql:1:SELECT 'b' FROM dual",
      "/db/sub/c.sql:1:SELECT 'c' FROM dual",
    ]);
  });

  test("rejects an include cycle", async () => {
    const cyc = async (path: string) => (path === "/x/a.sql" ? "@@b.sql" : "@@a.sql");
    await expect(expandScript("/x/a.sql", cyc)).rejects.toThrow(/cycle/i);
  });

  test("names the including file and line when an include is missing", async () => {
    await expect(expandScript("/db/00.sql", async (p) => (p === "/db/00.sql" ? "\n@@missing.sql" : read(p)))).rejects.toThrow(
      /00\.sql:2/,
    );
  });
});
