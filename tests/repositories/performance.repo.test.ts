import { expect, test } from "bun:test";
import { makePerformanceRepository } from "../../src/repositories/performance.repo";
import type { Query } from "../../src/repositories/types";

const D = (day: number) => new Date(Date.UTC(2026, 11, day));

function setup(rows: object[] = []) {
  const calls: { sql: string; binds: Record<string, unknown> }[] = [];
  const query = (async (sql: string, binds: Record<string, unknown>) => {
    calls.push({ sql, binds });
    return { rows };
  }) as unknown as Query;
  return { calls, repo: makePerformanceRepository({ query }) };
}

test("counts ENDED calls only, and a cancelled ticket does not count", async () => {
  const { calls, repo } = setup();
  await repo.handledCalls({ edges: [D(1), D(2)], agentId: null });
  expect(calls[0]!.sql).toContain("cs.status = 'ENDED'");
  expect(calls[0]!.sql).toContain("t.status <> 'CANCELLED'");
});

test("every bind is used in the statement and every placeholder is bound", async () => {
  for (const agentId of [null, 7]) {
    const { calls, repo } = setup();
    await repo.handledCalls({ edges: [D(1), D(2), D(3), D(4)], agentId });
    const { sql, binds } = calls[0]!;
    const placeholders = new Set([...sql.matchAll(/:([a-z]\w*)/gi)].map((m) => m[1]!));
    expect([...placeholders].sort()).toEqual(Object.keys(binds).sort());
    expect(binds.agentId).toBe(agentId === null ? undefined : 7);
  }
});

test("maps a row to a group", async () => {
  const { repo } = setup([{ SLICE: 1, AGENT_ID: 7, FULL_NAME: "Rina", EMPLOYEE_CODE: "AGT-000007", CALL_REASON: "GENERAL", CALLS: 3, WITH_TICKET: 1, TIMED_CALLS: 2, DURATION_SUM: null }]);
  expect(await repo.handledCalls({ edges: [D(1), D(2), D(3)], agentId: null })).toEqual([
    { slice: 1, agent: { id: 7, fullName: "Rina", employeeCode: "AGT-000007" }, callReason: "GENERAL", calls: 3, withTicket: 1, timedCalls: 2, durationSecSum: 0 },
  ]);
});
