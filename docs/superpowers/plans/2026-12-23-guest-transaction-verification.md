# Transaction Check Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Before blocking a card or reporting fraud for a guest, the agent must look up the caller's recent transactions and confirm the caller knows them.

**Architecture:** `POST /mb/customers/{cif}/transactions/lookup` in `core-sim` reads a new `CB_TRANSACTION` table. The backend adds a lookup and a decision use case; two nullable timestamps on `CALL_SESSION` hold the progress, and `CallSession.assertCanPerform` enforces the rule. The mock's Customer 360 panel becomes a three-step flow, and a guide explains the behaviour to the frontend team.

**Tech Stack:** Bun, Express 5, Oracle (`oracledb`), zod, plain TypeScript mock.

**Spec:** `docs/superpowers/specs/2026-12-23-guest-transaction-verification-design.md`

## Global Constraints

- Branch `feat/transaction-check` from `main`. Never stage `checkpoint2.txt` or `docs/promo-video/`.
- `CLAUDE.md`, `db/README.md`, `scripts/db-reset.ts` and `scripts/lib/sample-calls.ts` hold uncommitted work by the user. The user must commit it before Task 1 starts. Do not mix it into these commits.
- The rule follows the action, never `callReason`. Logged-in callers are never checked. Tickets need only the three questions.
- `POST /api/calls/:uuid/verify` keeps its request and response.
- Failures in every step share `MAX_VERIFICATION_ATTEMPTS` (3) per call.
- Account numbers, card digits and transactions never reach CS tables, `CALL_EVENT.detail` or any log.
- The lookup returns the newest 10 transactions from the last 90 days, without a balance.
- Follow the layer rules in `CLAUDE.md`. `bun run typecheck` and `bun test` pass before every commit.

## Review Focus

1. The agent types the account number with spaces or dashes → it is accepted. (Task 4)
2. The 4 digits match two cards on the same account → each transaction appears once. (Task 2)
3. Core banking is down during the lookup → `502`, no attempt is used, and a retry works. (Task 3)
4. The caller hangs up during the lookup → `409`, and no transactions are returned. (Task 3)
5. A `call_state` event arrives while the list is open in the mock → the list and typed input stay. (Task 5)

---

### Task 1: Entity, migration, repository and seed

**Files:**
- Create: `db/migrations/V11__transaction_check.sql`, `db/08-transactions.sql`
- Modify: `src/entities/call/call-session.entity.ts`, `call-session.events.ts`, `call.errors.ts`; `src/repositories/call-sessions.repo.ts`; `src/schema-version.ts` (→ 11); `db/00-drop-extensions.sql`; `scripts/db-reset.ts`
- Test: `tests/entities/call-session.entity.test.ts`

**Interfaces produced:**

```ts
// call-session.entity.ts
export type TransactionLookupVia = "ACCOUNT" | "CARD";
// CallSessionState gains: transactionsViewedAt, transactionsConfirmedAt: Date | null
// CallSessionSummary gains: transactionCheckPassed: boolean   (= transactionsConfirmedAt !== null)
assertCanCheckTransactions(agentId: number): void
recordTransactionsViewed(agentId: number, view: { via: TransactionLookupVia; count: number }, now: Date): void
recordTransactionLookupFailure(agentId: number, now: Date): void
recordTransactionDecision(agentId: number, confirmed: boolean, now: Date): void
get transactionCheckPassed(): boolean

// call.errors.ts
TransactionCheckRequired  // code "TRANSACTION_CHECK_REQUIRED", "Confirm the caller's recent transactions first"
TransactionsNotViewed     // code "TRANSACTIONS_NOT_VIEWED", "Look up the caller's recent transactions first"

// CALL_EVENT_TYPES gains "TRANSACTIONS_VIEWED", "TRANSACTIONS_CONFIRMED"
```

