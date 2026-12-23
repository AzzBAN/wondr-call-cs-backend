# Transaction check before blocking a card or reporting fraud: design

Date: 2026-12-23 · Size: medium change · Status: approved by the user

## Why

Guest verification is too weak. Phone number, birth date and mother's maiden name are fixed facts that other people can learn. We want stronger proof of identity before an agent blocks a card or reports fraud for a guest.

## Goals

- Before blocking a card or reporting fraud for a guest, the agent must also pass a **transaction check**.
- For the check, the guest gives the account number or the last 4 digits of a card. The agent then sees the recent transactions of that account, asks the caller about them, and decides.
- The mock UI shows the whole flow, so the frontend team can see the behaviour and copy it.

## Non-goals

- The current three-question verification does not change. It is still enough for tickets.
- Logged-in customers do not change. They need neither check.
- No OTP, and no limit on failed attempts across calls. The limit stays at 3 per call.
- No transaction search or history screen, and no balances.
- `wondrcsFrontend` is a separate repository and is not changed here. Its team gets the mock and a handoff guide.
- The rest of the mock (dashboard, tickets, recordings, client view) is not redesigned.

## Approaches considered

How to prove identity:

1. **The agent confirms recent transactions (chosen by the user).** Stronger, and an agent can accept "around 500 thousand on Monday". The decision depends on the agent, so it is recorded.
2. Account number as a fourth answer only. Smallest change, but account numbers are often shared.
3. Caller states one transaction and core banking matches it. The agent sees nothing, but exact matching rejects honest callers.
4. OTP to the registered phone. The strongest, but it fails when the phone was stolen, and there is no SMS service.

When to require it:

1. **Only for blocking a card and reporting fraud (chosen by the user).** Tickets stay quick. The cost is two verification levels.
2. For every verified guest. Simpler, but slower for tickets.
3. Only when the call reason is `BLOCK_CARD` or `FRAUD_REPORT`. Rejected: the guest picks the reason, so an impostor could pick `GENERAL` and skip the check.

The user also chose to **keep the three current answers** before the transaction check, instead of replacing them.

## Design

The flow and scope above were agreed with the user. Everything below is a proposal, open to correction.

### Who needs what

| Action by the agent | Logged-in caller | Guest |
| --- | --- | --- |
| Answer a general question | – | – |
| Create a ticket during the call | – | Three questions |
| See or block cards, report fraud | – | Three questions **and** the transaction check |

The rule follows the action, whatever the call reason.

### Flow

1. The agent verifies the guest with the three questions, as today. The call becomes `VERIFIED` and is linked to the customer.
2. To block a card or report fraud, the agent enters the account number **or** the card's last 4 digits.
3. Core banking checks that it belongs to the customer already linked to the call.
   - No match: one failed attempt, nothing shown.
   - Match: the agent sees the recent transactions.
4. The agent asks an open question and never reads the list out.
5. The agent decides:
   - **Confirm:** card and fraud actions are unlocked for the rest of this call.
   - **Doesn't match:** one failed attempt, and the agent starts again from step 2.

All failures share the existing limit of 3 per call, including those in the three questions. The third makes the call `FAILED`: tickets, cards and fraud reports are locked, and the supervisor gets the existing alert.

**Account with no recent transactions:** the agent may still confirm, and the history records that there was nothing to check. Otherwise new customers could never block a card. It is still stricter than today.

### API

`POST /api/calls/:uuid/verify` does not change. Two endpoints are new:

| Endpoint | Body | Result |
| --- | --- | --- |
| `POST /api/calls/:uuid/transaction-check` | `{ accountNumber }` or `{ cardLast4 }` | `{ match, verificationStatus, attemptsLeft, transactions }` |
| `POST /api/calls/:uuid/transaction-check/decision` | `{ confirmed: true \| false }` | `{ transactionCheckPassed, verificationStatus, attemptsLeft }` |

- Exactly one of `accountNumber` (digits, up to 20) and `cardLast4` (4 digits) is required; otherwise `400`.
- Each transaction has `occurredAt`, `amount`, `direction` (`DEBIT`/`CREDIT`), `type` and `counterparty`. `transactions` is `null` without a match.
- For the assigned agent only, during an `ONGOING` call, with `Cache-Control: no-store`.
- `409` when the caller is not `VERIFIED` yet, is logged in, or already passed the check, and for a decision without a transaction list first.
- Listing cards, blocking a card and reporting fraud return a new `409 TRANSACTION_CHECK_REQUIRED` for a guest who has not passed.
- The staff call response gets `transactionCheckPassed`, so the screen knows what to show after a reload.

### Effect on the frontend

Checked in `wondrcsFrontend` (`feat/performance-api`, same code as `main`) on 2026-12-23. It shows cards and the fraud button to every verified caller, whatever the call reason. If only the backend changes, an agent with a verified guest sees "Data kartu tidak dapat dimuat" with a retry that never works, and fraud reports fail. Verification, tickets and logged-in callers keep working.

What it needs with this release:

