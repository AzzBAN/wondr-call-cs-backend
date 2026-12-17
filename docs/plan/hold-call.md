# Plan: Hold Call + hold music

**Status:** ✅ Implemented (`V8__call_hold.sql`, since `V7__staff_refresh_token.sql` shipped first)

| Wave | Task | Status |
| --- | --- | --- |
| Wave 1 | Task 1: Migration `V8`, `CallSession.hold`/`resume` + `HOLD_STARTED`/`HOLD_ENDED` events, `held_at` column, repository | ✅ |
| Wave 1 | Task 2: SFU room hold (`sfu/media.ts`, `sfu/app.ts`): pause both consumers, keep them paused across reconnects; `MediaServerClient.holdRoom`/`resumeRoom` | ✅ |
| Wave 2 | Task 3: `holdCall`/`resumeCall` use cases, re-apply hold on a recreated room, hold reminder sweep, signaling `hold_state` | ✅ |
| Wave 2 | Task 4: Controllers, routes, RBAC matrix, dashboard "on hold" count, OpenAPI + `api-contract.md` | ✅ |
| Wave 3 | Task 5: Mock UI (agent Hold button, caller hold music), real Chromium audio proof, `realtime-api.md`, Postman | ✅ |

**Goal:** during an `ONGOING` call the agent can put the caller on hold (e.g. to check something) and take them back. While the call is on hold neither side hears the other, the caller's app plays hold music, and every hold leaves an audit trail in `CALL_EVENT`.
**Architecture rules:** `CLAUDE.md`. **Related:** `docs/realtime-api.md` (signaling), `docs/plan/call-recording.md` (recording legs).
**Out of scope:** music chosen or streamed by the server, hold by the caller, transfer to another agent, conference, supervisor barge-in.

## Core decision: music on the client, hold state on the server

| Concern | Where | Why |
| --- | --- | --- |
| Hold music | **Client app** (bundled audio file, looped locally) | The SFU only forwards RTP, it cannot mix. Server-side music would need one `ffmpeg` + `PlainTransport` producer per held call (CPU, bandwidth, TURN relay cost) to play a constant file. Local playback has no latency, works on a bad network, and never reaches the recording. |
| Hold state (`held_at`, events) | **Backend**, `CallSession` entity | Audit, SLA, wallboard, and the state must survive reconnects. |
| Nobody hears anybody while held | **SFU**, `consumer.pause()` on both peers | Privacy must not depend on a client mute: a modified client cannot undo it. |
| Recording during hold | Unchanged (see Decision 3) | The recorder taps the **producers** through its own `DirectTransport` (`sfu/recording/room-recording.ts`), so pausing the WebRTC consumers does not affect it. |

Server-side music only makes sense for a "dumb" client (PSTN). Ours is our own in-app client, so we keep it simple.

## What exists today

| Piece | State |
| --- | --- |
| Call statuses | `QUEUED → RINGING → ONGOING → ENDED/FAILED` (`call-session.entity.ts`, `TRANSITIONS`). No hold. |
| `CALL_EVENT` types | `ck_call_event_event_type` (last widened in V3) has no `HOLD_*` value. |
| `save()` concurrency | `WHERE id = :id AND status = :loadedStatus AND verification_status = :loadedVerification` (`call-sessions.repo.ts`). A change that keeps `status` (hold ↔ resume) is not protected yet. |
| SFU | One producer + one consumer per role. `consume` creates the consumer **paused**; the client calls `resumeConsumer` (`POST /rooms/:callUuid/peers/:role/consumers/:id/resume`). A reconnect replaces transports, producer and consumer. |
| Room recreation | `realtimeUseCases.getRtpCapabilities` calls `onRoomCreated(callUuid)` when `openRoom` created a new room (used today to re-arm recording). |
| Mock | Caller mute is client-side only (`mock/shared/api.ts`, `producer.pause()`). |

## Decisions (proposed, confirm before Wave 1)

