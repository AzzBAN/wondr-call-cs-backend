# Failed Transaction Call Reason Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a caller start a call with the reason `FAILED_TRANSACTION` ("Gagal Transaksi"), served with queue priority.

**Architecture:** Add the value to the entity's reason list and export one `PRIORITY_CALL_REASONS` list, so the entity, SQL and dashboard stop repeating the priority reasons by hand. A V12 migration widens the database CHECK.

**Tech Stack:** Bun, TypeScript, Express 5, Oracle, `bun:test`.

**Spec:** `docs/superpowers/specs/2026-12-27-failed-transaction-call-reason-design.md`

## Global Constraints

- API and database value: `FAILED_TRANSACTION`. Client label: `Gagal Transaksi`.
- Priority exactly like `BLOCK_CARD` and `FRAUD_REPORT` (`missedEmergencyMs`, 180 s; dashboard `EMERGENCY`).
- Ticket category `TRANSACTION_DISPUTE`; its default priority stays `MEDIUM`.
- Verification and protective-action rules do not change.
- `bun run typecheck` and `bun test` pass before finishing.
- Commit only if the user has asked for commits.

## Review Focus

- A database still at V11: startup must fail with "run `bun run db:migrate`", not a 500 on the first such call (Task 2).
- Running V12 again, or after a partial run: must succeed and keep every old reason (Task 2).
- A failed-transaction call queued behind older `GENERAL` calls: dispatched first (Task 1).
- A failed-transaction call and an older fraud call: the older one goes first (Task 1, same tier).
- A logged-in caller picking the new reason in the mock: sees the priority hint and "Gagal Transaksi", not a blank label (Task 3).

---

### Task 1: Domain reason, priority and ticket category

**Files:**
- Modify: `src/entities/call/call-session.entity.ts:27-33`, `src/entities/ticket/ticket.entity.ts` (`categoryForCallReason`), `src/repositories/call-sessions.repo.ts` (`PRIORITY`, `findQueuedSince`, doc comments), `src/repositories/dashboard.repo.ts:76`, `src/use-cases/dashboard.use-cases.ts:114`, comments in `src/use-cases/call.use-cases.ts`, `.env.example:116`
- Test: `tests/entities/call-session.entity.test.ts`, `tests/entities/ticket.entity.test.ts`, `tests/use-cases/call.use-cases.test.ts`, `tests/use-cases/dashboard.use-cases.test.ts`, `tests/repositories/call-sessions.repo.test.ts`

**Interfaces:**
- Produces: `PRIORITY_CALL_REASONS: readonly CallReason[]` = `["BLOCK_CARD", "FRAUD_REPORT", "FAILED_TRANSACTION"]`, exported from the call entity. `isPriorityReason` reads it. The repositories build their SQL `IN (...)` list from it; `dashboard.use-cases.ts` uses `isPriorityReason`.

- [ ] **Step 1: Write the failing tests**

```ts
// call-session.entity.test.ts
test("FAILED_TRANSACTION is a priority reason", () => {
  expect(isPriorityReason("FAILED_TRANSACTION")).toBe(true);
});

// ticket.entity.test.ts, in "the category follows the call reason"
expect(categoryForCallReason("FAILED_TRANSACTION")).toBe("TRANSACTION_DISPUTE");

// call-sessions.repo.test.ts
test("the timeout sweep treats FAILED_TRANSACTION as an emergency", async () => {
  const { calls, repo } = fakeQuery({ rows: [] });
  await repo.findQueuedSince(tx, { emergency: T0, standard: T0 });
  expect(calls[0]!.sql.match(/'FAILED_TRANSACTION'/g)).toHaveLength(2);
});
```

In `call.use-cases.test.ts`:
- Extend the "calls waiting longer than their limit are MISSED" test: add a `FAILED_TRANSACTION` call (`callUuid: "G-4"`, `deviceId: "dev-5"`); the count at 181 s becomes `3` and that call is `MISSED`.
- Add "a FAILED_TRANSACTION call is dispatched before an older GENERAL call, after an older FRAUD_REPORT call", using the same setup as the priority test near line 1043.

In `dashboard.use-cases.test.ts`, add to the queue-head test a fifth entry `E`, position 5, `FAILED_TRANSACTION`, expected `priority: "EMERGENCY"`.

