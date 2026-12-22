# Caller Location Sharing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A caller can send their location before or during a call, and the agent who answered sees it live, on a Leaflet map in the mock UI.

**Architecture:** `POST /api/calls/:uuid/location` → `callUseCases.shareLocation` → `CallSession.shareLocation` → five nullable columns on `CALL_SESSION`. After the commit a `LOCATION_UPDATED` app event makes signaling emit `caller_location` to the agent side only. The existing sweep clears the columns one minute after the call ends.

**Tech Stack:** Bun, Express 5, Oracle (`oracledb`), Socket.IO, zod, `leaflet` 1.9.4 (mock only).

**Spec:** `docs/superpowers/specs/2026-12-22-caller-location-design.md`

## Global Constraints

- Work on branch `feat/caller-location`, created from `main`. Do not stage `checkpoint2.txt` or `docs/promo-video/`.
- Coordinates never appear in `CallSessionSummary`, `CallResponse`, `CallerCallResponse`, `CALL_EVENT.detail`, the dashboard stream or logs.
- Only the agent side of the call room receives `caller_location`, and only once the call has been answered.
- `LOCATION_SHARED` is recorded on the first share of a call only.
- Location is kept until 60 seconds after `ended_at`, then all five columns become NULL.
- Rate limit: 30 shares per call and device per `rateLimits.windowMs` (15 minutes). No new env var.
- Follow the layer rules in `CLAUDE.md`. `bun run typecheck` and `bun test` pass before every commit.

## Review Focus

1. The phone reports no accuracy (`null`, as `expo-location` may) → accepted and stored as null. (Task 3)
2. The agent answers at the moment the caller shares → the share retries and the agent still gets the position. (Task 2)
3. Phone clock is ahead → stored as server time, not rejected. (Task 1)
4. The caller denies permission or GPS times out in the mock → the call still starts. (Task 5)
5. A second call in the agent page → the first caller's marker is gone. (Task 5)

---

### Task 1: Entity, migration and repository

**Files:**
- Create: `db/migrations/V9__caller_location.sql`
- Modify: `src/entities/call/call-session.entity.ts`, `call-session.events.ts`, `call.errors.ts`, `src/schema-version.ts` (→ 9), `src/repositories/call-sessions.repo.ts`, `tests/fakes/call-session-repository.fake.ts`
- Test: `tests/entities/call-session.entity.test.ts`; `tests/scripts/migrations.test.ts` already checks that the file parses and matches the schema version

**Interfaces produced:**

```ts
// call-session.entity.ts
export type LocationInput = { latitude: number; longitude: number; accuracy: number | null; capturedAt: Date };
export type CallerLocation = LocationInput & { sharedAt: Date };
// CallSessionState gains: locationLatitude, locationLongitude, locationAccuracy: number | null;
//                         locationCapturedAt, locationSharedAt: Date | null
CallSession.shareLocation(input: LocationInput, now: Date): void
get location(): CallerLocation | null

// call.errors.ts
export class CallAlreadyEnded extends DomainError { readonly code = "CALL_ALREADY_ENDED"; } // "The call has already ended"

// CallSessionRepository
findLocation(callUuid: string): Promise<CallerLocation | null>;            // read side, no tx
clearLocationsEndedBefore(tx: Tx, cutoff: Date): Promise<number>;           // rows cleared
```

- [ ] **Step 1: Write the failing entity tests** in a new `describe("shareLocation")`, using the file's existing helpers and `T0`. `POS = { latitude: -6.2023456789, longitude: 106.8186, accuracy: 12.34, capturedAt: T0 }`.
  - `"works while QUEUED, RINGING and ONGOING"`: for each status, `call.location` equals `{ latitude: -6.202346, longitude: 106.8186, accuracy: 12.3, capturedAt: T0, sharedAt: now }`.
  - `"records LOCATION_SHARED once, without coordinates"`: after two shares, `pullEvents()` holds exactly one `{ type: "LOCATION_SHARED", actor: { type: "CALLER" }, detail: null, occurredAt: <first now> }`, and `call.location` is the second position.
  - `"a capturedAt in the future becomes the server time"`: `capturedAt = now + 1h` → `location.capturedAt` equals `now`.
  - `"refuses a call that is over"`: ENDED, CANCELLED, MISSED and FAILED each throw `CallAlreadyEnded`.
  - `"refuses impossible values"`: latitude `90.1`, longitude `-180.1`, latitude `NaN` and accuracy `-1` each throw `InvalidCallInput`.
  - `"never reaches the summary"`: no key of `toCallSessionSummary(call)` matches `/location|latitude|longitude/i`.