1. **Hold is a flag inside `ONGOING`, not a new `CallStatus`.** `held_at TIMESTAMP NULL` on `CALL_SESSION`. A new status would ripple through `ix_call_status`, the dashboard queries (`status IN ('QUEUED','ONGOING')`), `isActive`, the reconnect tracker and every client. The flag keeps all of them unchanged.
2. **Only the call's agent holds and resumes.** Not the caller, not a supervisor.
3. **Recording keeps running during hold** (both legs, as today). QA sees the hold window in the call timeline (`HOLD_STARTED`/`HOLD_ENDED` events). Pausing the recording would hide what was said while held; see Open question 1.
4. **Agent actions stay allowed while held.** `verifyCaller` (the answers were given before hold), `listCallerCards`, `blockCard`, `reportFraud`, notes and tickets: checking things is the point of hold. Ending the call while held is allowed for both sides.
5. **No automatic resume.** After `CALL_HOLD_REMIND_SEC` (default 60) the agent gets a `hold_reminder`, repeated every `CALL_HOLD_REMIND_SEC`; the wallboard shows held calls and their hold age. The call never resumes by itself.
6. **Ordering against the SFU (privacy first).** Hold: pause the SFU room **first**, then commit `HOLD_STARTED`; if the commit fails, resume the room. Resume: commit `HOLD_ENDED` **first**, then resume the room. A failure therefore can only leave the line silent, never open.

## Lifecycle

```mermaid
sequenceDiagram
  participant A as Agent
  participant B as Backend
  participant S as SFU
  participant C as Caller app
  A->>B: POST /api/calls/:uuid/hold
  B->>S: POST /rooms/:uuid/hold (pause both consumers)
  B->>B: call.hold(agentId, now) → held_at, CALL_EVENT HOLD_STARTED
  B-->>A: hold_state { onHold: true, since }
  B-->>C: hold_state { onHold: true, since }
  C->>C: pause mic producer, loop hold music
  A->>B: POST /api/calls/:uuid/resume
  B->>B: call.resume(agentId, now) → held_at NULL, CALL_EVENT HOLD_ENDED (detail: heldSec)
  B->>S: DELETE /rooms/:uuid/hold (resume both consumers)
  B-->>C: hold_state { onHold: false }
  C->>C: stop music, resume mic producer
```

## Global constraints

- Clean Architecture and the `make…(deps)` + `index.ts` pattern from `CLAUDE.md`. Same name in every layer: `holdCall`, `resumeCall`.
- New env vars in `config.ts` and `.env.example`. `bun run typecheck` and `bun test` pass before each task is marked done.
- No test needs a DB. Migration SQL is checked against the local Oracle in a rolled-back transaction.

## Task 1 · Schema + domain (backend)

**Files:** `db/migrations/V7__call_hold.sql`, `src/schema-version.ts`, `src/entities/call/call-session.entity.ts`, `call-session.events.ts`, `call.errors.ts`, `src/repositories/call-sessions.repo.ts`, `tests/entities/call-session.entity.test.ts`.

1. `V7__call_hold.sql` (re-runnable, same style as V3):
   - `CALL_SESSION.held_at TIMESTAMP NULL` (UTC), added only if missing.
   - `CONSTRAINT ck_call_session_held CHECK (held_at IS NULL OR status = 'ONGOING')`.
   - Widen `ck_call_event_event_type` with `'HOLD_STARTED'`, `'HOLD_ENDED'` (the `widen` helper, marker `HOLD_STARTED`).
2. `REQUIRED_SCHEMA_VERSION = 7`.
3. Entity:
   - `hold(agentId, now)`: status must be `ONGOING` (`CallNotOngoing`), `agentId` must be the call's agent, not already held (`CallAlreadyOnHold`). Sets `heldAt`, emits `HOLD_STARTED` (actor `AGENT`).
   - `resume(agentId, now)`: same checks, must be held (`CallNotOnHold`). Clears `heldAt`, emits `HOLD_ENDED` with detail `heldSec=<n>`.
   - `endByAgent`, `endByCaller`, `markFailed`: when held, emit `HOLD_ENDED` (detail `heldSec=<n>;reason=CALL_ENDED`) before the final event and clear `heldAt`, so the CHECK holds and the timeline is closed.
   - `isOnHold`, `heldAt` getters; `heldAt` in `CallSessionSummary`.