- [ ] **Step 2: Run `bun test tests/entities tests/use-cases tests/repositories`.** Expected: the new assertions FAIL.
- [ ] **Step 3: Implement** the reason in `CALL_REASONS`, `PRIORITY_CALL_REASONS`, the `categoryForCallReason` case, and replace every hand-written priority list in the files above.
- [ ] **Step 4: Run `bun test && bun run typecheck`.** Expected: all pass.
- [ ] **Step 5: Commit** `feat(call): add the FAILED_TRANSACTION call reason with queue priority`

### Task 2: Migration V12

**Files:**
- Create: `db/migrations/V12__failed_transaction_reason.sql`
- Modify: `src/schema-version.ts:3-4` (`REQUIRED_SCHEMA_VERSION = 12`, comment), `CLAUDE.md` (the `V1..V11` mentions, a status row), `db/docs/data-dictionary.md:72`, `db/docs/db-spec.md` (lines 161, 387, 474, 756-797)
- Test: `tests/scripts/migrations.test.ts` (existing parity test)

- [ ] **Step 1: Set `REQUIRED_SCHEMA_VERSION = 12` and run `bun test tests/scripts`.** Expected: the parity test FAILS (newest file is V11).
- [ ] **Step 2: Write the migration** with the `widen` procedure pattern from `V11__transaction_check.sql` (section 3): table `call_session`, constraint `ck_call_session_call_reason`, marker `FAILED_TRANSACTION`, check `call_reason IN ('GENERAL','LOGIN_ISSUE','BLOCK_CARD','FRAUD_REPORT','FAILED_TRANSACTION')`. End the block with `/`. Header comment in Indonesian like the other migrations. It changes no data and is safe to rerun.
- [ ] **Step 3: Run `bun test tests/scripts`.** Expected: PASS.
- [ ] **Step 4: Verify on the local Oracle:** `bun run db:migrate`, then `bun run db:status` shows V12 applied. If Oracle is not running, report this step as not done.
- [ ] **Step 5: Commit** `feat(db): allow FAILED_TRANSACTION as a call reason`

### Task 3: Mock screens

**Files:**
- Modify: `mock/client.ts` (type line 25, `CALL_REASON_LABELS`, `isPriorityReason`), `mock/client.html` (guest reason buttons near line 117, `#authReason` near line 182), `mock/agent.ts` (type line 28, `isPriorityCallReason`, `categoryForCallReason`), `mock/agent.html:811`

- [ ] **Step 1: Add the value.** Label `Gagal Transaksi (Darurat)`, matching the other priority labels. Guest button: class `reason-btn priority`, title `Gagal Transaksi`, subtitle `Jalur prioritas · transaksi gagal, dana terpotong`, placed after "Lapor penipuan". Select option: `Gagal transaksi (darurat, prioritas)`. KPI subtitle: `BLOCK_CARD / FRAUD_REPORT / FAILED_TRANSACTION`.
- [ ] **Step 2: Run `bun run typecheck && bun test tests/mock`.** Expected: PASS.
- [ ] **Step 3: Check in the browser** (`bun run dev:all`, `bun run dev:mock`): a guest and a logged-in call with the new reason show the priority badge and label, and the agent's ticket drawer pre-fills `TRANSACTION_DISPUTE`.
- [ ] **Step 4: Commit** `feat(mock): offer Gagal Transaksi as a call reason`

### Task 4: API and product docs

**Files:**
- Modify: `docs/openapi.yaml:2885`, `docs/api-contract.md` (lines 381, 447), `docs/realtime-api.md:358`, `docs/PRD.md` (lines 31, 182, 213, 289), `docs/Features.md` (lines 3, 6, 22), `README.md` (lines 97, 121, 238), `postman/wondr-call-cs.postman_collection.json:750`

- [ ] **Step 1: Add `FAILED_TRANSACTION`** to each reason list and priority list, in the language of the surrounding text.
- [ ] **Step 2: Run `grep -rn "FRAUD_REPORT\b" docs/openapi.yaml docs/api-contract.md docs/realtime-api.md docs/PRD.md docs/Features.md README.md`.** Expected: every line that lists reasons also names `FAILED_TRANSACTION`.
- [ ] **Step 3: Commit** `docs: describe the FAILED_TRANSACTION call reason`