- [ ] **Step 1: Write the failing entity tests** in `describe("transaction check")`. `verifiedGuest()` is `ongoingGuest()` plus `recordVerificationSuccess(AGENT, 42, at(30))` and `pullEvents()`.
  - `"a verified guest needs the check for cards and fraud"`: `assertCanPerform` throws `TransactionCheckRequired` for both `BLOCK_CARD` and `REPORT_FRAUD`, and still throws after `recordTransactionsViewed`; after `recordTransactionDecision(AGENT, true, …)` neither throws and `transactionCheckPassed` is `true`.
  - `"the call reason does not matter"`: a guest call with reason `GENERAL` throws `TransactionCheckRequired` too.
  - `"a logged-in caller needs no check"`: `assertCanPerform` does not throw, and `assertCanCheckTransactions` throws `VerificationNotRequired`.
  - `"tickets need only the three questions"`: `verifiedGuest().assertCanCreateStaffTicket()` does not throw.
  - `"events carry no values"`: view `{ via: "CARD", count: 3 }` then confirm gives `TRANSACTIONS_VIEWED` with detail `"via=CARD;count=3"` and `TRANSACTIONS_CONFIRMED` with detail `null`.
  - `"failures share one limit"`: one `recordVerificationFailure`, then success, one `recordTransactionLookupFailure`, a view, and `recordTransactionDecision(AGENT, false, …)` → `verificationStatus` is `FAILED`, `failedVerificationCount` is 3, and the details are `"attempt 1 of 3;step=IDENTITY"`, `"attempt 2 of 3;step=LOOKUP"`, `"attempt 3 of 3;step=TRANSACTIONS"`. Then `assertCanCheckTransactions` throws `VerificationLimitReached`, and `assertCanPerform` and `assertCanCreateStaffTicket` throw `CallerNotVerified`.
  - `"a decision needs a list"`: without a view it throws `TransactionsNotViewed`; also after a "doesn't match", and after a view followed by a failed lookup.
  - `"who and when"`: unverified guest → `CallerNotVerified`; other agent → `AgentNotAssigned`; not ongoing → `CallNotOngoing`; already confirmed → `VerificationNotRequired`.
- [ ] **Step 2: Run** `bun test tests/entities/call-session.entity.test.ts`. Expected: the new tests fail because the methods do not exist.
- [ ] **Step 3: Implement the entity.** All three failure methods use one private function that counts, emits and sets `FAILED`. Any failure clears `transactionsViewedAt`. `assertCanPerform` throws `TransactionCheckRequired` when the status is `VERIFIED` and `transactionsConfirmedAt` is null. Add `transactionCheckPassed` to `toCallSessionSummary`.
- [ ] **Step 4: Update existing tests** that the new rule or field changes: the three `"attempt N of 3"` details gain `;step=IDENTITY`; tests where a verified guest blocks a card first view and confirm; `CallSessionSummary` fixtures gain `transactionCheckPassed: false` (`bun run typecheck` lists them).
- [ ] **Step 5: Write `V11__transaction_check.sql`** in V9's style (Indonesian header, safe to run again):
  - `CB_TRANSACTION`: `id` identity PK, `account_id NUMBER(19) NOT NULL` FK to `CB_ACCOUNT`, `occurred_at TIMESTAMP NOT NULL`, `amount NUMBER(15,2) NOT NULL` with `CHECK (amount > 0)`, `direction VARCHAR2(6) NOT NULL` in `DEBIT, CREDIT`, `transaction_type VARCHAR2(20) NOT NULL` in `TRANSFER, QRIS, CARD_PAYMENT, CASH_WITHDRAWAL, BILL_PAYMENT, SALARY`, `counterparty VARCHAR2(100)`.
  - Index `ix_cb_transaction_account (account_id, occurred_at)`.
  - `CALL_SESSION`: `transactions_viewed_at TIMESTAMP`, `transactions_confirmed_at TIMESTAMP`, both nullable, and `ck_call_session_tx_check`: confirmed is NULL or viewed is NOT NULL.
  - Widen `ck_call_event_event_type` with both new events, keeping every V9 value.
  - Add `DROP TABLE IF EXISTS CB_TRANSACTION PURGE;` as the first statement of `00-drop-extensions.sql`.
