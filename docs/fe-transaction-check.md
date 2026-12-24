# Frontend Adjustment Guide — Transaction Check for Guests (`V11`)

A guest caller now has to pass one more check before the agent can **see or block cards** or **report fraud**. The agent finds the caller's account, sees the latest transactions, and asks about one of them. Tickets still need only the three questions. Logged-in callers are never checked.

`wondrcsFrontend` must ship its change **together with this backend release**. `wondr_react_native` needs no change.

Reference in this repo:
- REST contract: [`docs/api-contract.md`](./api-contract.md) and [`docs/openapi.yaml`](./openapi.yaml)
- Working screen: [`mock/agent.html`](../mock/agent.html) and [`mock/agent.ts`](../mock/agent.ts); the rule for which step is open is in [`mock/verification-steps.ts`](../mock/verification-steps.ts)

---

## 1. What breaks without the change

`wondrcsFrontend` (checked on `feat/performance-api`, commit `67070bb`) loads the cards of every verified caller. For a verified guest the backend now answers `409 TRANSACTION_CHECK_REQUIRED`, so the agent sees:

1. "Data kartu tidak dapat dimuat." with a retry that can never work.
2. A fraud report that fails.

Verification, tickets and logged-in callers keep working.

---

## 2. The rule

The staff call (`GET /api/calls`, `GET /api/calls/:uuid`, the answers of `/answer`, `/hold`, `/end` and so on, and `call_state`) has one new field:

```ts
transactionCheckPassed: boolean; // false until the agent confirmed; stays false for a logged-in caller
```

Use it together with the two fields you already have:

```ts
const verified = call.verificationStatus === "LOGGED_IN" || call.verificationStatus === "VERIFIED";
const needsTransactionCheck = call.callerType === "GUEST" && call.verificationStatus === "VERIFIED" && !call.transactionCheckPassed;
const canUseCards = verified && !needsTransactionCheck; // load cards, block a card, report fraud
const canCreateTicket = verified;                       // unchanged
```

- `transactionCheckPassed` alone is not enough: it is `false` for a logged-in caller, who may use the cards at once.
- The call reason plays no role. A guest who chose `GENERAL` needs the check too when they ask to block a card.

---

## 3. Endpoints

Both are for the assigned `AGENT`, during an `ONGOING` call (a call on hold is fine). Answers carry `Cache-Control: no-store`. The examples come from the running backend with the test data.

### 3.1 `POST /api/calls/:uuid/transaction-check`

Send exactly one of the two. Spaces and dashes are accepted.

```json
{ "accountNumber": "1234 5678 90" }
```
```json
{ "cardLast4": "0003" }
```

It belongs to the caller:

```json
{
  "success": true,
  "data": {
    "match": true,
    "verificationStatus": "VERIFIED",
    "attemptsLeft": 2,
    "transactions": [
      { "occurredAt": "2026-12-23T12:12:34.153Z", "amount": 3000000, "direction": "DEBIT", "type": "TRANSFER", "counterparty": "Budi Santoso" },
      { "occurredAt": "2026-12-21T15:12:34.153Z", "amount": 500000, "direction": "DEBIT", "type": "TRANSFER", "counterparty": "Rina Sari" },
      { "occurredAt": "2026-12-20T15:12:34.153Z", "amount": 42000, "direction": "DEBIT", "type": "QRIS", "counterparty": "Kopi Senja" },
      { "occurredAt": "2026-12-13T15:12:34.153Z", "amount": 8500000, "direction": "CREDIT", "type": "SALARY", "counterparty": "PT Maju Bersama" }
    ]
  },
  "server_time": "2026-12-23T15:21:34.228Z"
}
```

It does not (one failed attempt):

```json
{
  "success": true,
  "data": { "match": false, "verificationStatus": "VERIFIED", "attemptsLeft": 2, "transactions": null },
  "server_time": "2026-12-23T15:21:34.209Z"
}
```