1. A transaction check card for verified guests, in place of the cards and fraud button (`src/pages/ActiveCallPage.tsx:78`).
2. Load a guest's cards only when `transactionCheckPassed` is true (`src/hooks/useAgentConsole.ts:205`).
3. Use `attemptsLeft` and `failedVerifications` from the backend. Its own count also counts successful tries and would miss failed transaction checks (`src/hooks/useAgentConsole.ts:392`).
4. Update the "Cakupan aksi tamu" card, which says these actions open right after verification (`src/components/organisms/call/GuestScopeCard.tsx:6`).

`wondr_react_native` needs no change.

**Handoff guide:** `docs/fe-transaction-check.md`, like the existing `docs/fe-hold-adjustment.md`. It covers the four changes above, the endpoints with example responses, the screen states, the error codes, and how to run the demo in the mock.

### Core banking simulator

- New table `CB_TRANSACTION`: account, time, amount, direction, type, counterparty. No balance.
- New endpoint `POST /mb/customers/{cif}/transactions/lookup` with `account_number` or `card_last4`. It answers match or no match, with the newest 10 transactions from the last 90 days.
- If the 4 digits match several cards of the customer, those accounts are combined.

### Database

Migration `V11`; `REQUIRED_SCHEMA_VERSION` becomes 11.

- Creates `CB_TRANSACTION` with an index on account and time.
- Adds two nullable columns to `CALL_SESSION`: when the transactions were shown, and when the agent confirmed them. "Doesn't match" clears the first one. Storing them means a backend restart or page reload does not lose the check.
- Allows the new call events `TRANSACTIONS_VIEWED` and `TRANSACTIONS_CONFIRMED`.
- Seed data gets transactions for the simulated customers. An existing database has none until it is reset or reseeded.

### Privacy and audit

- The account number, card digits and transactions are never stored in CS tables or logged.
- `TRANSACTIONS_VIEWED` is saved **before** the list is returned. It records whether an account or a card was used and how many rows were shown, never the values.
- `VERIFICATION_FAILED` also records which check failed.
- This is a deliberate exception to spec §17 ("verification data never leaves core banking"): transactions may be shown to the assigned agent of a verified guest. `db/docs/db-spec.md` §8, §9, §10 and §17 are updated to say so.
- If the caller agreed to recording, the spoken answers are in the encrypted recording, as they are today.

### Mock UI

The "Customer 360 & Core Banking" card in `mock/agent.html` is rebuilt as a guided flow, so each state is visible in a demo. A guest goes through three steps, and only the current one is open:

```
[1 Identity ✓]----[2 Transaction check]----[3 Card and fraud actions (locked)]

Step 2: needed only to block a card or report fraud. Tickets are already open.
  (•) Account number  ( ) Card last 4   [..........]   [Show transactions]
  Attempts left: 2 of 3

Ask: "Can you tell me about a recent transaction?" Do not read this list out.
  22 Dec 23:50   Transfer   Rp3.000.000 out   Budi    (!) under 24 hours, ask about an older one
  21 Dec 14:05   Transfer   Rp500.000 out     Rina Sari
  20 Dec 09:12   QRIS       Rp42.000 out      Kopi Senja
  [Confirm caller]   [Doesn't match]
```

| Situation | What the mock shows |
| --- | --- |
| Logged-in caller | No steps; cards and fraud actions are open at once |
| Guest, not verified | Step 1 open; steps 2 and 3 locked; tickets locked |
| Guest, verified | Step 2 open; step 3 locked; tickets open |
| Account number or card doesn't match | Step 2 stays open with the attempts left |
| Transactions shown | The list with the two decision buttons |
| No recent transactions | A note that there is nothing to check; the agent can still decide |
| Confirmed | Step 3 open |
| "Doesn't match" | The list disappears and step 2 starts again |
| Third failure in any step | Everything locked, with the supervisor alert banner |
| Page reload | Returns to the right step. If the list was open, the agent looks it up again |

- The step does not depend on the call reason. An emergency call shows a hint that the check will be needed.
- The list disappears after the decision or when the call ends. The mock's activity log shows only the number of transactions, never the values.
- For the demo, a button next to "Fill SIM-CIF-03" fills that customer's card digits (`0003`), because seeded account numbers are random.
- `mock/client.html` does not change.

### Tests and docs

- Entity: a guest needs the check for cards and fraud, a logged-in caller does not, tickets need only the three questions, and failures share the limit of 3.
- Use case: match, no match, both decisions, decision without a list, wrong agent, no transactions, parallel requests.
- Gateway, core simulator, routes and role matrix.
- Migration and SQL checked on the local Oracle, and every row of the mock table above checked in a browser.
- Write `docs/fe-transaction-check.md`, and update `mock/README.md`, `docs/api-contract.md`, `docs/openapi.yaml`, `db/docs/`, `CLAUDE.md`, and the e2e script and Postman collection where they block cards or report fraud for a guest.

## Left to the builder

Exact transaction types, seed amounts, column names, and the layout of the agent screen.
