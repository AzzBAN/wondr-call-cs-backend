# Frontend Adjustment Guide — Hold Call (`V8`)

The backend and mediasoup SFU now implement server-side **Hold Call** with SFU consumer pausing (`POST /api/calls/:uuid/hold`, `POST /api/calls/:uuid/resume`), real-time Socket.IO events (`hold_state`, `hold_reminder`), persisted `onHoldSince` state across reloads/reconnects, and supervisor wallboard metrics.

Reference specs in this repo:
- REST contract: [`docs/api-contract.md`](./api-contract.md) & [`docs/openapi.yaml`](./openapi.yaml)
- Socket.IO & SSE events: [`docs/realtime-api.md`](./realtime-api.md)
- Working reference client: [`mock/agent.ts`](../mock/agent.ts), [`mock/client.ts`](../mock/client.ts), [`mock/shared/api.ts`](../mock/shared/api.ts)

---

## 1. Why the Current FE Implementation Needs Changes

`wondrcsFrontend` currently implements Hold **purely client-side** in `src/lib/backend.ts` (`VoiceEngine.toggleHold()`), which swaps the agent's microphone track for synthesized hold music (`producer.replaceTrack`) and locally mutes `<audio>`.

With server-side SFU hold live, keeping the client-side implementation causes four bugs:

1. **Both audio directions are paused at the SFU during hold.** Any hold music injected on the agent's WebRTC track will never reach the caller (and if the hold API is not called, there is no server-enforced privacy, no audit trail, no wallboard visibility, and the injected music pollutes the QA call recording).
2. **Hold state is lost on page refresh or WebRTC reconnect.** `useAgentConsole.ts` initializes `onHold: false` and resets `onHold: false` inside `attachVoice()`.
3. **Call timeline event labels do not match backend event types.** FE maps `CALL_HELD` / `CALL_RESUMED`, whereas the backend writes `HOLD_STARTED` / `HOLD_ENDED`.
4. **Supervisor wallboard misses the new hold metrics.** `ApiDashboardSnapshot.onHold` and `ApiRosterEntry.onHoldSince` are not yet typed or displayed.

---

## 2. Backend Contract Summary

### 2.1 HTTP Endpoints (`AGENT` role only)

| Method & Path | Purpose | Success (`200`) | Key Errors |
| --- | --- | --- | --- |
| `POST /api/calls/:uuid/hold` | Pause both SFU consumers and mark call held | `StaffCall` with `onHoldSince: "<ISO-8601 UTC>"` | `404 CALL_NOT_FOUND`, `409 AGENT_NOT_ASSIGNED`, `409 CALL_NOT_ONGOING`, `409 CALL_ALREADY_ON_HOLD`, `502 UPSTREAM_ERROR` (SFU unreachable — call stays unheld) |
| `POST /api/calls/:uuid/resume` | Clear hold state and resume both SFU consumers (**idempotent** on retry after `502`) | `StaffCall` with `onHoldSince: null` | `404 CALL_NOT_FOUND`, `409 AGENT_NOT_ASSIGNED`, `409 CALL_NOT_ONGOING`, `409 CALL_NOT_ON_HOLD`, `502 UPSTREAM_ERROR` (DB cleared, SFU retry needed — retry `POST /resume` safely) |

> **Notes:**
> - Call `status` stays `"ONGOING"` while held; hold is represented by `onHoldSince: string | null`.
> - Card actions, verification, notes, and tickets remain allowed while a call is on hold.
> - Ending or failing a held call automatically closes the hold and records `HOLD_ENDED` (`heldSec=<n>;reason=CALL_ENDED`).
> - Call recording keeps both legs running untouched across hold/resume.

### 2.2 Call & Dashboard DTO Additions

- **`StaffCall`** (`GET /api/calls/:uuid`, `GET /api/calls`, `POST /api/calls/:uuid/{answer,hold,resume,end,...}`):
  ```ts
  onHoldSince: string | null; // ISO-8601 UTC timestamp when held, otherwise null
  ```