- [ ] **Step 2: Run** `bun test tests/entities/call-session.entity.test.ts`. Expected: the new tests fail because `shareLocation` does not exist.
- [ ] **Step 3: Implement the entity.** Round coordinates to 6 decimals and accuracy to 1. Use the existing `isActive(status)`. Emit the event only when `locationSharedAt` was null. Add the five nulls to `blank()`. Leave `toCallSessionSummary` unchanged.
- [ ] **Step 4: Write the migration**, in V8's style (Indonesian header, safe to run again):
  - `location_latitude NUMBER(8,6)`, `location_longitude NUMBER(9,6)`, `location_accuracy NUMBER(8,1)`, `location_captured_at TIMESTAMP`, `location_shared_at TIMESTAMP`, all nullable.
  - `ck_call_session_location`: latitude, longitude, captured_at and shared_at are all NULL together with accuracy also NULL, or those four are all NOT NULL with latitude in -90..90, longitude in -180..180 and accuracy NULL or >= 0.
  - Index `ix_call_location_shared` on `CALL_SESSION (location_shared_at)`. Oracle leaves NULLs out, so it holds only the few calls that still have a location.
  - Widen `ck_call_event_event_type` with `LOCATION_SHARED`, keeping every V8 value.
- [ ] **Step 5: Implement the repository.** Add the columns to `CallSessionRow`, `COLUMNS`, `UPDATABLE` and `toEntity`. The INSERT stays as it is, because a new call never has a location. `clearLocationsEndedBefore` is one UPDATE `WHERE location_shared_at IS NOT NULL AND ended_at < :cutoff`. Implement both functions in the fake too.
- [ ] **Step 6: Run** `bun test tests/entities tests/scripts && bun run typecheck`. Expected: pass.
- [ ] **Step 7: Check on the local Oracle.** `bun run db:migrate`, then `bun run db:status` shows V9 applied. With a throwaway script in the scratchpad that always rolls back: save a location, read it with the same SQL inside the transaction, clear it, and confirm that the constraint refuses a latitude without a longitude.
- [ ] **Step 8: Commit** `feat(location): store the caller's location on CALL_SESSION`

---

### Task 2: Use cases and cleanup

**Files:**
- Modify: `src/use-cases/call.use-cases.ts`, `src/use-cases/app-events.ts`, `src/use-cases/dashboard-stream.ts`, `src/index.ts`
- Test: `tests/use-cases/call.use-cases.test.ts`, `tests/use-cases/dashboard-stream.test.ts`

**Interfaces:**
- Consumes: everything Task 1 produces
- Produces:

```ts
// CallUseCases
shareLocation(input: { caller: CallerIdentity; uuid: string; location: LocationInput }): Promise<{ sharedAt: Date }>;
getCallerLocation(input: { uuid: string }): Promise<CallerLocation | null>; // for signaling
clearFinishedLocations(): Promise<number>;                                  // sweep
// AppEvent
| { type: "LOCATION_UPDATED"; callUuid: string; status: CallStatus; location: CallerLocation }
```

- [ ] **Step 1: Write the failing tests**, `describe("caller location")`:
  - `"saves, then announces after the commit"`: result is `{ sharedAt: T0 }`; the published events are `CALL_CHANGED` with cause `LOCATION_SHARED`, then `LOCATION_UPDATED` with the position and status `QUEUED`.
  - `"a second share overwrites and publishes only LOCATION_UPDATED"`.
  - `"someone else's call is a 404"`: another device, and a guest token for another call, both reject with `{ code: "NOT_FOUND" }`; nothing is saved.
  - `"an ended call is refused"`: rejects with `CallAlreadyEnded`; nothing is published.
  - `"retries when the agent answers at the same moment"`: the fake's first `save` conflicts and the call becomes ONGOING; the share succeeds and `LOCATION_UPDATED.status` is `ONGOING`.
  - `"clearFinishedLocations clears only calls that ended more than 60 s ago"`: with calls ended 61 s ago, ended 59 s ago and still ongoing, it returns `1` and only the first loses its location.
  - In the dashboard stream test, `"LOCATION_UPDATED sends nothing to the wallboard"`.