- [ ] **Step 6: Implement the repository.** Add both columns to `CallSessionRow`, `COLUMNS`, `UPDATABLE` and `toEntity`. The INSERT stays as it is, because a new call never has them.
- [ ] **Step 7: Write `db/08-transactions.sql`.** It deletes all rows of `CB_TRANSACTION`, inserts sample rows with times relative to `SYSTIMESTAMP` (UTC), and commits, so running it again refreshes the dates before a demo.
  - `SIM-CIF-01`: 5 rows within 30 days.
  - `SIM-CIF-02`: one row, 120 days old. This is the "no recent transactions" demo.
  - `SIM-CIF-03`: `TRANSFER` 3.000.000 `DEBIT` to `Budi Santoso` 3 hours ago; `TRANSFER` 500.000 `DEBIT` to `Rina Sari` 2 days ago; `QRIS` 42.000 `DEBIT` to `Kopi Senja` 3 days ago; `SALARY` 8.500.000 `CREDIT` from `PT Maju Bersama` 10 days ago.
  - Every account of `SIM-CIF-B%`: 3 rows within 30 days.
  - `db-reset.ts` runs it with `step("Sample transactions", "run-sql.ts", "db/08-transactions.sql")` right after `Migrate`.
- [ ] **Step 8: Run** `bun test tests/entities tests/scripts && bun run typecheck`. Expected: pass.
- [ ] **Step 9: Check on the local Oracle.** `bun run db:migrate`, `bun run db:run db/08-transactions.sql` twice (same row count both times), and `bun run db:status` shows V11 applied. With a throwaway script in the scratchpad that rolls back: save a view and a confirmation through `makeCallSessionRepository`, reload them, and confirm that the constraint refuses a confirmation without a view.
- [ ] **Step 10: Commit** `feat(verification): require a transaction check for guest card and fraud actions`, including the spec and this plan.

---

### Task 2: Core banking lookup

**Files:**
- Modify: `core-sim/store.ts`, `core-sim/app.ts`, `src/gateways/core-banking/core-banking.client.ts`, `src/gateways/core-banking/http-core-banking.client.ts`
- Test: `tests/core-sim/core-sim.test.ts` (extend its fake store), `tests/gateways/core-banking/http-core-banking.client.test.ts`

**Interfaces produced:**

```ts
// core-banking.client.ts
export type TransactionLookupKey = { accountNumber: string } | { cardLast4: string }; // forwarded, never stored or logged
export type TransactionSummary = { occurredAt: Date; amount: number; direction: "DEBIT" | "CREDIT"; type: string; counterparty: string | null };
export type LookupTransactionsResult = { match: false } | { match: true; transactions: TransactionSummary[] };
lookupTransactions(input: { cif: string; key: TransactionLookupKey }): Promise<LookupTransactionsResult>; // on CoreBankingClient

// core-sim/store.ts, on CoreStore
findRecentTransactions(input: { cif: string; key: TransactionLookupKey; since: Date; limit: number }): Promise<
  { outcome: "NOT_FOUND" } | { outcome: "NO_MATCH" } | { outcome: "MATCH"; transactions: CoreTransactionRecord[] }>;
```

Wire format: request `{ "account_number": "…" }` or `{ "card_last4": "0003" }`; response `{ "match": false }` or `{ "match": true, "transactions": [{ "occurred_at", "amount", "direction", "type", "counterparty" }] }`. Unknown CIF is `404`; both keys, neither key or a malformed one is `400`; `X-API-Key` is required like the rest of `/mb/**`.

- [ ] **Step 1: Write the failing tests.**
  - Gateway: sends `POST /mb/customers/CIF%2F1/transactions/lookup` with only the given key in snake_case; maps `occurred_at` to a `Date`; maps `{ match: false }`; `404` → `NOT_FOUND`; an unexpected body → `UPSTREAM_ERROR`.
  - core-sim, through the real `HttpCoreBankingClient`: account number of the CIF matches; card digits match; another customer's account number and digits give `{ match: false }`; unknown CIF is `404`; both keys and neither key are `400`; 12 recent rows and one 91 days old return the newest 10, newest first; a matching account with only old rows returns `{ match: true, transactions: [] }`; a blocked card still matches; two cards with the same digits on one account return each row once; the raw response contains no account number and no balance.