- Newest first, at most 10, from the last 90 days. `counterparty` can be `null` (a cash withdrawal, for example). `type` is `TRANSFER`, `QRIS`, `CARD_PAYMENT`, `CASH_WITHDRAWAL`, `BILL_PAYMENT` or `SALARY`.
- `match: true` with `transactions: []` means there is nothing recent to ask about. The agent may still confirm; the call history records that the list was empty.

### 3.2 `POST /api/calls/:uuid/transaction-check/decision`

```json
{ "confirmed": true }
```

The agent confirmed the caller. Cards and fraud reports are open for the rest of the call:

```json
{
  "success": true,
  "data": { "transactionCheckPassed": true, "verificationStatus": "VERIFIED", "attemptsLeft": 1 },
  "server_time": "2026-12-23T15:21:34.258Z"
}
```

`{ "confirmed": false }` is one failed attempt. The agent has to look the transactions up again before deciding once more:

```json
{
  "success": true,
  "data": { "transactionCheckPassed": false, "verificationStatus": "VERIFIED", "attemptsLeft": 1 },
  "server_time": "2026-12-23T15:21:34.236Z"
}
```

### 3.3 Attempts

The three questions, the lookup and the decision share **3 failed attempts per call**. After the third, `verificationStatus` is `"FAILED"` and `attemptsLeft` is `0`: tickets, cards and fraud reports are locked, and the supervisor gets the same alert as before.

### 3.4 Errors

| Status and code | When | What to do |
| --- | --- | --- |
| `400 VALIDATION_ERROR` | Both fields or none, not 4 digits, or not a valid account number | Show it at the input. It does not cost an attempt |
| `409 TRANSACTION_CHECK_REQUIRED` | Cards, block or fraud report for a guest who has not passed | Show the transaction check |
| `409 TRANSACTIONS_NOT_VIEWED` | A decision without a list first | Ask the agent to look the transactions up |
| `409 CALLER_NOT_VERIFIED` | The three questions have not been answered yet | Show the three questions |
| `409 VERIFICATION_NOT_REQUIRED` | Logged-in caller, or the check already passed | Load the call again |
| `409 CALL_NOT_ONGOING`, `409 AGENT_NOT_ASSIGNED` | The call ended, or it belongs to another agent | As on the other call actions |
| `409 CONFLICT` | Another check for this call is still running (a double click), or the call changed at the same moment | Disable the buttons while a request is running, then load the call again |
| `404 NOT_FOUND` | No such call, or core banking does not know the customer. Also when core-sim is still an older version: restart it with this release | Show the message. It does not cost an attempt |
| `502 UPSTREAM_ERROR` | Core banking did not answer | Let the agent try again. It does not cost an attempt |

---

## 4. Changes in `wondrcsFrontend`

| File | Today | Change |
| --- | --- | --- |
| `src/utilities/api/staffApi.ts:19` (`StaffCall`), `src/api/types.ts:45` | No `transactionCheckPassed` | Add `transactionCheckPassed: boolean` |
| `src/pages/ActiveCallPage.tsx:78` | A verified guest sees `Customer360Card` and `DebitCardsCard` | While `needsTransactionCheck` is true, show a new transaction check card **in place of `DebitCardsCard`** (it also holds the fraud button). Keep `Customer360Card` |
| `src/hooks/useAgentConsole.ts:205` (`loadCallDetails`), `:363` (`reloadCards`), `:392` (`verify`) | Cards load as soon as the caller is verified; `verify` sets `cardsLoadStatus: 'loading'` on a match | Load cards, and set `'loading'`, only when `canUseCards` is true. Load them after a confirmed decision |
| `src/hooks/useAgentConsole.ts:77`, `:241`, `:392` | `attempts` is counted in the browser. It adds an entry for a successful try too, and `onCallState` never updates it, so a failed transaction check would not be counted | Take the number of failures from `failedVerifications` in every staff call, and the remaining ones from `attemptsLeft`. `GuestVerificationCard` and `GuestScopeCard` read `call.attempts.length` |
| `src/hooks/useAgentConsole.ts:59` (`callFor`), `:226` (`onCallState`) | – | Keep `transactionCheckPassed` on the call in the store and update it from every `call_state` |
| `src/components/organisms/call/GuestScopeCard.tsx:6` | Says "Blokir kartu instan" and "Laporkan fraud" open right after verification | "Buat Mini-Ticket" opens after verification; the other two after the transaction check |
| `src/utilities/labels.ts:100` (`CALL_EVENT_LABEL`), `src/utilities/tones.ts:56` | No label for the new events | `TRANSACTIONS_VIEWED` ("Transaksi terakhir dilihat") and `TRANSACTIONS_CONFIRMED` ("Transaksi dikonfirmasi"). `VERIFICATION_FAILED` now ends with the step: `attempt 2 of 3;step=IDENTITY`, `LOOKUP` or `TRANSACTIONS` |

