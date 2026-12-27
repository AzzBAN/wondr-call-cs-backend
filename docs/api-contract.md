# wondr Care — Frontend API Contract (Phase 1 + Phase 1.5)

> **Source of Truth:** Generated directly from the implemented backend routes, Zod DTOs, domain entities, SSE stream hub, and Socket.IO signaling server.
>
> - **Interactive Swagger UI (live):** `http://localhost:3000/docs` *(enabled in `development`, `staging`, `test`; disabled in `production`)*
> - **OpenAPI 3.0.3 YAML Spec:** [`docs/openapi.yaml`](./openapi.yaml) *(also served live at `GET /docs/openapi.yaml`)*
> - **Detailed WebRTC / Socket.IO Guide:** [`docs/realtime-api.md`](./realtime-api.md)
> - **Postman Collections:** [`postman/README.md`](../postman/README.md)

---

## 1. Base URLs & Environments

| Service | Local URL | Purpose |
| --- | --- | --- |
| **wondr Care Backend (REST + SSE + Socket.IO)** | `http://localhost:3000` | Main API server (`/api/**`, `/health*`, `/ws/signaling`, `/docs`) |
| **Core Banking & Wondr Auth Simulator (`core-sim`)** | `http://localhost:4000` | Local dev Wondr customer login (`/wondr/auth/login`, `/wondr/auth/refresh`, `/wondr/auth/logout`) |
| **Mockup Same-Origin Proxy (Optional)** | `http://localhost:5173` | Reference UI + reverse proxy for `/api/**`, `/wondr/**`, `/ws/signaling` |

---

## 2. Standard Response & Error Envelopes

Every JSON endpoint (except `GET /api/dashboard/stream`, which is `text/event-stream`) returns one of two shapes:

### Success Envelope
```json
{
  "success": true,
  "data": {},
  "server_time": "2026-12-07T09:00:00.000Z"
}
```

### Error Envelope
```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": [
      { "in": "body", "path": "callReason", "message": "Invalid option" }
    ]
  },
  "server_time": "2026-12-07T09:00:00.000Z",
  "server_message": "AppError: Request validation failed"
}
```
> `server_message` is only returned in `development` and `staging`. Never show `server_message` to end users.

### Paginated List Shape (`data`)
```ts
export interface Page<T> {
  items: T[];
  page: number;     // 1-based
  pageSize: number; // 1..100 (default 20)
  total: number;    // Total matching rows across all pages
}
```

### HTTP Status & Error Code Catalog

| HTTP | `error.code` | When it happens |
| --- | --- | --- |
| `400` | `BAD_REQUEST` | Malformed JSON, guest sending `context` on `POST /api/calls`, invalid date filter |
| `400` | `VALIDATION_ERROR` | Zod validation failed (`error.details` = `{ in: "params" \| "query" \| "body", path: string, message: string }[]`) |
| `401` | `UNAUTHORIZED` | Missing, invalid, or expired `Authorization: Bearer <token>` (response includes `WWW-Authenticate: Bearer`) |
| `403` | `FORBIDDEN` | Valid token, wrong role or identity (e.g., Guest calling `/api/me/*`, Agent calling Admin endpoint, Call Token calling `POST /api/calls`) |
| `404` | `NOT_FOUND` | Unknown route or resource not found |
| `409` | `CONFLICT` | Active call already exists for this customer/device, or DB unique constraint conflict |
| `409` | `INVALID_CALL_INPUT` | Invalid call UUID or `context` containing card-like digits (`13–19` digits) / `;` / `=` |
| `409` | `INVALID_CALL_TRANSITION` | Illegal call status transition (e.g., answering a `CANCELLED` call) |
| `409` | `AGENT_NOT_ASSIGNED` | Agent tried to act on a call assigned to another agent |
| `409` | `CALL_NOT_ONGOING` | Action requires `status === "ONGOING"` (e.g., hold, resume, verify, list cards, block card, fraud report) |
| `409` | `CALL_ALREADY_ON_HOLD` | Call is already on hold |
| `409` | `CALL_NOT_ON_HOLD` | Call is not on hold |
| `409` | `CALL_ALREADY_ENDED` | Caller shared a location for a call that is over (`ENDED`, `CANCELLED`, `MISSED`, `FAILED`) |
| `409` | `VERIFICATION_NOT_REQUIRED` | Caller is already `LOGGED_IN` or `VERIFIED`; for the transaction check: `LOGGED_IN`, or the check already passed |
| `409` | `VERIFICATION_LIMIT_REACHED` | Guest already failed 3 times on this call, in any verification step (`verificationStatus === "FAILED"`) |
| `409` | `CALLER_NOT_VERIFIED` | Agent attempted card listing, card block, or fraud report on an `UNVERIFIED` / `FAILED` guest, or a transaction check on an `UNVERIFIED` guest |
| `409` | `TRANSACTION_CHECK_REQUIRED` | Agent attempted card listing, card block, or fraud report for a `VERIFIED` guest who has not passed the transaction check |
| `409` | `TRANSACTIONS_NOT_VIEWED` | Transaction check decision without a transaction list first (also after a "doesn't match") |
| `409` | `INVALID_TICKET_INPUT` | Invalid ticket field or missing phone on callback request |
| `409` | `INVALID_TICKET_TRANSITION` | Illegal ticket status transition |
| `409` | `TICKET_CLOSED` | Attempted to mutate a `COMPLETED` or `CANCELLED` ticket |
| `409` | `TICKET_NOT_WAITING_CUSTOMER` | Customer tried to reply when ticket is not in `WAITING_CUSTOMER` |
| `409` | `INVALID_STAFF_INPUT` | A staff value the account rules reject, e.g. an invalid email |
| `409` | `DUPLICATE_STAFF` | Email or employee code already exists |
| `409` | `INVALID_STAFF_STATE` | Illegal agent availability change (e.g., manual switch while `BUSY` on a call) |
| `409` | `NOT_AN_AGENT` | Non-agent staff targeted for agent-only action |
| `409` | `DUPLICATE_CUSTOMER` | Duplicate CIF or `wondrUserId` |
| `409` | `CUSTOMER_HAS_CALLS` | Tried to delete a customer who has call history |
| `410` | `GONE` | The recording was purged at the end of its retention period (`recording-url`, audio). Metadata, timeline and access log stay readable |
| `413` | `PAYLOAD_TOO_LARGE` | Request body exceeds `100kb` |
| `429` | `TOO_MANY_REQUESTS` | Rate limit exceeded (`POST /api/auth/staff/{login,refresh,logout}`, `POST /api/guest/session`, `POST /api/guest/tickets/lookup`, `POST /api/calls/:uuid/location`, or Socket.IO handshake) |
| `502` | `UPSTREAM_ERROR` | Core Banking call failed or timed out, recording object storage (RustFS/S3) failed or timed out (`S3_TIMEOUT_MS`), or the SFU was unreachable during hold/resume |
| `503` | `SERVICE_UNAVAILABLE` | Oracle DB or SFU temporarily unavailable, or call recording is turned off (`RECORDING_ENABLED=false`) on `recording-url` / audio, and on the SFU webhooks `/internal/sfu/**` (`requireSfu`: recording disabled or no `SFU_WEBHOOK_KEY`) |