- [ ] **Step 2: Run** `bun test tests/core-sim tests/gateways/core-banking`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** `app.ts` owns the constants `RECENT_TRANSACTION_LIMIT = 10` and `RECENT_TRANSACTION_DAYS = 90`, and computes `since` from its `clock`. In SQL, find the matching account ids first, then select from `CB_TRANSACTION` with `account_id IN (…)`, so a second card cannot duplicate rows.
- [ ] **Step 4: Run** the same tests and `bun run typecheck`. Expected: pass. Other fakes of `CoreBankingClient` that typecheck reports get the new method.
- [ ] **Step 5: Check the SQL on the local Oracle** with `bun run dev:core` and `curl`: `SIM-CIF-03` with `card_last4` `0003` returns 4 rows, `SIM-CIF-02` with `0002` returns an empty list, and `SIM-CIF-03` with `0001` does not match.
- [ ] **Step 6: Commit** `feat(core-sim): look up a customer's recent transactions`

---

### Task 3: Use cases

**Files:**
- Modify: `src/use-cases/call.use-cases.ts`
- Test: `tests/use-cases/call.use-cases.test.ts`

**Interfaces:**
- Consumes: the entity methods of Task 1 and `lookupTransactions` of Task 2
- Produces:

```ts
export type TransactionCheckOutcome = { match: boolean; verificationStatus: VerificationStatus; attemptsLeft: number; transactions: TransactionSummary[] | null };
export type TransactionDecisionOutcome = { transactionCheckPassed: boolean; verificationStatus: VerificationStatus; attemptsLeft: number };
// CallUseCases
checkTransactions(input: AgentCallInput & { key: TransactionLookupKey }): Promise<TransactionCheckOutcome>;
decideTransactionCheck(input: AgentCallInput & { confirmed: boolean }): Promise<TransactionDecisionOutcome>;
```

- [ ] **Step 1: Write the failing tests** in `describe("transaction check")`. `FakeCoreBanking` gains `lookupResults: LookupTransactionsResult[]` and records `lookup:<cif>` in `calls`.
  - `"a match records the view, then returns the list"`: outcome `{ match: true, verificationStatus: "VERIFIED", attemptsLeft: 3, transactions: [TX] }`; the last event is `TRANSACTIONS_VIEWED`; the lookup used the CIF of the linked customer.
  - `"no match uses an attempt"`: `{ match: false, verificationStatus: "VERIFIED", attemptsLeft: 2, transactions: null }`.
  - `"confirming opens cards and fraud"`: before it, `listCallerCards`, `blockCard` and `reportFraud` reject with `TransactionCheckRequired` and core banking is not asked for cards; after it, all three work.
  - `"doesn't match locks at the third failure"`: the outcome has `verificationStatus: "FAILED"` and `attemptsLeft: 0`, and a `CALL_CHANGED` event with cause `VERIFICATION_FAILED` is published, which is what triggers the supervisor alert.
  - `"an empty list can still be confirmed"`: `transactions: []`, the event detail is `via=ACCOUNT;count=0`, and the decision passes.
  - `"rejected before core banking"`: unverified guest, logged-in caller and wrong agent leave `core.calls` without a lookup.
  - `"parallel requests"`: five parallel lookups give one fulfilled result; two parallel confirmations give one `TRANSACTIONS_CONFIRMED` event.
  - `"core banking down uses no attempt"`: the lookup rejects with `UPSTREAM_ERROR`, no event is recorded, and the next lookup works.
  - `"the caller hangs up during the lookup"`: the fake ends the call while the lookup runs → rejects with `CallNotOngoing`.
  - Extend `"no personal data in event details"` with a check and a confirmation, and add the account number, `Rina Sari` and `500000` to its secrets.