- [ ] **Step 2: Run** `bun test tests/use-cases/call.use-cases.test.ts`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** `shareLocation` is `retryOnConflict` around `changeCall`, with `assertOwnedBy` first and `call.shareLocation` second. `changeCall` publishes `CALL_CHANGED` itself, so queue `LOCATION_UPDATED` after it to keep the order in the first test. Use a constant `LOCATION_KEEP_MS = 60_000`. In `dashboard-stream.ts`, add the case next to `HOLD_REMINDER`. In `src/index.ts`, add `{ name: "caller locations", run: () => callUseCases.clearFinishedLocations() }` before `dispatch` in `sweepSteps`.
- [ ] **Step 4: Run** `bun test tests/use-cases && bun run typecheck`. Expected: pass.
- [ ] **Step 5: Commit** `feat(location): share, announce and clear the caller's location`

---

### Task 3: HTTP endpoint

**Files:**
- Modify: `src/controllers/call.dto.ts`, `src/controllers/call.controller.ts`, `src/policies/policies.ts`, `src/routes/call.routes.ts`, `docs/api-contract.md`, `docs/openapi.yaml`
- Test: `tests/routes/call.routes.test.ts`, `tests/routes/rbac.test.ts`

**Interfaces:**
- Consumes: `callUseCases.shareLocation`
- Produces: `ShareLocationBody` (zod const and type), `limitLocationShare: RequestHandler[]` on `Policies`, optional `locationSharePerCall?: number` on `RateLimitConfig` (default 30)

```ts
export const ShareLocationBody = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracy: z.number().min(0).max(9_999_999).nullish(),
  capturedAt: z.iso.datetime({ offset: true }),
});
```

- [ ] **Step 1: Write the failing tests:**
  - A valid body as `guest` → `200`, `data` is exactly `{ sharedAt }`, and the use case received a `Date` for `capturedAt`.
  - `accuracy: null` and a missing `accuracy` both reach the use case as `null`.
  - Latitude `91`, longitude `"106"`, a missing `capturedAt` and `capturedAt: "yesterday"` → `400 VALIDATION_ERROR` naming the field.
  - `CallAlreadyEnded` from the use case → `409` with code `CALL_ALREADY_ENDED`.
  - The 31st request for one call → `429`; a different call from the same device is still `200`.
  - `rbac.test.ts`: `{ method: "POST", path: "/api/calls/CALL-1/location", body: <valid>, allowed: CALLER_ACTORS }`.
- [ ] **Step 2: Run** `bun test tests/routes/call.routes.test.ts tests/routes/rbac.test.ts`. Expected: the new tests fail with 404.
- [ ] **Step 3: Implement** the route as `router.post("/:uuid/location", requireCaller, ...limitLocationShare, makeCallback(controller.shareLocation))`. The limiter runs after `requireCaller` and its key is `` `${req.caller.deviceId}:${req.params.uuid}` ``, so nobody can use up another caller's limit.
- [ ] **Step 4: Document** the endpoint in `docs/api-contract.md` and `docs/openapi.yaml`, including `LOCATION_SHARED` in the event type enum.
- [ ] **Step 5: Run** `bun test tests/routes tests/policies && bun run typecheck`. Expected: pass.
- [ ] **Step 6: Commit** `feat(location): add POST /api/calls/:uuid/location`

---

### Task 4: `caller_location` over Socket.IO

**Files:**
- Modify: `src/signaling/signaling-server.ts`, `docs/realtime-api.md`
- Test: `tests/signaling/signaling-server.test.ts` (add a `locationByCall` option to `createHarness`, like `recordingByCall`)

**Interfaces:**
- Consumes: `callUseCases.getCallerLocation`, the `LOCATION_UPDATED` event
- Produces: event `caller_location` with `{ latitude, longitude, accuracy, capturedAt, sharedAt }`, dates as ISO strings

