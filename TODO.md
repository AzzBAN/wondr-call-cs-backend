# TODO · Agent availability + dispatch

No separate agent service: `Staff` (`src/entities/staff/staff.entity.ts`) already owns `STAFF_USER` + `AGENT` (`AGENT.user_id` = `STAFF_USER.id`), and dispatch must change the call (→ `RINGING`) and the agent (→ `BUSY`) in one transaction (spec rule #15, `db/docs/db-spec.md` dispatch queries). Everything below goes into the existing layers.

**Decision:** dispatch is triggered by events (right after each change) **and** a background sweep as a backup.

## 1. Entity: agent availability

- [ DONE ] `src/entities/staff/staff.entity.ts`: `goAvailable(now)`, `goAway(now)`, `goOffline(now)`, `markBusy(now)`, `markFree(now)`
  - AGENT only (an ADMIN throws)
  - Manual moves between `OFFLINE` / `AVAILABLE` / `AWAY`; `BUSY` only via dispatch; no `AWAY`/`OFFLINE` while `BUSY`
  - Every change sets `statusChangedAt` (dispatch picks the agent idle longest by it)
  - Keep the availability as loaded, for the conditional update in `save()`
- [ DONE ] `src/entities/staff/staff.errors.ts`: `InvalidAgentTransition` (and `NotAnAgent` if `InvalidStaffInput` doesn't fit)
- [ DONE ] `tests/entities/staff.entity.test.ts`: every allowed and refused transition, ADMIN refused

## 2. Repositories

- [ DONE ] `src/repositories/staff.repo.ts`: `save()` updates AGENT `WHERE user_id = :id AND availability = :availabilityWhenLoaded`; 0 rows → 409 conflict
- [ DONE ] `src/repositories/staff.repo.ts`: `staffRepository.findIdlestAvailableAgent(tx)`: `WHERE availability = 'AVAILABLE' ORDER BY status_changed_at FETCH FIRST 1 ROW ONLY` (no `FOR UPDATE`: ORA-02014)
- [ DONE ] `src/repositories/call-sessions.repo.ts`: `findNextQueued(tx)`: `BLOCK_CARD`/`FRAUD_REPORT` first, then oldest `queued_at`
- [ DONE ] `src/database.ts`, `src/repositories/staff.repo.ts`, `src/repositories/call-sessions.repo.ts`: check both queries against the local Oracle in a throwaway script that rolls back
- [ DONE ] `tests/fakes/staff-repository.fake.ts` (extracted from `tests/use-cases/staff.use-cases.test.ts`): shared `FakeStaffRepository` with conditional `save()` and `findIdlestAvailableAgent`

## 3. Agent sets their own availability

- [ DONE ] `src/use-cases/staff.use-cases.ts`: `setMyAvailability({ staffId, availability })`: transaction → `findById` → entity method → `save`; accepts `AVAILABLE` | `AWAY` | `OFFLINE` only
- [ DONE ] `src/controllers/staff.dto.ts`: `SetAvailabilityBody`; `src/controllers/staff.controller.ts`: `setMyAvailability`
- [ DONE ] `src/routes/staff.routes.ts`, `src/routes/index.ts`: `PUT /api/staff/me/availability`, registered before `/:id`; decide whether it shares the `/api/staff` guard
- [ DONE ] Tests: `tests/use-cases/staff.use-cases.test.ts`, `tests/routes/staff.routes.test.ts`

## 4. Dispatch

- [ DONE ] `src/use-cases/call.use-cases.ts`: `dispatchNextCall()` in one `tx`: next queued call (`src/repositories/call-sessions.repo.ts`) → idlest available agent (`src/repositories/staff.repo.ts`) → `call.ring(agentId, now)` (`src/entities/call/call-session.entity.ts`) + `staff.claimForCall(now)` (`src/entities/staff/staff.entity.ts`) → save both; a conditional update hitting 0 rows → retry, capped
- [ DONE ] `src/use-cases/call.use-cases.ts`, `src/use-cases/index.ts`: add `staffRepository` to `CallUseCaseDeps` and wire it in `src/use-cases/index.ts`
- [ DONE ] `tests/use-cases/call.use-cases.test.ts` (with `tests/fakes/staff-repository.fake.ts`): priority order, idlest agent, no agent, empty queue, conflict retry

## 5. Free the agent when a call finishes (rule #15)

- [ DONE ] `src/use-cases/call.use-cases.ts` (calling `src/entities/staff/staff.entity.ts` `releaseFromCall` + `src/repositories/staff.repo.ts` `findById`/`save`): free the agent in the same `tx` as the call change in `endCall`, `hangUpCall`, `rejectCall`, `cancelCall` (when `RINGING`), and ring timeout (step 7)
- [ DONE ] `tests/use-cases/call.use-cases.test.ts`: tests for each path

## 6. Dispatch triggers (events + sweep)

- [ DONE ] `src/use-cases/call.use-cases.ts`, `src/use-cases/staff.use-cases.ts`, `src/use-cases/index.ts`, `src/shared/logger.ts`: run `dispatchNextCall` after `startCall`, after a call ends / is rejected / is cancelled while ringing, and after `setMyAvailability(AVAILABLE)` (injected into `makeStaffUseCases` in `src/use-cases/index.ts`). Runs after the triggering transaction commits, as its own transaction; log failures without failing the triggering request. Test in `tests/use-cases/call.use-cases.test.ts` and `tests/use-cases/staff.use-cases.test.ts`
- [ DONE ] `src/index.ts` (calling `src/use-cases/index.ts` `callUseCases`): interval runs `dispatchNextCall`, `timeOutRingingCalls`, `markMissedCalls`; cleared on graceful shutdown
- [ DONE ] `src/config.ts`, `.env.example`, `src/use-cases/index.ts`: sweep interval, ring timeout (seconds), missed-call timeout (minutes)

## 7. Ring timeout + missed calls

- [ DONE ] `src/use-cases/call.use-cases.ts` (`findRingingSince` in `src/repositories/call-sessions.repo.ts`, `ringTimeout` in `src/entities/call/call-session.entity.ts`, `releaseFromCall` in `src/entities/staff/staff.entity.ts`): `timeOutRingingCalls()` moves `RINGING` older than ring timeout → `QUEUED` and frees the agent
- [ DONE ] `src/use-cases/call.use-cases.ts` (`findQueuedSince` in `src/repositories/call-sessions.repo.ts`, `markMissed` in `src/entities/call/call-session.entity.ts`): `markMissedCalls()` moves `QUEUED` older than missed timeout → `MISSED`
- [ DONE ] `tests/use-cases/call.use-cases.test.ts`: tests with fakes and a fixed clock

## 8. Wrap-up

- [ DONE ] Postman (`postman/wondr-call-cs.postman_collection.json`): add **Set My Availability**; document the end-to-end order: agent AVAILABLE → Start Call → Get Call (fills `agentId`) → Answer → End
- [ DONE ] `CLAUDE.md`: update "Implementation status"; move dispatch and availability out of "Calls, still missing"
- [ DONE ] `bun run typecheck` and `bun test`