4. Repository: read/write `held_at`. Add `held_at` to the optimistic check (`AND (held_at = :loadedHeldAt OR (held_at IS NULL AND :loadedHeldAt IS NULL))`) and to `LoadedVersion`, so a double-click hold/resume race returns 409 instead of losing an event.
5. Tests: hold/resume happy path and events, every rejection, end while held closes the hold, `heldSec` math.

## Task 2 · SFU room hold (`sfu/`)

**Files:** `sfu/media.ts`, `sfu/app.ts`, `src/gateways/media-server/*`, `tests/sfu/sfu.test.ts`, `tests/gateways/media-server/*`.

1. Room flag `held: boolean`.
   - `holdRoom(callUuid)`: set `held`, `pause()` every open consumer. Idempotent.
   - `resumeRoom(callUuid)`: clear `held`, `resume()` every consumer whose client already asked for it (track `wantsResume` per consumer). Idempotent.
2. While `held`, `resumeConsumer` records `wantsResume` and returns success **without** resuming. This is the reconnect case: a reconnecting client always calls `consume` → `resumeConsumer`, and must not reopen the line during hold.
3. Routes: `POST /rooms/:callUuid/hold`, `DELETE /rooms/:callUuid/hold` (404 when the room does not exist). `GET /rooms/:callUuid/peers/:role` and the room listing show `held`.
4. Producers are not touched, so the recorder keeps both legs.
5. `MediaServerClient.holdRoom(callUuid)` / `resumeRoom(callUuid)` + `HttpMediaServerClient`.
6. Tests: hold pauses both consumers; `resumeConsumer` while held stays paused; resume reopens only consumers the client resumed; a consumer created during hold stays paused until resume; recording legs still receive RTP while held.

## Task 3 · Use cases + signaling

**Files:** `src/use-cases/call.use-cases.ts`, `realtime.use-cases.ts`, `use-cases/index.ts`, `src/signaling/signaling-server.ts`, `src/index.ts` (sweep), `src/config.ts`, `.env.example`, tests.

1. `holdCall({ agentId, uuid })`: `readCall` + `assertCanHold` check, `mediaServer.holdRoom`, then `changeCall(call.hold(...))`. On commit failure call `resumeRoom` (log, do not mask the original error).
2. `resumeCall({ agentId, uuid })`: when the call is held, `changeCall(call.resume(...))`; then always `resumeRoom`. Idempotent: on a call that is not held it skips the commit and only resumes the room, so when the SFU call fails (502, call already resumed in the DB) the agent just presses Resume again.
3. Room recreated (`onRoomCreated`): besides re-arming the recording, call `holdRoom` when the call is held. A held call never gets an open room.
4. Hold reminder sweep: `remindHeldCalls()` finds `ONGOING` calls with `held_at <= now - CALL_HOLD_REMIND_SEC` and emits an app event `HOLD_REMINDER` (no DB write). Runs on the existing `CALL_SWEEP_INTERVAL_MS` loop. Uses `ix_call_status` (`status = 'ONGOING'`).
5. Signaling:
   - `hold_state { onHold, since }` to the call room on `HOLD_STARTED`/`HOLD_ENDED` causes, and on socket join (like `recording_state`), so a reconnecting caller restarts the music.
   - `hold_reminder { callUuid, heldSec }` to the agent room.
   - `call_state` DTOs carry `onHoldSince` (caller DTO too: the app needs it).
6. `CALL_HOLD_REMIND_SEC=60` in `config.ts` + `.env.example`.
7. Tests: privacy ordering (SFU paused before commit, resumed after), rollback on commit failure, re-hold on room recreation, reminder selection, signaling payloads on cause and on join.

## Task 4 · Controllers, routes, policies

**Files:** `src/controllers/call.controller.ts`, `call.dto.ts`, `src/routes/call.routes.ts`, dashboard repo/use case, `tests/routes/*`, `docs/openapi.yaml`, `docs/api-contract.md`.

