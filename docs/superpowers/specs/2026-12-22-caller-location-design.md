# Caller location sharing: design

Date: 2026-12-22 · Size: small change

## Why

The agent handling a call should be able to see where the caller is. The caller can share their location while waiting in the queue or during the call.

## Goals

- The caller's app sends its location for its own call, before the agent answers or during the call.
- The agent who answered the call sees the location, including one shared while the call was queued, and sees updates live.
- The mock UI shows it end to end, with a Leaflet map in the agent workspace.

## Non-goals

- No continuous tracking. Each share is one position; the caller taps again to update it.
- No location history, and no address lookup (coordinates → street name).
- No location for supervisors, the wallboard or the recordings screen.
- Sharing is optional. Refusing it, or a GPS failure, never blocks or delays the call.
- `wondr_react_native` and `wondrcsFrontend` are separate repositories and are not changed here. The API docs cover what they need.

## Approaches considered

1. **Separate endpoint after `POST /api/calls` (chosen by the user).** One endpoint works before and during the call, and a slow GPS fix never delays joining the queue.
2. Location inside `POST /api/calls`. Rejected: the call would wait for GPS, and a second way to send would still be needed during the call.
3. Socket.IO only, nothing stored. Rejected: no agent is connected while the caller is queued, so the location would be lost.

Where it is stored: **columns on `CALL_SESSION` (chosen by the user)**. A separate `CALL_LOCATION` table was the other option; it isolates the data better but adds a table and a repository. Memory only was the third; it loses the location on a restart.

## Design

Everything below except the endpoint, the `CALL_SESSION` columns and Leaflet is the builder's call, open to correction.

### API

`POST /api/calls/:uuid/location`, policy `requireCaller` (wondr, guest or call token), rate limited per call.

```json
{ "latitude": -6.2023, "longitude": 106.8186, "accuracy": 12.5, "capturedAt": "2026-12-22T04:00:00Z" }
```

- `latitude` -90..90, `longitude` -180..180, `accuracy` in metres (optional), `capturedAt` ISO-8601.
- Phone clocks can be wrong, so a `capturedAt` in the future is stored as the server's time.
- Returns `{ sharedAt }` (server time).
- Errors: `400` invalid body, `404` unknown call or someone else's call, `409` call already ended, `429` too many updates.

### Storage

Migration `V9__caller_location.sql`; `REQUIRED_SCHEMA_VERSION` becomes 9.

- Five new nullable columns on `CALL_SESSION`: `location_latitude`, `location_longitude`, `location_accuracy`, `location_captured_at`, `location_shared_at`. A new share overwrites the old values.
- **The location never enters `CallSessionSummary`.** That type feeds the call list, call details, recordings and dashboard, so adding it there would show it to every staff role. It is read through its own repository function.
- New call event `LOCATION_SHARED`, written on the first share only. It records that the caller shared, **never the coordinates**, because `CALL_EVENT` is append-only and could not be cleaned up.
- The existing sweep sets the five columns back to NULL about one minute after the call ends, the same window in which the agent can still join the finished call.

### Showing it to the agent

- New Socket.IO event `caller_location` with `{ latitude, longitude, accuracy, capturedAt, sharedAt }`, sent only to the agent side of the call room.
- Sent when the agent joins the call after answering (covers locations shared in the queue, and reconnects), and again on every update.
- An agent whose phone is only ringing does not see it, since they may still reject the call.
- No GET endpoint: the socket already sends the current value on every join.

### Code

- `CallSession` gets a method that checks the call is still active and records the event.
- `call-sessions.repo.ts` saves the columns with the call, and gets one function to read the location and one to clear it.
- `callUseCases.shareLocation` reuses the existing ownership check and conflict retry, then publishes an app event after the commit. Signaling turns that into `caller_location`.
- Coordinates are never logged.

### Mock UI

- **Client:** a "Bagikan lokasi" button using the browser's `navigator.geolocation`. Tapped before calling, the position is sent right after the call is created. Tapped during the call, it is sent at once. Browsers allow this only on HTTPS or `localhost`.
- **Agent:** a map card in the softphone tab with a marker, an accuracy circle and the time it was shared. It is hidden until a location arrives and cleared when the call ends.
- `leaflet` and `@types/leaflet` are dev dependencies, bundled by `mock/server.ts`, which also serves the Leaflet CSS.
- Map images come from OpenStreetMap with its required attribution. The tile URL is one constant.
- Loading map images tells OpenStreetMap roughly which area is being viewed. That is acceptable for the mock, but production needs a tile provider approved by the bank.

### Tests and docs

- Entity, use case (ownership, ended call, overwrite, one event only, conflict retry), route and role matrix, signaling (agent only, sent on join and on update), sweep.
- Repository SQL and the migration checked on the local Oracle, rolled back.
- Manual check of both mock pages in a browser.
- Update `docs/api-contract.md`, `docs/openapi.yaml`, `docs/realtime-api.md` and `CLAUDE.md`.

## Left to the builder

The exact rate limit, column precision, and the layout of the map card.
