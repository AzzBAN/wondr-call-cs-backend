import { describe, expect, test } from "bun:test";
import { CallSession } from "../../src/entities/call/call-session.entity";
import { makeCallSessionRepository } from "../../src/repositories/call-sessions.repo";
import type { Query, Tx } from "../../src/repositories/types";

const T0 = new Date("2026-12-02T08:00:00Z");
const tx = {} as Tx;
const POS = { latitude: -6.2, longitude: 106.8, accuracy: null, capturedAt: T0 };

/** Records every statement and answers each with `result`. */
function fakeQuery(result: object = { rowsAffected: 1 }) {
  const calls: { sql: string; binds: Record<string, unknown> }[] = [];
  const query = (async (sql: string, binds: Record<string, unknown>) => {
    calls.push({ sql, binds });
    return result;
  }) as unknown as Query;
  return { calls, repo: makeCallSessionRepository({ query }) };
}

const storedCall = () => {
  const call = CallSession.startAuthenticated({ customerId: 1, deviceId: "dev-1", callReason: "GENERAL", now: T0 });
  call.pullEvents();
  call.markSaved(5);
  return call;
};

describe("caller location SQL", () => {
  test("a re-share writes all five location columns, even the ones that did not change", async () => {
    const { calls, repo } = fakeQuery();
    const call = storedCall();
    call.shareLocation(POS, T0);
    await repo.save(tx, call);
    calls.length = 0;

    call.shareLocation({ ...POS, longitude: 107 }, T0);
    await repo.save(tx, call);

    for (const column of ["latitude", "longitude", "accuracy", "captured_at", "shared_at"]) {
      expect(calls[0]!.sql).toContain(`location_${column} = :set_`);
    }
  });

  test("the first share only updates a row that has no location yet, so it is recorded once", async () => {
    const { calls, repo } = fakeQuery();
    const call = storedCall();

    call.shareLocation(POS, T0);
    await repo.save(tx, call);
    expect(calls[0]!.sql).toContain("AND location_shared_at IS NULL");
    expect(calls[0]!.binds).toMatchObject({ set_locationLatitude: -6.2, set_locationLongitude: 106.8, set_locationSharedAt: T0 });

    calls.length = 0;
    call.shareLocation(POS, new Date(T0.getTime() + 1000));
    await repo.save(tx, call);
    expect(calls[0]!.sql).not.toContain("location_shared_at IS NULL");
  });

  test("a lost first share is a conflict, and no event is written", async () => {
    const { calls, repo } = fakeQuery({ rowsAffected: 0 });
    const call = storedCall();
    call.shareLocation(POS, T0);

    await expect(repo.save(tx, call)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(calls).toHaveLength(1);
  });

  test("findLocation maps the columns, and is null for an unknown call", async () => {
    const row = { LOCATION_LATITUDE: -6.2, LOCATION_LONGITUDE: 106.8, LOCATION_ACCURACY: null, LOCATION_CAPTURED_AT: T0, LOCATION_SHARED_AT: T0 };

    expect(await fakeQuery({ rows: [row] }).repo.findLocation("CALL-1")).toEqual({ ...POS, sharedAt: T0 });
    expect(await fakeQuery({ rows: [] }).repo.findLocation("CALL-1")).toBeNull();
  });
});

describe("priority call reasons", () => {
  test("the timeout sweep treats FAILED_TRANSACTION as an emergency", async () => {
    const { calls, repo } = fakeQuery({ rows: [] });
    await repo.findQueuedSince(tx, { emergency: T0, standard: T0 });
    expect(calls[0]!.sql.match(/'FAILED_TRANSACTION'/g)).toHaveLength(2);
  });
});