- [ ] **Step 2: Run** `bun test tests/use-cases/call.use-cases.test.ts`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** Same shape as `verifyCaller`: `readCall` with `assertCanCheckTransactions`, core banking outside the transaction, then `retryOnConflict(changeCall)`. Return the list only after the view is saved. Both methods share the existing `verifying` guard with `verifyCaller`.
- [ ] **Step 4: Run** `bun test tests/use-cases tests/signaling && bun run typecheck`. Expected: pass.
- [ ] **Step 5: Commit** `feat(verification): look up and confirm recent transactions`

---

### Task 4: HTTP endpoints and API docs

**Files:**
- Modify: `src/controllers/call.dto.ts`, `src/controllers/call.controller.ts`, `src/routes/call.routes.ts`, `docs/openapi.yaml`, `docs/api-contract.md`
- Test: `tests/routes/call.routes.test.ts`, `tests/routes/rbac.test.ts`; `tests/routes/docs.routes.test.ts` already checks that OpenAPI lists every route

**Interfaces:**
- Consumes: `checkTransactions` and `decideTransactionCheck` of Task 3
- Produces: `POST /api/calls/:uuid/transaction-check` and `POST /api/calls/:uuid/transaction-check/decision`, both `noStore, agent`; `transactionCheckPassed` in `CallResponse`; DTOs `CheckTransactionsBody`, `DecideTransactionCheckBody`, `toTransactionCheckResponse`, `toTransactionDecisionResponse`

- [ ] **Step 1: Write the failing tests.**
  - `{ accountNumber: "1234 5678-90" }` reaches the use case as `key: { accountNumber: "1234567890" }`; `{ cardLast4: "0003" }` as `key: { cardLast4: "0003" }`.
  - `400` for: both keys, neither key, `cardLast4: "003"`, `accountNumber: "12a4"`, 21 digits, and a decision without a boolean `confirmed`.
  - The response is exactly `{ match, verificationStatus, attemptsLeft, transactions: [{ occurredAt, amount, direction, type, counterparty }] }`, with `Cache-Control: no-store` on both endpoints.
  - `TransactionCheckRequired` from the use case becomes `409` with code `TRANSACTION_CHECK_REQUIRED`.
  - Staff call responses contain `transactionCheckPassed`; the caller's own responses do not.
  - The role matrix gets both routes with `allowed: ["agent"]`.
- [ ] **Step 2: Run** `bun test tests/routes`. Expected: the new tests fail.
- [ ] **Step 3: Implement** the DTOs, controller handlers and routes. Strip spaces and dashes from the account number before checking `^\d{1,20}$`.
- [ ] **Step 4: Update the API docs:** both endpoints, the new field, the two error codes, the two event types, and the note that listing cards, blocking and fraud reports need the check for guests.
- [ ] **Step 5: Run** `bun test tests/routes && bun run typecheck`. Expected: pass.
- [ ] **Step 6: Commit** `feat(verification): add the transaction check endpoints`

---

### Task 5: Mock agent panel

**Files:**
- Create: `mock/verification-steps.ts`
- Modify: `mock/agent.html`, `mock/agent.ts`, `mock/shared/styles.css`, `mock/README.md`
- Test: `tests/mock/verification-steps.test.ts`

**Interfaces:**
- Consumes: the endpoints and `transactionCheckPassed` of Task 4
- Produces:

```ts
export type VerificationStep = "OPEN" | "IDENTITY" | "TRANSACTIONS" | "ACTIONS" | "LOCKED";
export function verificationStep(call: { callerType: string; verificationStatus: string; transactionCheckPassed: boolean }): VerificationStep;
/** Under 24 hours old: a scammer may have made it, so ask about an older one. */
export function isFreshTransaction(occurredAt: string, now: Date): boolean;
```