- **`CallerCall`** (`GET /api/calls/:uuid/status`, `POST /api/calls`):
  ```ts
  onHoldSince: string | null;
  ```
- **`DashboardSnapshot`** (`GET /api/dashboard/snapshot`, SSE `snapshot` event on `GET /api/dashboard/stream`):
  ```ts
  onHold: number; // subset of activeCalls currently on hold
  agents: {
    counts: Record<AgentAvailability, number>;
    roster: Array<{
      id: number;
      fullName: string;
      employeeCode: string | null;
      availability: AgentAvailability;
      statusChangedAt: string;
      currentCallUuid: string | null;
      onHoldSince: string | null;
    }>;
  };
  ```
- **`CALL_EVENT` timeline types**:
  - `HOLD_STARTED` (detail: `null`)
  - `HOLD_ENDED` (detail: `heldSec=<n>` or `heldSec=<n>;reason=CALL_ENDED`)

### 2.3 Socket.IO Events (`/ws/signaling`)

- **Call socket** (`join_call`):
  - `call_state` payload includes `onHoldSince: string | null`.
  - `hold_state` emitted on hold/resume **and** immediately on `join_call` / rejoin:
    ```ts
    type HoldStatePayload =
      | { onHold: true; since: string }
      | { onHold: false };
    ```
- **Agent socket** (`agent_connect`):
  - `hold_reminder` emitted periodically (default every `60 s`, configured via `CALL_HOLD_REMIND_SEC`) while the agent has a held call (calls **never** auto-resume):
    ```ts
    type HoldReminderPayload = {
      callUuid: string;
      heldSec: number;
    };
    ```

---

## 3. Required Adjustments in `wondrcsFrontend` (Agent & Supervisor Web)

| File | Current Behavior | Required Change |
| --- | --- | --- |
| `src/lib/backend.ts` (`VoiceEngine.toggleHold`, ~lines 224–264) | Replaces mic track with `createHoldMusicBuffer` and mutes `<audio>`. | **Remove** `toggleHold()` track replacement and hold-music injection from `VoiceEngine`, and remove the unused `createHoldMusicBuffer` import in `backend.ts`. The SFU pauses both consumers server-side, and the mobile caller plays hold music locally. Keep `src/lib/holdMusic.ts` only because `src/hooks/useAudioDevices.ts` uses it for speaker testing. |
| `src/lib/staffApi.ts` (`StaffCall`, ~lines 13–29) | `StaffCall` does not include `onHoldSince`. | Add `onHoldSince: string \| null` to `StaffCall`, and add API helpers `holdCall(uuid)` (`POST /api/calls/${uuid}/hold`) and `resumeCall(uuid)` (`POST /api/calls/${uuid}/resume`). |
| `src/hooks/useAgentConsole.ts` (~lines 67, 238, 306–312) | `toggleHold` calls `engine.toggleHold()`; `callFor()` hardcodes `onHold: false`; `attachVoice()` resets `onHold: false`; no `hold_state` or `hold_reminder` listeners. | 1. Store `onHoldSince: string \| null` on the call state (derive `onHold = onHoldSince !== null`).<br>2. Change `toggleHold(uuid)` to call `POST /api/calls/:uuid/hold` or `POST /api/calls/:uuid/resume`, update state from the response's `onHoldSince`, and surface an error toast on failure (on `502 UPSTREAM_ERROR`, allow the agent to retry `resume`).<br>3. Initialize `onHold` / `onHoldSince` from `call.onHoldSince` in `callFor()` and when handling `call_state` so reload/rejoin preserves hold.<br>4. **Remove** the `onHold: false` reset inside `attachVoice()`.<br>5. Listen for `hold_state` on the **call socket** (`{ onHold: true, since }` → set `onHoldSince = since`; `{ onHold: false }` → set `onHoldSince = null`).<br>6. Listen for `hold_reminder` on the **agent socket** (`{ callUuid, heldSec }`) and show a non-blocking reminder toast/banner (e.g., `"Panggilan masih ditahan (01:00)"`). |
| `src/components/organisms/call/ActiveCallCard.tsx` (~lines 52–102) | Shows `DITAHAN` badge and `Tahan` / `Lanjutkan` button; no hold duration timer; disables Hold when `!audioReady`. | 1. Render a live `mm:ss` hold timer computed from `onHoldSince` while `call.onHold` is true.<br>2. Gate the **Tahan / Lanjutkan** button on `call.phase === 'active'` (and a pending request flag) rather than only `audioReady`, so the agent can still hold/resume while audio is reconnecting. |
| `src/lib/labels.ts` (`CALL_EVENT_LABEL`, ~lines 77–78) | Maps `CALL_HELD` / `CALL_RESUMED`. | Add `HOLD_STARTED: 'Panggilan ditahan'` and `HOLD_ENDED: 'Panggilan dilanjutkan'` to `CALL_EVENT_LABEL` (optionally format `detail` such as `heldSec=35` / `reason=CALL_ENDED`). |
| `src/api/types.ts` (~lines 84–122) | `ApiDashboardSnapshot` has `activeCalls` only; `ApiRosterEntry` has `currentCallUuid` only. | Add `onHold: number` to `ApiDashboardSnapshot` and `onHoldSince: string \| null` to `ApiRosterEntry`. |
| `src/components/organisms/wallboard/FloorKpis.tsx` & `AgentStatusGrid.tsx` | Wallboard does not display held call count or per-agent hold indicator. | 1. Show `onHold` count in `FloorKpis` (note: `activeCalls` still includes held calls).<br>2. In `AgentStatusGrid`, show an "On hold `mm:ss`" badge on roster cards where `onHoldSince !== null`. |