- [ ] **Step 1: Write the failing tests**, `describe("caller_location")`:
  - `"the agent gets a location shared in the queue when joining"`: exactly one event with the full payload.
  - `"an update reaches the agent and never the caller"`: with both sockets connected, publish `LOCATION_UPDATED` with status `ONGOING`; the agent receives it, and after `h.signaling.idle()` the caller has received nothing.
  - `"nothing is sent before the call is answered"`: status `RINGING`, both on join and on update → no event on the agent's call socket or staff socket.
  - `"no location, no event"`: joining a call without a location emits nothing.
- [ ] **Step 2: Run** `bun test tests/signaling/signaling-server.test.ts`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** On join: when the role is `AGENT` and the status is neither `QUEUED` nor `RINGING`, read the location and emit it to that socket. On `LOCATION_UPDATED` with status `ONGOING`: emit to `callSideRoom(uuid, "AGENT")`. Run both through `busSerial` with the key `` `call:${uuid}` ``, so an older position read on join cannot arrive after a newer update.
- [ ] **Step 4: Document** the event in `docs/realtime-api.md`, marked *(AGENT only)*.
- [ ] **Step 5: Run** `bun test tests/signaling && bun run typecheck`. Expected: pass.
- [ ] **Step 6: Commit** `feat(location): send caller_location to the call's agent`

---

### Task 5: Mock UI with Leaflet

**Files:**
- Create: `mock/location-map.ts`
- Modify: `package.json` + `bun.lock` (`bun add -d leaflet@1.9.4 @types/leaflet`), `mock/server.ts`, `mock/agent.html`, `mock/agent.ts`, `mock/client.html`, `mock/client.ts`, `mock/shared/api.ts`, `mock/README.md`, `CLAUDE.md`

**Interfaces:**
- Consumes: the endpoint (Task 3) and `caller_location` (Task 4)
- Produces:

```ts
// mock/location-map.ts
export type CallerLocationEvent = { latitude: number; longitude: number; accuracy: number | null; capturedAt: string; sharedAt: string };
export function makeLocationMap(container: HTMLElement): { show(location: CallerLocationEvent): void; clear(): void };
```

- [ ] **Step 1: Serve Leaflet's CSS** from `node_modules/leaflet/dist/leaflet.css` as `/leaflet.css`, added to `ASSETS` and to the static route list, and linked in `agent.html`.
- [ ] **Step 2: Write `makeLocationMap`.** Create the map on the first `show`, and call `invalidateSize()` after its card becomes visible. Use `L.circleMarker` for the position, so no marker image files are needed, and `L.circle` for the accuracy when it is not null. Tiles: `const TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png"` with the attribution `&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors`. `clear()` removes both layers.
- [ ] **Step 3: Agent page.** Add a "Caller location" card below the active call card in `#tab-softphone`: the map, the accuracy in metres and the time shared. Show it on `caller_location`. Hide and clear it when the call reaches a final status and when another call is attached. Do not pass coordinates to `addLog`.
- [ ] **Step 4: Client page.** Add a "Bagikan lokasi" button to the start screen and the call screen. It uses `navigator.geolocation.getCurrentPosition` with `{ enableHighAccuracy: true, timeout: 10_000, maximumAge: 0 }`.
  - Before a call: keep the position in memory and send it after `POST /api/calls` succeeds, for both guest and logged-in calls, without awaiting it before entering the call.
  - During a call: send it at once, and change the label to "Perbarui lokasi".
  - Denied, timed out or a failed request: show a toast. The call is never blocked.
  - Forget the kept position once it is sent. Do not pass coordinates to `logEvent`.
- [ ] **Step 5: Check in a browser** with `bun run dev:all` and `bun run dev:mock`, overriding geolocation to `-6.2023, 106.8186`:
  - Share before calling, answer as `agent1` → the map shows Jakarta.
  - Share a new position during the call → the marker moves without a reload.
  - Reload the agent page and rejoin → the map comes back.
  - Deny permission → the call still starts.
  - End the call → the map disappears; about a minute later the five columns are NULL.
  - Start a second call without sharing → no map.
  - Sign in as `supervisor` → `GET /api/calls/:uuid` shows no location.
- [ ] **Step 6: Update `CLAUDE.md`** (migrations up to V9, the implementation status row) and `mock/README.md` (the button, HTTPS or `localhost` only, map images load from OpenStreetMap).
- [ ] **Step 7: Run** `bun test && bun run typecheck`. Expected: pass.
- [ ] **Step 8: Commit** `feat(mock): share the caller's location and show it on a Leaflet map`