---

## 3. Authentication & Token Matrix

All tokens MUST be passed in the HTTP header `Authorization: Bearer <token>` (never in URL query parameters). The one exception is the short-lived **recording playback token**, which rides in `?token=` on `GET /api/recordings/:uuid/audio` because an `<audio>` element cannot send headers (see §4.11).
Responses carrying credentials (`login`, `me`, `guest/session`, `POST /api/calls`, `answer`, `session`, `turn-credentials`) include `Cache-Control: no-store`.

| Token Type | How FE Obtains It | Who Uses It | Allowed Endpoints |
| --- | --- | --- | --- |
| **Wondr Customer JWT** (RS256) | Production: Wondr Auth SSO<br>Local dev: `POST http://localhost:4000/wondr/auth/login` | **wondr Mobile App** (logged-in customer) | `POST /api/calls`, `/api/calls/:uuid/{queue-position,cancel,hang-up,callback,session}`, `/api/turn-credentials`, `/api/me/*` |
| **Guest Session JWT** (HS256) | `POST /api/guest/session` | **wondr Mobile App** (unauthenticated caller) | `POST /api/calls` *(no `context`)*, `/api/calls/:uuid/{queue-position,cancel,hang-up,callback,session}`, `/api/turn-credentials` |
| **Call Token** (`session.callToken`) | Returned in `data.session.callToken` from `POST /api/calls`, `POST /api/calls/:uuid/answer`, or `POST /api/calls/:uuid/session` | **Mobile App (Caller)** & **Web Console (Agent)** | Socket.IO `/ws/signaling` (Call Socket); caller can also use it on `/api/calls/:uuid/*` & `/api/turn-credentials` *(cannot start a new call)* |
| **Staff JWT** (HS256, `15m`) + **Staff Refresh Token** (opaque, `7d`) | `POST /api/auth/staff/login`, rotated via `POST /api/auth/staff/refresh`, revoked via `POST /api/auth/staff/logout` | **Web Console** (`AGENT`, `SUPERVISOR`, `ADMIN`) | Role-gated staff endpoints, SSE `/api/dashboard/stream` (`SUPERVISOR`/`ADMIN`), Socket.IO `/ws/signaling` Agent Socket (`AGENT`) |
| **Recording playback token** (HS256) | `url` in the answer of `GET /api/calls/:uuid/recording-url` (`SUPERVISOR` only) | **Web Console** `<audio src>` | `GET /api/recordings/:uuid/audio?token=…` only, for that one call, `RECORDING_URL_TTL_SEC` (default 300 s) |

### Local Dev Wondr Customer Login (`core-sim`, Port `4000`)
Not part of the production CS backend, but needed during local FE development to mint RS256 Wondr JWTs:

```http
POST http://localhost:4000/wondr/auth/login
Content-Type: application/json

{
  "phone": "081111111111",
  "password": "DevPassword",
  "device_id": "ios-sim-01"
}
```
Response (`200`, unwrapped JSON — note `core-sim` does **not** use the `{ success, data }` envelope):
```json
{
  "access_token": "<RS256 Wondr Customer JWT>",
  "refresh_token": "<opaque refresh token>",
  "token_type": "Bearer",
  "expires_in": 900,
  "customer": {
    "wondr_user_id": "...",
    "cif": "CIF-...",
    "full_name": "...",
    "phone": "..."
  }
}
```
Use `access_token` as `Authorization: Bearer <access_token>` against `http://localhost:3000/api/**`.
Also available on `core-sim`: `POST /wondr/auth/refresh` (`{ refresh_token, device_id }`) and `POST /wondr/auth/logout` (`{ refresh_token }`).

---

## 4. Complete REST Endpoint Reference (58 Endpoints)

### 4.1 Health

| Method | Path | Auth | Status | Summary |
| --- | --- | --- | --- | --- |
| `GET` | `/health` | Public | `200` | Liveness check (`{ status: "ok" }`) |
| `GET` | `/health/db` | Public | `200` / `503` | Oracle DB check (`{ status: "ok", dbTime }`) |

### 4.2 Auth & Sessions

| Method | Path | Auth | Status | Request Body | Response `data` |
| --- | --- | --- | --- | --- | --- |
| `POST` | `/api/auth/staff/login` | Public *(rate-limited)* | `200` | `{ email, password }` | `StaffSession` |
| `POST` | `/api/auth/staff/refresh` | Public *(rate-limited, rotating refresh token)* | `200` | `{ refreshToken }` | `StaffSession` |
| `POST` | `/api/auth/staff/logout` | Public *(rate-limited)* | `200` | `{ refreshToken }` | `{ revoked: true }` |
| `GET` | `/api/auth/staff/me` | Staff (any role) | `200` | — | `Staff` |
| `POST` | `/api/guest/session` | Public *(rate-limited)* | `201` | `{ deviceId, guestName?, guestPhone? }` | `GuestSession` |