---

## 4. Requirements for the Mobile Caller App (`wondr` App)

Hold music is rendered **locally on the caller's device** (never transmitted through the SFU):

1. **Sync on join & updates:** Read `call_state.onHoldSince` on initial join/rejoin and listen for `hold_state` on the call socket.
2. **When entering hold (`{ onHold: true, since }`):**
   - Pause the local microphone `producer` (do not overwrite the user's manual mute state).
   - Start looping the bundled hold music asset locally on the active voice audio session (iOS `AVAudioSession` `.playAndRecord` / Android `MODE_IN_COMMUNICATION`).
   - Show the hold banner (e.g. `"Anda sedang ditahan, mohon tunggu"`) with a live elapsed timer derived from `since`.
3. **When leaving hold (`{ onHold: false }`), call ends (`ENDED` / `FAILED` / `CANCELLED` / `MISSED`), or disconnect exceeds the 45 s reconnect grace:**
   - Stop hold music immediately.
   - If the call is still `ONGOING` and the caller was not manually muted, resume the local microphone `producer`.
4. **Do not override remote audio pause:** Even if the client reconnects its WebRTC transport while held, the SFU keeps the consumer paused until the agent calls `POST /api/calls/:uuid/resume`.

---

## 5. QA Verification Checklist (After FE Updates)

- [ ] **Hold & Resume:** Clicking **Tahan** calls `POST /api/calls/:uuid/hold`, shows `DITAHAN` + live `mm:ss` timer, silences both agent and caller audio immediately, and starts local hold music on the caller side. Clicking **Lanjutkan** calls `POST /api/calls/:uuid/resume`, stops hold music, and restores two-way voice.
- [ ] **Reload / Reconnect persistence:** Refreshing the agent browser or reconnecting the caller while held keeps the call held, preserves the `onHoldSince` timer, and does not leak audio.
- [ ] **Hold reminder:** Holding a call for ≥ 60 s delivers `hold_reminder` on the agent socket and displays the reminder toast/banner without auto-resuming.
- [ ] **End while held:** Ending a held call closes hold cleanly, stops caller hold music, and logs `HOLD_ENDED` (`heldSec=…;reason=CALL_ENDED`) in the call timeline with Indonesian labels.
- [ ] **Wallboard:** Supervisor wallboard displays `onHold` count and per-agent `On hold mm:ss` badge in real time via SSE.
- [ ] **QA Recording:** Playing back a consented call that was held contains both voice legs cleanly without injected agent-side hold music.
