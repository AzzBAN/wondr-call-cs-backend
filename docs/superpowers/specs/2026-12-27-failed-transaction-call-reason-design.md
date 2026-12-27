# Call reason `FAILED_TRANSACTION` ("Gagal Transaksi")

## Intent

A customer whose transaction failed can say so when starting a call, and is served as urgently as a fraud report or card block.

## Behaviour (approved)

- New call reason `FAILED_TRANSACTION`, labelled "Gagal Transaksi" by clients. Open to logged-in and guest callers.
- It is a priority reason, exactly like `BLOCK_CARD` and `FRAUD_REPORT`: dispatched first, counted as `EMERGENCY` on the dashboard, `MISSED` after `missedEmergencyMs` (180 s).
- It pre-fills the ticket category `TRANSACTION_DISPUTE` (default priority stays `MEDIUM`, SLA 72 h).
- Verification and protective-action rules do not change.

## Approaches

1. **New reason with queue priority** (picked by the user).
2. New reason at standard priority. It would keep the priority queue for ongoing-loss cases.
3. No new reason, agents set `TRANSACTION_DISPUTE` by hand. It does not give the customer the option.

## Changes

- Migration `V12`: replace `ck_call_session_call_reason` to allow the new value; `REQUIRED_SCHEMA_VERSION` = 12.
- `CALL_REASONS`, `isPriorityReason`, `categoryForCallReason`.
- Every place that lists the priority reasons on its own: `call-sessions.repo.ts` (dispatch order, timeout sweep), `dashboard.repo.ts`, `dashboard.use-cases.ts`.
- Mock client and agent screens, `docs/openapi.yaml`, `docs/api-contract.md`, `docs/realtime-api.md`, PRD, Features, `db/docs/`, Postman description, `.env.example` comment.
- Tests for the entity rules, ticket mapping, timeout sweep and dashboard priority.

## Out of scope

The real wondr mobile and staff web apps, which need to add the option themselves.

## Note

Priority means frequent failed-transaction calls can delay fraud and card-block callers, since all three are served oldest first.