- [ ] **Step 1: Write the failing tests:** `LOGGED_IN` → `OPEN`; `UNVERIFIED` → `IDENTITY`; `VERIFIED` without the check → `TRANSACTIONS`; `VERIFIED` with it → `ACTIONS`; `FAILED` → `LOCKED`, even after the check passed. A transaction 23 h 59 m old is fresh, one 24 h old is not.
- [ ] **Step 2: Run** `bun test tests/mock/verification-steps.test.ts`. Expected: fail, module not found.
- [ ] **Step 3: Implement the functions and the panel**, following the sketch and the table in the spec's "Mock UI" section.
  - A stepper shows `1 Identity`, `2 Transaction check`, `3 Card and fraud actions`; it is hidden for `OPEN`. Existing panels and their ids stay; a new `transactionCheckPanel` sits between them.
  - Copy: "Needed only to block a card or report fraud. Tickets are already open." and "Ask: “Can you tell me about a recent transaction?” Do not read this list out."
  - Emergency calls show in step 1: "This call is about a card or fraud, so the transaction check comes next."
  - "Fill SIM-CIF-03" stays, and "Fill card 0003" is added in step 2.
  - Amounts use `Rp` with `id-ID` grouping. Every value goes through `escapeHtml`.
  - Keep the transactions in memory only, with the call's uuid. Clear them after a decision, a failed lookup, the end of the call, or a different call. A re-render caused by `call_state` must not clear them or the inputs.
  - `addLog` gets `{ match, attemptsLeft, count }` only.
- [ ] **Step 4: Run** `bun test tests/mock && bun run typecheck`. Expected: pass.
- [ ] **Step 5: Check in a browser** with `bun run dev:all` and `bun run dev:mock`. Go through every row of the spec's mock table, using `SIM-CIF-03` for the normal flow and `SIM-CIF-02` for "no recent transactions". Also: put the call on hold while the list is open (the list stays), and start a second call (nothing from the first remains).
- [ ] **Step 6: Commit** `feat(mock): show guest verification as three steps`

---

### Task 6: Frontend guide and remaining docs

**Files:**
- Create: `docs/fe-transaction-check.md`
- Modify: `db/docs/db-spec.md` (§8, §9, §10 rules 7 and 9, §17), `db/docs/data-dictionary.md`, `db/README.md`, `CLAUDE.md`, `postman/wondr-call-cs.postman_collection.json`, `postman/wondr-call-cs-e2e-runner.postman_collection.json`, `postman/wondr-local.postman_environment.json`

- [ ] **Step 1: Write the guide** in the style of `docs/fe-hold-adjustment.md`:
  - why the current screen breaks, and the four changes in `wondrcsFrontend` with the file locations from the spec
  - both endpoints with example requests and responses copied from the running backend, and the error codes
  - the screen states from the spec's mock table
  - the rule to use: `callerType === "GUEST" && verificationStatus === "VERIFIED" && !transactionCheckPassed` means show the transaction check; load cards only when it is false and the caller is verified
  - after a page reload the list is gone, so the agent looks it up again
  - a demo script for the mock, with the test customers' answers and `bun run db:run db/08-transactions.sql` to refresh the dates
- [ ] **Step 2: Update the database docs** in Indonesian: `CB_TRANSACTION`, the two columns, the two events, the lookup endpoint, the new rule, and the exception in §17. `db/README.md` explains `08-transactions.sql`.
- [ ] **Step 3: Update `CLAUDE.md`:** V11 in every place that says V10 is the newest, the `CallSession` methods and rules, and a row in the status table.
- [ ] **Step 4: Update Postman.** Add both endpoints and the core-sim lookup. In the e2e runner, add the lookup and the confirmation between 04.7 and 04.8, with tests that expect `200`. The card digits come from a new environment variable `customerCardLast4` in `postman/wondr-local.postman_environment.json`, set to the card of the customer that `customerPhone` names.
- [ ] **Step 5: Run** `bun run typecheck && bun test`. Expected: all pass. Run the e2e collection's folder 04 against the local stack if its setup allows; otherwise report that it was not run.
- [ ] **Step 6: Commit** `docs(verification): add the frontend guide for the transaction check`