Keep the transactions in memory only, for the call they belong to. Do not write them, the account number or the card digits to storage, logs or analytics. Drop them after a decision, after a new lookup, when the call ends, and when another call starts.

---

## 5. Screen states

| Situation | What the agent sees |
| --- | --- |
| Logged-in caller | No steps; cards and fraud report at once |
| Guest, not verified | The three questions; everything else locked, tickets too |
| Guest, verified | The transaction check; tickets open; cards and fraud report locked |
| Account number or card does not match | The check stays open, with the attempts left |
| Transactions shown | The list with **Confirm caller** and **Doesn't match** |
| No recent transactions | A note that there is nothing to check; both buttons stay |
| Confirmed | Cards and fraud report open |
| "Doesn't match" | The list disappears and the check starts again |
| Third failure at any point | Everything locked, with the supervisor alert notice |
| Page reload | The right step comes back from the staff call. The list is gone, so the agent looks it up again |

Two texts protect the caller, so keep their meaning in the translation:

- Next to the list: **ask an open question, do not read the list out.** For example: "Bisa sebutkan salah satu transaksi terakhir Anda?"
- On a transaction under 24 hours old: **ask about an older one.** When the caller is an impostor, they may have made the newest one themselves.

---

## 6. Demo with the mock

```sh
bun run db:migrate                          # once: adds V11
bun run db:run db/08-transactions.sql       # before each demo: makes the transaction dates recent
bun run dev:all
bun run dev:mock                            # http://localhost:5173
```

`08-transactions.sql` deletes and refills the simulated `CB_TRANSACTION` table. It touches no call data. Check the `user@connectString` it prints first.

1. Open `/client`, call as a **guest** with "Blokir kartu", and answer the call in `/agent`.
2. **Fill SIM-CIF-03**, then verify. Tickets open, and step 2 appears.
3. **Fill card 0003**, then **Show transactions**. The transfer to Budi Santoso is under 24 hours old and carries the warning.
4. **Confirm caller**, load the cards and block one. Or press **Doesn't match** until the call locks.

| Customer | Phone | Birth date | Mother's maiden name | Card | Shows |
| --- | --- | --- | --- | --- | --- |
| `SIM-CIF-03` | `080000000003` | `1995-04-12` | `Ibu Simulasi 3` | `0003` | The normal flow, 4 transactions |
| `SIM-CIF-02` | `080000000002` | `1994-04-12` | `Ibu Simulasi 2` | `0002` | No recent transactions |

---

## 7. Checklist

- [ ] A verified guest sees the transaction check, and no request to `/cards` is sent before it passes.
- [ ] A wrong card, "Doesn't match" and a wrong answer to the three questions all lower the same counter, and the third one locks the screen.
- [ ] After a confirmation the cards load without a page reload, and a fraud report works.
- [ ] After a page reload in the middle of the check, the check is shown again without the old list.
- [ ] A logged-in caller sees the cards at once, as before.
- [ ] A verified guest can get a ticket without the transaction check.
- [ ] Nothing of the first call's list remains when the next call starts.