1. `router.post("/:uuid/hold", agent, makeCallback(controller.holdCall))`, `router.post("/:uuid/resume", agent, makeCallback(controller.resumeCall))`. Params `CallUuidParams`, no body. Responses: the call DTO with `onHoldSince`.
2. Errors: 409 `CALL_NOT_ONGOING`, `CALL_ALREADY_ON_HOLD`, `CONFLICT` (race); 403 when the agent is not the call's agent; 502 when the SFU is unreachable (hold: nothing committed; resume: committed, retry is safe).
3. RBAC matrix (`tests/routes/rbac.test.ts`): only `AGENT`; caller, guest, supervisor, admin, anonymous rejected.
4. Dashboard: snapshot adds `onHold` (count of `ONGOING` with `held_at` set) and each active agent row shows `onHoldSince`; the SSE stream pushes on `HOLD_*` causes.
5. OpenAPI + `api-contract.md`: endpoints, `onHoldSince`, error codes. Call timeline shows `HOLD_STARTED`/`HOLD_ENDED`.

## Task 5 · Mock UI, E2E, docs

1. Mock agent (`mock/agent.ts`): Hold / Resume button, "On hold mm:ss" timer, reminder toast.
2. Mock caller (`mock/client.ts`): on `hold_state.onHold` pause the mic producer and loop a bundled royalty-free audio file through the same output as the call; stop on resume, on call end and on socket loss beyond the grace period. Restart from `hold_state` on rejoin.
3. Real Chromium audio proof (extend `tests/sfu/audio.test.ts`): while held, the agent's received track is silent and the caller's too; after resume both are non-silent; the recording still has both legs.
4. `docs/realtime-api.md`: `hold_state`, `hold_reminder`, `onHoldSince`, the client rules (music local, mic paused, never resume media on your own). Postman: Hold / Resume requests.
5. `CLAUDE.md` implementation status row.

**Mobile app notes (frontend team):** play the music through the call audio session (iOS `AVAudioSession` `.playAndRecord` / Android `MODE_IN_COMMUNICATION`) so it follows earpiece / speaker / Bluetooth routing; duck or stop it on an incoming system call; show "Anda sedang ditahan, mohon tunggu" with the hold timer.

## Edge cases checklist

- [ ] Double-click Hold: second request 409 `CALL_ALREADY_ON_HOLD` (or `CONFLICT` from the optimistic check), SFU `holdRoom` is idempotent.
- [ ] Hold, then caller reconnects (any of the 4 reconnect cases): new consumer stays paused, `hold_state` on join restarts the music.
- [ ] Hold, then SFU room is recreated (worker died, idle cleanup): `onRoomCreated` re-holds before media flows.
- [ ] Hold, SFU unreachable: 502, nothing committed, caller still connected normally.
- [ ] Hold commit fails after SFU paused: room resumed, error returned.
- [ ] Resume commit OK, SFU resume fails: 502, line stays silent (never open); pressing Resume again only resumes the room.
- [ ] Caller hangs up while held: `HOLD_ENDED` (reason `CALL_ENDED`) then `ENDED`; music stops; room closes.
- [ ] Agent ends while held: same, `ended_by = AGENT`.
- [ ] Reconnect grace (45 s) expires while held: `FAILED`, hold closed.
- [ ] Agent goes offline / force-offline while a call is held: existing `forceAgentOffline` behavior; hold is closed with the call.
- [ ] Recording consent given while held: recording arms as usual (producers untouched).
- [ ] Wallboard counts held calls as `ONGOING` and separately as `onHold`.

## Open questions

1. **Recording while held:** keep both legs (proposal), pause only the agent leg, or pause both? Bank policy decides; pausing needs a `pause`/`resume` on `RoomRecording` and a gap marker in the manifest.
2. **Maximum hold:** reminder only (proposal), or auto-resume / supervisor alert after N minutes?
3. **Music asset:** which track (licensing) and whether it is the same for every app version, or configurable from the backend later.
4. **Caller sees hold time?** Show the timer in the app (proposal) or only a message.
