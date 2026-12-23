import { describe, expect, test } from "bun:test";
import { KEPT_TABLES, restoreStatement, stashStatements, STASH_READY, unknownReferences } from "../../scripts/lib/keep-calls";

const kept = (table: string) => KEPT_TABLES.find((t) => t.table === table)!;

describe("restoreStatement", () => {
  test("leaves the old id out, keeps the old order and looks every reference up by its natural key", () => {
    const sql = restoreStatement(kept("CALL_EVENT"), ["ID", "CALL_ID", "EVENT_TYPE", "ACTOR_ID"]);
    expect(sql).toStartWith("INSERT INTO CALL_EVENT (CALL_ID, EVENT_TYPE, ACTOR_ID) SELECT ");
    expect(sql).toContain("n.call_uuid = o.call_uuid WHERE o.id = k.CALL_ID");
    expect(sql).toContain("n.email = o.email WHERE o.id = k.ACTOR_ID");
    expect(sql).toEndWith("FROM KEEP_CALL_EVENT k ORDER BY k.id");
  });

  test("a table keyed by its call has no id of its own", () => {
    expect(restoreStatement(kept("CALL_RECORDING"), ["CALL_ID", "STORAGE_PATH"])).toEndWith("ORDER BY k.call_id");
  });
});

describe("stashStatements", () => {
  test("only app calls are saved, and the ready marker is written last", () => {
    const statements = stashStatements();
    expect(statements[0]).toBe("CREATE TABLE KEEP_CALL_SESSION AS SELECT * FROM CALL_SESSION WHERE call_uuid NOT LIKE 'SIM-%' AND call_uuid NOT LIKE 'UJI-%'");
    expect(statements.at(-1)).toContain(`CREATE TABLE ${STASH_READY}`);
  });

  test("every staff reference decides which accounts are saved", () => {
    const staff = stashStatements().find((s) => s.startsWith("CREATE TABLE keep_staff_user"))!;
    for (const { table, refs } of KEPT_TABLES) {
      for (const [column, parent] of Object.entries(refs)) {
        if (parent === "STAFF") expect(staff).toContain(`SELECT ${column} FROM KEEP_${table}`);
      }
    }
  });
});

describe("unknownReferences", () => {
  test("accepts the known foreign keys and ignores unrelated tables", () => {
    expect(
      unknownReferences([
        { table: "CALL_SESSION", column: "AGENT_ID", parent: "AGENT" },
        { table: "RECORDING_CONSENT", column: "TEXT_VERSION", parent: "CONSENT_TEXT" },
        { table: "CB_CARD", column: "ACCOUNT_ID", parent: "CB_ACCOUNT" },
      ]),
    ).toEqual([]);
  });

  test("reports a new column on a kept table and a new table that points at one", () => {
    expect(
      unknownReferences([
        { table: "TICKET", column: "CLOSED_BY", parent: "STAFF_USER" },
        { table: "CALL_NOTE", column: "CALL_ID", parent: "CALL_SESSION" },
      ]),
    ).toEqual(["TICKET.CLOSED_BY -> STAFF_USER", "CALL_NOTE.CALL_ID -> CALL_SESSION"]);
  });
});