### 4.3 Calls — Caller (wondr Mobile App)

| Method | Path | Auth | Status | Request Body | Response `data` |
| --- | --- | --- | --- | --- | --- |
| `POST` | `/api/calls` | Wondr / Guest JWT *(not Call Token)* | `201` | `{ callReason, context? }` | `CallerCall & { session: RealtimeSession }` |
| `GET` | `/api/calls/:uuid/queue-position` | Caller | `200` | — | `{ status, position: number \| null }` |
| `POST` | `/api/calls/:uuid/cancel` | Caller | `200` | — | `CallerCall` |
| `POST` | `/api/calls/:uuid/hang-up` | Caller | `200` | — | `CallerCall` |
| `POST` | `/api/calls/:uuid/callback` | Caller *(call must be `MISSED`/`FAILED`)* | `201` | `{ phone? }` | `CustomerTicketDetail` |
| `POST` | `/api/calls/:uuid/location` | Caller *(rate-limited)* | `200` | `{ latitude, longitude, accuracy?, capturedAt }` | `{ sharedAt }` |

**Caller location (`POST /api/calls/:uuid/location`)**

- Optional. Works while the call is `QUEUED`, `RINGING` or `ONGOING`; each request is one position and replaces the previous one. A refused permission, a GPS failure or a failed request must never block or delay the call.
- `latitude` -90..90, `longitude` -180..180, `accuracy` in metres (0..9999999, omit or `null` when the phone reports none), `capturedAt` ISO-8601 with `Z` or an offset. A `capturedAt` in the future is stored as the server's time.
- Limit: 30 requests per call and device per 15 minutes, then `429` with `Retry-After`.
- Errors: `400 VALIDATION_ERROR`, `404 NOT_FOUND` (unknown call or someone else's), `409 CALL_ALREADY_ENDED`, `429 TOO_MANY_REQUESTS`.
- The coordinates are never returned by any REST endpoint. The last position stays on the call (`CALL_SESSION`) after it ends. `CALL_EVENT` records `LOCATION_SHARED` once, without coordinates.

### 4.4 Realtime Session & TURN Credentials

| Method | Path | Auth | Status | Request Body | Response `data` |
| --- | --- | --- | --- | --- | --- |
| `POST` | `/api/calls/:uuid/session` | Caller or assigned `AGENT` | `200` | — | `{ call: CallerCall \| StaffCall, session: RealtimeSession }` |
| `GET` | `/api/turn-credentials` | Caller or `AGENT` | `200` | — | `{ iceServers, iceExpiresAt }` |

### 4.5 Calls — Agent, Supervisor & Staff

| Method | Path | Auth | Status | Query / Body | Response `data` |
| --- | --- | --- | --- | --- | --- |
| `GET` | `/api/calls` | `AGENT`, `SUPERVISOR`, `ADMIN` | `200` | `?q=&status=&page=1&pageSize=20` | `Page<StaffCall>` |
| `GET` | `/api/calls/:uuid` | `AGENT`, `SUPERVISOR`, `ADMIN` | `200` | — | `StaffCall` |
| `GET` | `/api/calls/:uuid/events` | `AGENT`, `SUPERVISOR`, `ADMIN` | `200` | — | `CallEvent[]` |
| `POST` | `/api/calls/:uuid/answer` | `AGENT` | `200` | — | `StaffCall & { session: RealtimeSession }` |
| `POST` | `/api/calls/:uuid/reject` | `AGENT` | `200` | — | `StaffCall` |
| `POST` | `/api/calls/:uuid/end` | `AGENT` | `200` | `{ notes? }` | `StaffCall` |
| `POST` | `/api/calls/:uuid/hold` | `AGENT` | `200` | — | `StaffCall` *(pauses SFU consumers first, then sets `onHoldSince` and logs `HOLD_STARTED`; `502` if SFU unreachable without committing)* |
| `POST` | `/api/calls/:uuid/resume` | `AGENT` | `200` | — | `StaffCall` *(commits `HOLD_ENDED` first, then resumes SFU consumers; idempotent retry safe after `502`)* |
| `PUT` | `/api/calls/:uuid/notes` | `AGENT` | `200` | `{ notes }` | `StaffCall` |
| `POST` | `/api/calls/:uuid/verify` | `AGENT` | `200` | `{ phone, birthDate, motherMaidenName }` | `VerificationResponse` |
| `POST` | `/api/calls/:uuid/transaction-check` | `AGENT` *(guest must be `VERIFIED`)* | `200` | `{ accountNumber }` or `{ cardLast4 }` | `TransactionCheckResponse` *(`no-store`)* |
| `POST` | `/api/calls/:uuid/transaction-check/decision` | `AGENT` | `200` | `{ confirmed }` | `TransactionDecisionResponse` *(`no-store`)* |
| `GET` | `/api/calls/:uuid/cards` | `AGENT` *(caller must be `LOGGED_IN`, or a `VERIFIED` guest who passed the transaction check)* | `200` | — | `Card[]` |
| `POST` | `/api/calls/:uuid/cards/:cardId/block` | `AGENT` *(caller must be `LOGGED_IN`, or a `VERIFIED` guest who passed the transaction check)* | `200` | `{ reason }` | `CardBlockedResponse` |
| `POST` | `/api/calls/:uuid/fraud-report` | `AGENT` *(caller must be `LOGGED_IN`, or a `VERIFIED` guest who passed the transaction check)* | `200` | `{ summary }` | `StaffCall` |
| `POST` | `/api/calls/:uuid/cancel-queued` | `SUPERVISOR` | `200` | — | `StaffCall` |

### 4.6 Customer Self-Service (`/api/me`) — Logged-In wondr Customer Only

| Method | Path | Auth | Status | Query / Body | Response `data` |
| --- | --- | --- | --- | --- | --- |
| `GET` | `/api/me/calls` | Wondr Customer JWT | `200` | `?from=&to=&page=1&pageSize=20` | `Page<CallerCall>` |
| `GET` | `/api/me/tickets` | Wondr Customer JWT | `200` | `?page=1&pageSize=20` | `Page<CustomerTicket>` |
| `GET` | `/api/me/tickets/:ticketNo` | Wondr Customer JWT | `200` | — | `CustomerTicketDetail` |
| `POST` | `/api/me/tickets/:ticketNo/reply` | Wondr Customer JWT | `200` | `{ message }` | `CustomerTicketDetail` |

### 4.7 Mini-Tickets (Staff & Public Guest Lookup)

| Method | Path | Auth | Status | Query / Body | Response `data` |
| --- | --- | --- | --- | --- | --- |
| `POST` | `/api/tickets` | `AGENT`, `SUPERVISOR` | `201` | `{ callUuid, category?, priority?, subject, description, contactPhone? }` | `StaffTicketDetail` |
| `GET` | `/api/tickets` | `AGENT`, `SUPERVISOR`, `ADMIN` | `200` | `?status=&category=&priority=&assignedTo=&unassigned=&overdue=&dueWithinHours=&cif=&callUuid=&q=&page=1&pageSize=20` | `Page<StaffTicket>` |
| `GET` | `/api/tickets/:ticketNo` | `AGENT`, `SUPERVISOR`, `ADMIN` | `200` | — | `StaffTicketDetail` |
| `PATCH` | `/api/tickets/:ticketNo` | `AGENT`, `SUPERVISOR` | `200` | `{ status?, assignedTo?, priority?, message?, resolutionNotes? }` | `StaffTicketDetail` |
| `POST` | `/api/tickets/:ticketNo/notes` | `AGENT`, `SUPERVISOR` | `200` | `{ message, isPublic }` | `StaffTicketDetail` |
| `POST` | `/api/guest/tickets/lookup` | Public *(rate-limited)* | `200` | `{ ticketNumber, phone }` | `CustomerTicketDetail` |

### 4.8 Supervisor Dashboard

| Method | Path | Auth | Status | Query / Content-Type | Response |
| --- | --- | --- | --- | --- | --- |
| `GET` | `/api/dashboard/snapshot` | `SUPERVISOR`, `ADMIN` | `200` | `application/json` | `DashboardSnapshot` |
| `GET` | `/api/dashboard/stream` | `SUPERVISOR`, `ADMIN` | `200` | `text/event-stream` | SSE stream (`snapshot`, `alert`, `: heartbeat`) |
| `GET` | `/api/dashboard/callbacks` | `SUPERVISOR`, `ADMIN` | `200` | `?date=YYYY-MM-DD&handled=true\|false&page=1&pageSize=20` | `Page<CallbackItem>` |
| `GET` | `/api/dashboard/performance` | `SUPERVISOR`, `ADMIN` | `200` | `?period=today\|week\|month` (default `week`) | `TeamPerformanceReport` |

### 4.9 Staff Management

| Method | Path | Auth | Status | Query / Body | Response `data` |
| --- | --- | --- | --- | --- | --- |
| `PUT` | `/api/staff/me/availability` | `AGENT` | `200` | `{ availability: "OFFLINE" \| "AVAILABLE" \| "AWAY" }` | `Staff` |
| `GET` | `/api/staff/me/performance` | `AGENT` | `200` | `?period=today\|week\|month` (default `week`) | `PerformanceReport` *(own calls only)* |
| `POST` | `/api/staff/:id/force-offline` | `SUPERVISOR`, `ADMIN` | `200` | `{ endActiveCall?: boolean }` | `Staff` |
| `GET` | `/api/staff` | `SUPERVISOR`, `ADMIN` | `200` | `?q=&role=&page=1&pageSize=20` | `Page<Staff>` |
| `GET` | `/api/staff/:id` | `SUPERVISOR`, `ADMIN` | `200` | — | `Staff` |
| `POST` | `/api/staff` | `ADMIN` | `201` | `{ fullName, email, password, role }` (an `AGENT` gets a generated `agent.employeeCode`, e.g. `AGT-000001`) | `Staff` |
| `PATCH` | `/api/staff/:id` | `ADMIN` | `200` | `{ fullName?, email?, password?, isActive? }` | `Staff` |
| `DELETE` | `/api/staff/:id` | `ADMIN` | `200` | — *(soft-deactivates staff)* | `Staff` |

### 4.10 Customers (Staff)

| Method | Path | Auth | Status | Query / Body | Response `data` |
| --- | --- | --- | --- | --- | --- |
| `POST` | `/api/customers` | `ADMIN` | `201` | `{ cif, fullName, phone?, wondrUserId? }` | `Customer` |
| `GET` | `/api/customers` | `AGENT`, `SUPERVISOR`, `ADMIN` | `200` | `?q=&page=1&pageSize=20` | `Page<Customer>` |
| `GET` | `/api/customers/:cif` | `AGENT`, `SUPERVISOR`, `ADMIN` | `200` | — | `Customer` |
| `GET` | `/api/customers/:cif/calls` | `AGENT`, `SUPERVISOR`, `ADMIN` | `200` | `?from=&to=&page=1&pageSize=20` | `Page<StaffCall>` |
| `PATCH` | `/api/customers/:cif` | `ADMIN` | `200` | `{ fullName?, phone?, wondrUserId? }` | `Customer` |
| `DELETE` | `/api/customers/:cif` | `ADMIN` | `200` | — | `{ cif: string, deleted: true }` |

### 4.11 Call Recordings (QA)

Consent-gated recordings (Button 1 `GIVEN`, see [`realtime-api.md`](./realtime-api.md) §7). The backend stores them encrypted in object storage ([`rustfs-setup.md`](./rustfs-setup.md)); they are only ever played back through the backend, decrypted on the fly. Every playback link (`ISSUED`) and every first stream of a link (`STREAMED`) is written to `RECORDING_ACCESS`.

| Method | Path | Auth | Status | Query | Response `data` |
| --- | --- | --- | --- | --- | --- |
| `GET` | `/api/recordings` | `SUPERVISOR`, `ADMIN` | `200` | `?from=&to=&agentId=&includePurged=false&page=1&pageSize=20` (`from`/`to` are instants on the recording start; purged ones hidden unless `includePurged=true`) | `Page<Recording>` |
| `GET` | `/api/calls/:uuid/recording` | `SUPERVISOR`, `ADMIN` | `200` / `404` | — | `RecordingDetail` (metadata, consent proof, call timeline with `offsetSec`) |
| `GET` | `/api/calls/:uuid/recording/access` | `SUPERVISOR`, `ADMIN` | `200` | `?page=1&pageSize=20` | `Page<RecordingAccess>` (newest first) |
| `GET` | `/api/calls/:uuid/recording-url` | **`SUPERVISOR` only** | `200` / `403` (ADMIN) / `404` / `410` / `503` | — | `{ url, expiresAt }` (`Cache-Control: no-store`) |
| `GET` | `/api/recordings/:uuid/audio?token=` | Recording playback token | `200` / `206` (Range) / `401` / `404` (no recording for the call) / `410` / `416` / `502` / `503` | `Range: bytes=…` header | `audio/ogg;codecs=opus` bytes (`Accept-Ranges: bytes`, `Cache-Control: no-store`) |

- `url` is **relative** (`/api/recordings/<uuid>/audio?token=…`): prefix it with the API base and set it as `<audio src>`. The token works for that call only, for `RECORDING_URL_TTL_SEC` (default 5 minutes); after that the audio answers `401`, so ask for a new link. A player's many `Range` requests on one link log a single `STREAMED` row.
- `AGENT` gets `403` on the four staff routes; requests without a valid Bearer token get `401` (the audio route answers `401` to a missing, expired or other-call token). `ADMIN` can list, read metadata and the access log (compliance) but **cannot** get a playback link (`403`), so hide the player for `ADMIN`.
- Retention: each recording gets `retainUntil = stoppedAt + RECORDING_RETENTION_DAYS` (default 365) when it is stored. After that a backend sweep deletes the audio object and sets `purgedAt`; `recording-url` and the audio then answer `410 GONE`, while metadata, timeline and access log stay.
- `/internal/sfu/recordings/**` (the SFU's upload webhooks) is **not** a frontend API and must not be reachable through the public reverse proxy.

---

## 5. Realtime Contracts

### 5.1 Supervisor Wallboard SSE (`GET /api/dashboard/stream`)

Browser `EventSource` cannot send `Authorization` headers, so FE **must** consume the stream via `fetch()` + `ReadableStream` (or `@microsoft/fetch-event-source`):

```ts
const controller = new AbortController();
const res = await fetch(`${API_BASE}/api/dashboard/stream`, {
  headers: { Authorization: `Bearer ${staffToken}`, Accept: "text/event-stream" },
  signal: controller.signal,
});
// Parse frames split by "\n\n":
// - `id: <number>`
// - `event: snapshot` -> JSON.parse(data) as DashboardSnapshot
// - `event: alert`    -> JSON.parse(data) as DashboardAlert
// - `: heartbeat`     -> keep-alive comment (ignore)
```

- **Initial push:** Immediate `snapshot` frame on connect.
- **Updates:** Pushed after relevant changes (throttled to max 1/sec) and every 5 seconds while calls are waiting.
- **Alerts:** `VERIFICATION_FAILED` (3 failed attempts on a guest call) and `FRAUD_REPORTED`.
- **Stream close:** Server ends the stream automatically when the Staff JWT expires or account access is revoked. Reconnect after refreshing login.

### 5.2 Socket.IO Signaling & WebRTC (`/ws/signaling`)

Connect using `socket.io-client` with `transports: ["websocket"]` and `path: "/ws/signaling"`:

```ts
import { io } from "socket.io-client";

// A. Agent Presence Socket (Web Console — keep open while agent is logged in)
const agentSocket = io(API_BASE, {
  path: "/ws/signaling",
  transports: ["websocket"],
  auth: { token: staffJwt },
});

// B. Call Socket (Caller or Agent — open per active call)
const callSocket = io(API_BASE, {
  path: "/ws/signaling",
  transports: ["websocket"],
  auth: { token: session.callToken },
});
```
*(Handshake also accepts `Authorization: Bearer <token>` header for non-browser clients like Postman. Query-string `?token=` is always rejected.)*

#### Agent Socket — Server → Client Events

| Event | Payload | Purpose |
| --- | --- | --- |
| `agent_state` | `{ availability, statusChangedAt }` | Live agent availability sync (`OFFLINE`, `AVAILABLE`, `BUSY`, `WRAP_UP`, `AWAY`) |
| `incoming_call` | `{ call: StaffCall, context: CallContext, priority: boolean, customer: { cif, fullName, phone } \| null, ringExpiresAt: string }` | Screen-pop when a call is dispatched (`RINGING`) — render ring countdown until `ringExpiresAt` |
| `call_state` | Same as Call Socket `call_state` | Ring cancelled/timed out or call status change |
| `server_shutdown` | `{ reason: string }` | Graceful backend restart notice |

#### Call Socket — Client → Server Events (with Ack `{ ok: true, data }` or `{ ok: false, error }`)

| Event | Request Payload | Ack `data` |
| --- | --- | --- |
| `get_rtp_capabilities` | `{}` | `{ rtpCapabilities }` (load into `mediasoup-client` `Device`) |
| `create_transport` | `{ direction: "send" \| "recv" }` | `{ id, iceParameters, iceCandidates, dtlsParameters }` |
| `connect_transport` | `{ transportId, dtlsParameters }` | `{}` |
| `produce` | `{ transportId, rtpParameters }` | `{ producerId }` |
| `consume` | `{ transportId, rtpCapabilities }` | `{ consumer: { id, producerId, kind: "audio", rtpParameters } \| null }` |
| `resume_consumer` | `{ consumerId }` | `{}` |
| `restart_ice` | `{ transportId }` | `{ iceParameters }` |
| `media_connected` | `{ candidateType: "DIRECT" \| "RELAY" }` | `{}` |
| `media_disconnected` | `{}` | `{}` |
| `consent` | `{ callUuid, decision: "GIVEN" \| "DECLINED", textVersion, nonce, deviceInfo? }` *(Caller only, from `consent_prompt`)* | `{ decision }` |

#### Call Socket — Server → Client Events

| Event | Audience | Payload |
| --- | --- | --- |
| `call_state` | Caller & Agent | `{ uuid, status, verificationStatus, queuedAt, answeredAt, endedAt, onHoldSince, endedBy? }` |
| `queue_position` | Caller only | `{ uuid, position: number }` |
| `hold_state` | Caller & Agent | `{ onHold: true, since }` \| `{ onHold: false }`: **drives caller hold music + mic pause and agent hold timer**. Sent on `HOLD_STARTED` / `HOLD_ENDED` and on (re)join while `ONGOING` |
| `hold_reminder` | Agent socket | `{ callUuid, heldSec }`: sent to `agent:<staffId>` every `CALL_HOLD_REMIND_SEC` (default 60 s) while a call remains on hold |
| `consent_prompt` | Caller only | `{ textVersion, textBody, textHash, nonce }` *(Recording consent prompt — "Tombol 1")* |
| `consent_recorded` | Caller & Agent | `{ decision: "GIVEN" \| "DECLINED" }` *(consent stored; not yet a recording)* |
| `recording_state` | Caller & Agent | `{ active: true, startedAt }` \| `{ active: false }`: **drives the REC indicator**. Sent after `RECORDING_STARTED` / `RECORDING_STOPPED` and on (re)join while `ONGOING` |
| `producer_ready` | Other peer | `{ producerId }` *(Trigger `consume` + `resume_consumer`)* |
| `peer_connection` | Caller & Agent | `{ side: "CALLER" \| "AGENT", state: "CONNECTED" \| "RECONNECTING" \| "DISCONNECTED" }` |
| `card_blocked` | Caller & Agent | `{ uuid, cardId, blockRef, blockedAt }` |
| `ticket_created` | Caller & Agent | `{ uuid, ticketNumber, category, priority, subject }` |
| `server_shutdown` | All sockets | `{ reason }` |

> For full `mediasoup-client` WebRTC code, ICE restart handling, and reconnect grace rules (45s), see [`docs/realtime-api.md`](./realtime-api.md).

---

## 6. Key State Machines & Business Rules for FE

### 6.1 Call Lifecycle
- **Priority Queue:** `BLOCK_CARD`, `FRAUD_REPORT` and `FAILED_TRANSACTION` jump ahead of `GENERAL` and `LOGIN_ISSUE` (`priority: "EMERGENCY"` vs `"STANDARD"`).
- **Statuses:**
  - `QUEUED` → `RINGING` → `ONGOING` → `ENDED`
  - Terminal non-completed states: `CANCELLED` (caller or supervisor cancelled before answer), `MISSED` (queue timeout: 180s emergency / 300s standard), `FAILED` (media/signaling failed past 45s reconnect grace or agent forced offline with `endActiveCall: true`).
- **One Active Call Rule:** A customer or guest device can have at most 1 active (`QUEUED`/`RINGING`/`ONGOING`) call.
- **Guest Verification:** Guests start `UNVERIFIED` (logged-in customers start `LOGGED_IN`). Agents can call `POST /api/calls/:uuid/verify` up to **3 attempts**; after 3 failures `verificationStatus` becomes `FAILED`. Protective actions (`GET .../cards`, `POST .../block`, `POST .../fraud-report`) require `LOGGED_IN`, or `VERIFIED` plus the transaction check. Tickets need only `VERIFIED`.
- **Transaction Check (guests only):** before card and fraud actions, whatever the `callReason`, the agent sends the account number or a card's last 4 digits to `POST .../transaction-check`, asks the caller about the returned transactions, and sends `{ confirmed }` to `POST .../transaction-check/decision`. Failures share the 3 attempts above. `transactionCheckPassed` on `StaffCall` says whether it passed. The list is never stored, so after a page reload the agent looks it up again. Audit events: `TRANSACTIONS_VIEWED` (`via=CARD;count=3`), `TRANSACTIONS_CONFIRMED`; `VERIFICATION_FAILED` ends with `step=IDENTITY`, `LOOKUP` or `TRANSACTIONS`.

### 6.2 Agent Availability
- **Manual transitions** (`PUT /api/staff/me/availability`): `OFFLINE`, `AVAILABLE`, `AWAY`.
- **System-managed transitions:** `BUSY` (during `RINGING` / `ONGOING`), `WRAP_UP` (auto-entered for 30s after call ends, then auto-returns to `AVAILABLE` unless changed).
- **Ring Timeout:** If an agent ignores a `RINGING` call for 30s, the call re-queues and the agent is moved to `AWAY`.
- **Presence Grace:** If the agent's Socket.IO connection drops for > 15s, the agent is marked `OFFLINE`.

### 6.3 Mini-Ticket Lifecycle & Customer Stepper
- **Valid Transitions:**
  - `CREATED` → `IN_PROGRESS` | `CANCELLED`
  - `IN_PROGRESS` → `WAITING_CUSTOMER` | `COMPLETED`
  - `WAITING_CUSTOMER` → `IN_PROGRESS` *(via customer reply or staff update)* | `CANCELLED` *(or auto-cancelled after 7 days without customer reply)*
- **SLA Clock:** `URGENT` = 4h, `HIGH` = 24h, `MEDIUM` = 72h, `LOW` = 120h. SLA pauses while `WAITING_CUSTOMER` (never counted as `overdue`).
- **Customer 3-Stage Stepper (`stage` / `stageLabel` / `needsAction`):**
  - `CREATED` → Stage `1` (`"Dibuat"`, `needsAction: false`)
  - `IN_PROGRESS` → Stage `2` (`"Diproses"`, `needsAction: false`)
  - `WAITING_CUSTOMER` → Stage `2` (`"Diproses"`, `needsAction: true` → render reply box)
  - `COMPLETED` → Stage `3` (`"Selesai"`, `needsAction: false`)
  - `CANCELLED` → Stage `3` (`"Dibatalkan"`, `needsAction: false`)

---

## 7. Ready-to-Use TypeScript Types (`types/api.ts`)

FE can either generate types directly from `docs/openapi.yaml`:
```bash
npx openapi-typescript docs/openapi.yaml -o src/types/openapi.d.ts
```
or copy these exact interfaces matching the backend DTOs:

```ts
export interface ApiSuccess<T> {
  success: true;
  data: T;
  server_time: string;
}

export interface ApiErrorBody {
  success: false;
  error: {
    code: string;
    message: string;
    details?: Array<{ in: "params" | "query" | "body"; path: string; message: string }> | unknown;
  };
  server_time: string;
  server_message?: string;
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

export type StaffRole = "AGENT" | "SUPERVISOR" | "ADMIN";
export type AgentAvailability = "OFFLINE" | "AVAILABLE" | "BUSY" | "WRAP_UP" | "AWAY";
export type ManualAgentAvailability = "OFFLINE" | "AVAILABLE" | "AWAY";
export type CallerType = "AUTHENTICATED" | "GUEST";
export type CallReason = "GENERAL" | "LOGIN_ISSUE" | "BLOCK_CARD" | "FRAUD_REPORT" | "FAILED_TRANSACTION";
export type CallStatus = "QUEUED" | "RINGING" | "ONGOING" | "ENDED" | "MISSED" | "CANCELLED" | "FAILED";
export type VerificationStatus = "LOGGED_IN" | "UNVERIFIED" | "VERIFIED" | "FAILED";
export type EndedBy = "CALLER" | "AGENT" | "SYSTEM";
export type CandidateType = "DIRECT" | "RELAY";
export type CardBlockReason = "LOST" | "STOLEN" | "FRAUD" | "OTHER";
export type TicketStatus = "CREATED" | "IN_PROGRESS" | "WAITING_CUSTOMER" | "COMPLETED" | "CANCELLED";
export type TicketCategory =
  | "LOGIN_ISSUE"
  | "CARD_REPLACEMENT"
  | "FRAUD_INVESTIGATION"
  | "TRANSACTION_DISPUTE"
  | "GENERAL";
export type TicketPriority = "LOW" | "MEDIUM" | "HIGH" | "URGENT";
export type TicketEventType =
  | "CREATED"
  | "ASSIGNED"
  | "STATUS_CHANGED"
  | "PUBLIC_UPDATE"
  | "INTERNAL_NOTE"
  | "CUSTOMER_REPLY";
export type QueuePriority = "EMERGENCY" | "STANDARD";

export interface Staff {
  id: number;
  fullName: string;
  email: string;
  role: StaffRole;
  isActive: boolean;
  lastLoginAt: string | null;
  agent: {
    employeeCode: string;
    availability: AgentAvailability;
    statusChangedAt: string;
  } | null;
}

export interface StaffSession {
  token: string;
  tokenType: "Bearer";
  expiresAt: string;
  refreshToken: string;
  refreshExpiresAt: string;
  staff: Staff;
}

export interface StaffLogout {
  revoked: true;
}

export interface GuestSession {
  token: string;
  tokenType: "Bearer";
  expiresAt: string;
  callUuid: string;
}

export interface IceServer {
  urls: string[];
  username: string;
  credential: string;
}

export interface RealtimeSession {
  callToken: string;
  expiresAt: string;
  signalingPath: string;
  iceServers: IceServer[];
  iceExpiresAt: string;
  reconnect: { graceSec: number; retryDelaysMs: number[] };
}

export interface CallerCall {
  uuid: string;
  status: CallStatus;
  callReason: CallReason;
  verificationStatus: VerificationStatus;
  queuedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  onHoldSince: string | null;
}

export interface StaffCall {
  uuid: string;
  callerType: CallerType;
  customerId: number | null;
  customer: Customer | null;
  deviceId: string;
  guestName: string | null;
  guestPhone: string | null;
  callReason: CallReason;
  verificationStatus: VerificationStatus;
  failedVerifications: number;
  transactionCheckPassed: boolean;
  verifiedBy: number | null;
  verifiedAt: string | null;
  agentId: number | null;
  status: CallStatus;
  queuedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationSec: number | null;
  endedBy: EndedBy | null;
  agentNotes: string | null;
  candidateType: CandidateType | null;
  onHoldSince: string | null;
}

export interface Customer {
  id: number;
  cif: string;
  fullName: string;
  phone: string | null;
  hasWondrAccount: boolean;
}

export interface VerificationResponse {
  match: boolean;
  verificationStatus: VerificationStatus;
  attemptsLeft: number;
  customer: Customer | null;
}

export interface Transaction {
  occurredAt: string;
  amount: number;
  direction: "DEBIT" | "CREDIT";
  type: string;
  counterparty: string | null;
}

export interface TransactionCheckResponse {
  match: boolean;
  verificationStatus: VerificationStatus;
  attemptsLeft: number;
  transactions: Transaction[] | null;
}

export interface TransactionDecisionResponse {
  transactionCheckPassed: boolean;
  verificationStatus: VerificationStatus;
  attemptsLeft: number;
}

export interface Card {
  id: number;
  cardType: string;
  maskedNumber: string;
  status: string;
  maskedAccountNumber: string;
}

export interface StaffTicket {
  ticketNumber: string;
  subject: string;
  category: TicketCategory;
  priority: TicketPriority;
  status: TicketStatus;
  callUuid: string | null;
  customer: { cif: string; fullName: string } | null;
  contactPhone: string | null;
  createdBy: number | null;
  assignedTo: { id: number; fullName: string } | null;
  resolutionNotes: string | null;
  slaDueAt: string;
  overdue: boolean;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StaffTicketEvent {
  type: TicketEventType;
  fromStatus: TicketStatus | null;
  toStatus: TicketStatus | null;
  actorType: "SYSTEM" | "CALLER" | "AGENT" | "SUPERVISOR" | "ADMIN";
  actorId: number | null;
  actorName: string | null;
  isPublic: boolean;
  message: string | null;
  occurredAt: string;
}

export interface StaffTicketDetail extends StaffTicket {
  description: string;
  events: StaffTicketEvent[];
}

export interface CustomerTicket {
  ticketNumber: string;
  subject: string;
  category: TicketCategory;
  status: TicketStatus;
  stage: 1 | 2 | 3;
  stageLabel: "Dibuat" | "Diproses" | "Selesai" | "Dibatalkan";
  needsAction: boolean;
  slaDueAt: string | null;
  resolutionNotes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerTicketEvent {
  type: "CREATED" | "STATUS_CHANGED" | "PUBLIC_UPDATE" | "CUSTOMER_REPLY";
  status: TicketStatus | null;
  message: string | null;
  time: string;
  fromBank: boolean;
}

export interface CustomerTicketDetail extends CustomerTicket {
  events: CustomerTicketEvent[];
}

export interface DashboardSnapshot {
  queue: {
    emergency: number;
    standard: number;
    averageWaitSec: number;
    longestWaitSec: number;
    emergencySlaBreached: boolean;
    calls: Array<{
      uuid: string;
      position: number;
      callReason: CallReason;
      priority: QueuePriority;
      callerType: CallerType;
      waitSec: number;
      status: "QUEUED";
    }>;
  };
  activeCalls: number;
  onHold: number;
  today: {
    total: number;
    ended: number;
    missed: number;
    cancelled: number;
    failed: number;
    abandonedRatePct: number;
    averageHandleSec: number | null;
    averageAnswerSec: { emergency: number | null; standard: number | null };
  };
  agents: {
    counts: Record<AgentAvailability, number>;
    roster: Array<{
      id: number;
      fullName: string;
      employeeCode: string;
      availability: AgentAvailability;
      statusChangedAt: string;
      currentCallUuid: string | null;
      onHoldSince: string | null;
    }>;

  };
  tickets: { open: number; overdue: number; unassigned: number };
  generatedAt: string;
}

export interface DashboardAlert {
  kind: "VERIFICATION_FAILED" | "FRAUD_REPORTED";
  callUuid: string;
  agentId: number | null;
  at: string;
}

export interface CallbackItem {
  uuid: string;
  status: "MISSED" | "FAILED";
  callReason: CallReason;
  callerName: string | null;
  callbackPhone: string | null;
  cif: string | null;
  endedAt: string;
  ticketNumber: string | null;
}

// ---- Performance reports. Only ENDED calls, dated by answeredAt; periods are Asia/Jakarta (weeks start on Monday).
/** resolved = no ticket. A cancelled ticket does not count as a ticket. resolved + withTicket = calls. */
export interface CallCounts {
  calls: number;
  resolved: number;
  withTicket: number;
}
export type CallTotals = CallCounts & { averageHandleSec: number | null }; // null without calls

export interface PerformanceReport {
  period: "today" | "week" | "month";
  from: string;
  to: string; // when the report was made
  totals: CallTotals;
  previous: CallTotals & { from: string; to: string }; // same elapsed span of the period before
  volume: (CallCounts & { from: string })[]; // per hour (today), day (week) or 7 days from the 1st (month), up to now, empty ones included
  trend: (CallCounts & { from: string })[]; // last 4 periods, oldest first, this one last
  categories: (CallCounts & { callReason: CallReason })[]; // highest ticket share first
}

export type TeamPerformanceReport = PerformanceReport & {
  agents: (CallTotals & { id: number; fullName: string; employeeCode: string; trend: (CallCounts & { from: string })[] })[];
};

// ---- Call recordings (§4.11) and the REC indicator (§5.2)
export type RecordingState = { active: true; startedAt: string } | { active: false };

export interface Recording {
  callUuid: string;
  agentId: number | null;
  agentName: string | null;
  callReason: CallReason;
  verificationStatus: VerificationStatus;
  consentTextVersion: string;
  mimeType: "audio/ogg;codecs=opus";
  sizeBytes: number;
  durationSec: number;
  startedAt: string;
  stoppedAt: string;
  retainUntil: string;
  purgedAt: string | null;
}

export interface RecordingDetail {
  recording: Recording;
  consent: { textVersion: string; textHash: string; decidedAt: string };
  /** The call's events; offsetSec from recording.startedAt (negative = before the recording started). */
  timeline: Array<{ type: string; actorType: string; offsetSec: number; detail: string | null }>;
}

export interface RecordingAccess {
  action: "ISSUED" | "STREAMED";
  staffId: number;
  staffName: string;
  clientIp: string | null;
  userAgent: string | null;
  createdAt: string;
}

export interface PlaybackUrl {
  /** Relative: prefix with the API base, use as <audio src>. */
  url: string;
  expiresAt: string;
}
```
