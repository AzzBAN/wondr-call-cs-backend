# Plan: PRD Phase 1 + Phase 1.5 backend

**Status:** ✅ **Completed & Verified** (2026-12-07) — `tsc --noEmit` clean, `bun test` 1,250/1,250 passing, Oracle SQL + `EXPLAIN PLAN` (`IX_CALL_STATUS` on 55k rows) verified, full-stack E2E + Chromium DIRECT & `coturn` RELAY-only WebRTC audio verified, and Postman CLI E2E Runner passing (2 iterations, 140 requests, 374 assertions, 0 failures).

| Wave | Task | Status |
| --- | --- | --- |
| Wave 1 | Task 1: Database migrations (`V1`–`V4`), scripts, local `coturn` | ✅ Done |
| Wave 1 | Task 2: Dedicated `mediasoup` SFU + `HttpMediaServerClient` | ✅ Done |
| Wave 1 | Task 3: Call, Staff (`SUPERVISOR`, `WRAP_UP`), and Consent domain | ✅ Done |
| Wave 1 | Task 4: JWT Auth, Wondr JWKS, Policies, Rate Limiting & RBAC | ✅ Done |
| Wave 2 | Task 5: Realtime Socket.IO Signaling + 4-case reconnect + `docs/realtime-api.md` | ✅ Done |
| Wave 2 | Task 6: Mini-Tickets (5-phase SLA, Staff/Customer/Guest, Callback) | ✅ Done |
| Wave 2 | Task 7: Supervisor Dashboard (SSE Stream, Snapshot, Callbacks) | ✅ Done |
| Wave 3 | Task 8: Full-Stack E2E + Chromium Direct/Relay Proof, Docs, Postman Suite | ✅ Done |

**Goal:** everything the backend owns in [PRD](../PRD.md) §11 Phase 1 and Phase 1.5, running locally end to end.
**Spec:** `docs/PRD.md` (wins over `db/docs/db-spec.md` where they differ, see PRD §2.2). **Architecture rules:** `CLAUDE.md`.
**Out of scope (Phase 2+):** recording itself, `CALL_FEEDBACK`/`CALL_QUALITY`/`CALL_RECORDING` endpoints, reports, Redis, Kafka, push notifications. Their tables are created by the migration, nothing else.

## Global constraints

- Bun only (`bun`, `bun test`, `bunx`). Run commands from the repo root. TypeScript strict; no `any`, no `@ts-ignore`.
- Follow `CLAUDE.md`: layers, dependency rule, `make…(deps)` factories + wiring only in `index.ts`, naming, DTOs, errors, two-layer validation, transactions (core banking and SFU calls never inside a DB transaction), comment style (short, says *why*, English).
- **Do not commit, stash, switch branches, or touch `.env`.** The controller handles git and env.
- **Never write to the developer's database** (`localhost:1521`). SQL is verified against the throwaway container: `DB_USER=CS_APP DB_PASSWORD=CsE2e12345 DB_CONNECT_STRING=localhost:1522/FREEPDB1` (schema created by Task 1).
- Do not edit `package.json`, `src/config.ts`, `.env.example`, `docs/PRD.md`, `CLAUDE.md` (done centrally). If you need a change there, say so in your report.
- Do not dispatch subagents. Other agents edit other files in the same tree at the same time: touch only the files your task owns; for shared wiring files (`*/index.ts`) re-read right before a minimal edit. Type errors or failing tests in files you do not own may be another agent's work in progress: ignore them, but your own files must be clean.
- No secrets, tokens, verification answers, birth dates, card numbers in logs, events or error messages.
- Tests: `bun:test`, mirror `src/`, no DB, no `.env`, no real timers longer than ~100 ms. Test behaviour (rules, authorization, races), not mocks.

## Decisions (rulings made while planning)

1. Guest token is single-call by construction: it carries a pre-generated `callUuid`; the call is created with that uuid (`uq_call_session_call_uuid` blocks a second one) and guest ownership = `uuid === token.callUuid`.
2. A call token (`callToken`) also authorises the caller's REST routes of that one call, because calls outlive the 15-minute guest token.
3. Staff JWT holds only the staff id. Role and `is_active` are read from the DB per request, so deactivation takes effect at once.
4. Consent nonce is stateless: random + HMAC over `(callUuid, textVersion)`; single use comes from `uq_rconsent_call`/`uq_rconsent_nonce`.
5. `TICKET.created_by` is nullable (PRD §6.3 says NOT NULL): a caller's "Minta Dihubungi Kembali" (PRD §4.3) has no staff creator.
6. Reconnect enforcement applies only to participants that connected a socket at least once, so REST-only use (Postman) still works.
7. mediasoup has no SDP: clients use `mediasoup-client`; signaling carries transport/producer/consumer parameters.
8. "Today" on the dashboard is the Asia/Jakarta calendar day (UTC+7, no DST).

## Contracts shared between tasks

`src/use-cases/app-events.ts` (`AppEvent`, `AppEventBus`), `src/shared/event-bus.ts`, `CallerIdentity` types in `src/use-cases/call.use-cases.ts`, and `src/config.ts` already exist. Read them first.

```ts
// src/shared/tokens.ts (Task 4)
export type IssuedToken = { token: string; expiresAt: Date };
export type CallRole = "CALLER" | "AGENT";
export type GuestClaims = { callUuid: string; deviceId: string; guestName: string; guestPhone: string | null };
/** Bound to one call, one side, one device. `staffId` is set for AGENT only; an agent's deviceId is `staff-<id>`. */
export type CallClaims = { callUuid: string; role: CallRole; deviceId: string; staffId: number | null };
export interface TokenService {
  issueStaffToken(staffId: number): Promise<IssuedToken>;
  issueGuestToken(claims: GuestClaims): Promise<IssuedToken>;
  issueCallToken(claims: CallClaims): Promise<IssuedToken>;
  /** null = not a valid token of this kind (bad signature, expired, wrong kind). Never throws for bad input. */
  verifyStaffToken(token: string): Promise<{ staffId: number; expiresAt: Date } | null>;
  verifyGuestToken(token: string): Promise<(GuestClaims & { expiresAt: Date }) | null>;
  verifyCallToken(token: string): Promise<(CallClaims & { expiresAt: Date }) | null>;
}
export function makeTokenService(cfg: { secret: string; staffTtlSec: number; guestTtlSec: number; callTtlSec: number; clock?: () => Date }): TokenService;

// src/shared/agent-presence.ts (Task 3)
/** Which agents have a browser connected. In memory; fed by signaling. */
export interface AgentPresence {
  connected(staffId: number): void;        // one more socket
  disconnected(staffId: number): void;     // one socket fewer
  isConnected(staffId: number): boolean;
  /** Connected before, and without any socket for longer than the grace period. Never-seen agents are not "gone". */
  isGone(staffId: number): boolean;
}
export function makeAgentPresence(cfg: { graceMs: number; clock: () => Date }): AgentPresence;

// src/gateways/media-server/media-server.client.ts (Task 2)
export type MediaRole = "CALLER" | "AGENT";
export type MediaPeer = { callUuid: string; role: MediaRole };
export interface MediaServerClient {
  /** Creates the room when missing. Returns the router's rtpCapabilities. */
  openRoom(callUuid: string): Promise<{ rtpCapabilities: unknown }>;
  closeRoom(callUuid: string): Promise<void>;                       // idempotent
  createTransport(peer: MediaPeer, direction: "send" | "recv"): Promise<TransportParams>; // replaces the peer's old one
  connectTransport(peer: MediaPeer, transportId: string, dtlsParameters: unknown): Promise<void>;
  restartIce(peer: MediaPeer, transportId: string): Promise<{ iceParameters: unknown }>;
  produce(peer: MediaPeer, transportId: string, rtpParameters: unknown): Promise<{ producerId: string }>;
  /** null while the other side is not producing yet. Consumers start paused. */
  consume(peer: MediaPeer, transportId: string, rtpCapabilities: unknown): Promise<ConsumerParams | null>;
  resumeConsumer(peer: MediaPeer, consumerId: string): Promise<void>;
  /** true while any of the peer's transports is ICE-connected; false when none, or room/peer unknown. */
  isPeerConnected(peer: MediaPeer): Promise<boolean>;
  ping(): Promise<void>;
}
export type TransportParams = { id: string; iceParameters: unknown; iceCandidates: unknown[]; dtlsParameters: unknown };
export type ConsumerParams = { id: string; producerId: string; kind: "audio"; rtpParameters: unknown };
```

---

# Wave 1 (parallel)

## Task 1: Database migrations, scripts, local coturn

Owns: `db/migrations/**`, `db/00-*.sql`, `db/README.md`, `scripts/**`, `src/schema-version.ts`, `coturn/**`, `tests/scripts/**`.

**Files**
- `db/migrations/V<n>__<name>.sql`, applied once, in order, by `bun run db:migrate`. They never drop or rewrite data. Oracle DDL auto-commits, so every file must be safe to resume after a failure halfway (`CREATE … IF NOT EXISTS`, or a PL/SQL block that checks `user_constraints`/`user_tab_columns` first). Header comment in the style of the other `db/*.sql` files (Indonesian).
  - `V1__init.sql`: the base schema of `db/01-ddl.sql` without its drops, for an empty database. `01-ddl.sql` stays untouched (lab grading). A database that already has the base tables (built by `00-run-all.sql`, like every developer's) is **baselined**: V1 is recorded as `BASELINE`, not run.
  - `V2__phase2.sql`: `CALL_FEEDBACK`, `CALL_QUALITY` (PRD §6.3).
  - `V3__voip_consent_and_mini_ticket.sql`: the rest of the PRD §6.3 DDL: role/availability/event/actor constraints, `AGENT_STATUS_LOG`, `candidate_type`, `CONSENT_TEXT`, `RECORDING_CONSENT`, `CALL_RECORDING`, `TICKET`, `TICKET_EVENT`, their indexes. Deviation: `ticket.created_by` nullable (decision 5). Keep every value the old CHECK constraints allowed. Seeds `CONSENT_TEXT` `v1.0` with the text from PRD §4.4.B; `text_hash` = lowercase SHA-256 hex of the UTF-8 body computed in SQL (`STANDARD_HASH`), `effective_from` in the past; inserted only when missing.
  - `V4__active_call_indexes.sql`: **missing from `01-ddl.sql` but required by PRD §9.3 and rule #1:** unique function-based indexes `ux_call_active_customer`, `ux_call_active_agent`, `ux_call_active_device` (a row counts only while `status IN ('QUEUED','RINGING','ONGOING')`; original definition in `db/docs/db-spec.md` §11). Check whether the seed violates them; if it does, report it, and finish only the stale duplicates (`QUEUED` → `MISSED`, `ONGOING` → `FAILED`, valid `ended_*`, a matching `CALL_EVENT`) explicitly in this file. Also `ix_call_status (status, queued_at)` and `ix_call_event_call (call_id, event_type)`: dispatch, dashboard and failed-verification counts need them.
- `scripts/lib/sql-script.ts` (splitter), `scripts/migrate.ts` (`bun run db:migrate`, `bun run db:status`), `scripts/run-sql.ts <file.sql>` (`bun run db:run`): use the app's DB env (`DB_USER`, `DB_PASSWORD`, `DB_CONNECT_STRING`) through `oracledb` thin mode and print the target `user@connectString` first.
  - Splitter: `--` and `/* */` comments, `;`-terminated statements, PL/SQL blocks ended by a `/` line, `@@include` relative to the file, `;` inside string literals, ignores SQL*Plus `SET/PROMPT/COLUMN`. Must be able to run all of `db/00-run-all.sql`.
  - History table `SCHEMA_MIGRATION (version PK, name, checksum, status 'APPLIED'|'BASELINE'|'FAILED', applied_at UTC, duration_ms)`. A changed checksum of an applied file, or a gap in versions, is an error. A `FAILED` version is retried. Two runners at the same time: the second waits or stops, never double-applies. First error stops the run with file, line and ORA message, exit code 1.
  - `db:status` lists every version with its state and changes nothing.
- `src/schema-version.ts`: `assertSchemaCurrent()` (uses `query` from `database.ts`): throws a clear error naming `bun run db:migrate` when the newest applied version is below `REQUIRED_SCHEMA_VERSION` (4) or the history table does not exist. The controller wires it into `src/index.ts`.
- `db/00-drop-extensions.sql`: drops everything the migrations added that references the base tables, and `SCHEMA_MIGRATION` (`DROP TABLE IF EXISTS … PURGE`); call it as the first line (`@@00-drop-extensions.sql`) of `00-run-all.sql`, otherwise a rebuild fails with ORA-02449. After a rebuild: `bun run db:migrate`.
- `db/README.md`: short: new database, existing database, rebuild, adding a migration (Indonesian, like `coturn/README.md`).
- `scripts/seed-dev-staff.ts`: creates/updates four loginable accounts (two `AGENT`, one `SUPERVISOR`, one `ADMIN`; emails `agent1@dev.local`, `agent2@dev.local`, `supervisor@dev.local`, `admin@dev.local`; employee codes `DEV-AGENT-01/02`). Password from `DEV_STAFF_PASSWORD`, at least 8 characters, no default. Refuses when `NODE_ENV=production`. Idempotent (re-running resets the password, keeps ids). Plain SQL via `oracledb` is fine; BCrypt via `src/shared/password.ts`. Seeded placeholder staff cannot log in, which is why this exists.
- `coturn/docker-compose.local.yml` + `coturn/local-up.sh` + README section "Uji lokal (Docker Desktop)": coturn for local development on macOS/Windows/Linux. Bridge network, publishes 3478 udp+tcp, TLS off, `TURN_SECRET` taken from the **backend** `.env` (script fails clearly if empty), same `start-coturn.sh`. The SFU runs on the host and announces a LAN IP, so the private-range deny list must let exactly that IP through: add `TURN_ALLOWED_PEER_IPS` (comma list, default empty → `allowed-peer-ip=` lines, validated as IPs) to `start-coturn.sh`, the production compose file and `.env.example`; in production this is also how a SFU on a private address is reached. `local-up.sh` fills it with `SFU_ANNOUNCED_IP` or the detected LAN IPv4 (same rule as the SFU: first non-internal IPv4). Relay ports need not be published: the SFU never initiates traffic.

**Setup for everyone:** container `wondr-e2e-oracle` (port 1522, SYS password `E2eOnly12345`) is starting. Create user `CS_APP`/`CsE2e12345` in `FREEPDB1` following `db/setup/01-cs-app.sql` (`docker exec … sqlplus / as sysdba`), then run `db/00-run-all.sql` and the migrations with your runner. **Do this first**; others wait for the schema.

**Verify:** (a) 00-run-all → migrate (baselined) → migrate again (no-op) → 00-run-all → migrate; (b) a second, empty schema: migrate from nothing, then compare its tables/columns/constraints with (a); (c) a failure in the middle of V3 (e.g. pre-created conflicting object), fixed and resumed; (d) base-table row counts unchanged by migrate; each constraint/index exists (`user_constraints`, `user_indexes`); inserting a second active call for a device fails with ORA-00001; `CS_CEK_VALIDASI` unchanged; seed script twice. coturn: a relay allocation with an HMAC credential and an echo through the relay to a UDP echo server on the host LAN IP succeeds; a different private IP is refused; a wrong secret is refused. `bun test` covers the splitter and the migration planning (pure functions) without a DB.

## Task 2: SFU media server + gateway

Owns: `sfu/**`, `src/gateways/media-server/**`, `tests/sfu/**`, `tests/gateways/media-server/**`.

Separate Bun process (PRD §9.2), laid out like `core-sim/` (`index.ts`, `app.ts` = `createSfuApp(deps)` without `listen`, `config.ts` the only env reader, `media.ts`). mediasoup 3.34 runs on Bun (verified).

- Env (already in `.env.example`): `SFU_HOST`, `SFU_PORT`, `SFU_API_KEY` (required, ≥16), `SFU_RTC_PORT`, `SFU_WORKERS`, `SFU_ANNOUNCED_IP`.
- One `WebRtcServer` (UDP+TCP) per worker on `SFU_RTC_PORT + i`. Opus only, with `useinbandfec`. Room = router keyed by `callUuid`, assigned to the worker with the fewest rooms.
- Control API, JSON, all except `GET /health` behind `X-API-Key` (constant-time compare). Every peer operation has the peer in the path, and a transport/consumer id that belongs to the other peer or another room is 404:
  `PUT /rooms/:callUuid`, `DELETE /rooms/:callUuid`, `POST /rooms/:callUuid/peers/:role/transports {direction}`, `POST …/transports/:id/connect {dtlsParameters}`, `POST …/transports/:id/restart-ice`, `POST …/transports/:id/produce {rtpParameters}`, `POST …/transports/:id/consume {rtpCapabilities}`, `POST …/consumers/:id/resume`, `GET /rooms/:callUuid/peers/:role` (`{connected, transports:[{direction, iceState, dtlsState, bytesReceived, bytesSent}]}`), `GET /rooms` (count + uuids).
- Rules: at most one send and one recv transport per peer (a new one closes the old, with its producer/consumer); one producer per peer, only on its send transport; consume only on the recv transport and only the *other* peer's producer; `canConsume` false → 409; bad parameters rejected by mediasoup → 400, never a crash; unknown room → 404. Concurrent `PUT` of the same room creates one router.
- A dead worker: log, drop its rooms, start a replacement; the process stays up. Rooms without any connected transport for 10 minutes are closed (backend crash must not leak routers).
- Errors `{ error: { code, message } }` like core-sim. Never log request bodies. Graceful shutdown.
- Gateway `HttpMediaServerClient` modelled on `HttpCoreBankingClient` (timeout, zod-validated responses, error mapping: 404 → `notFound`, 409 → `conflict`, 400 → `badRequest`, network/5xx → `AppError("SERVICE_UNAVAILABLE")`), `index.ts` wired from `config.mediaServer`.

**Verify:** tests against the real app + real mediasoup workers on free ports: authorisation, peer isolation, replace-transport, consume-before-produce → null via the gateway, concurrent open, close idempotent, worker death recovery. Plus a real audio proof with two peers: use mediasoup itself as the client (a second in-process router with `PlainTransport`/`pipe` or a headless Chromium under `~/.agent-browser/browsers` with `mediasoup-client` and `--use-fake-device-for-media-stream`), showing RTP bytes of peer A arriving at peer B. Keep whatever is reliable and <10 s in `bun test`; describe the rest in the report.

## Task 3: Call and staff domain

Owns: `src/entities/**` (call, staff, new `consent/`), `src/repositories/**`, `src/use-cases/{call,staff,customer,consent}.use-cases.ts`, `src/use-cases/index.ts`, `src/shared/agent-presence.ts`, `src/index.ts` (sweep), `tests/entities/**`, `tests/use-cases/**`, `tests/fakes/**`, `tests/shared/**` for its own files. Not controllers/routes/policies (Task 4).

**Staff**
- Roles now include `SUPERVISOR`: no employee code, no `AGENT` row, like `ADMIN`. Error texts must not say "ADMIN" for a supervisor.
- `WRAP_UP`: `releaseFromCall` becomes explicit about where the agent goes:
  - conversation over (`ENDED`, `FAILED`) → `WRAP_UP`;
  - ring rejected, or caller cancelled while ringing → `AVAILABLE`;
  - ring timeout → `AWAY`;
  - inactive account, or `presence.isGone(id)` → `OFFLINE` in every case.
- From `WRAP_UP` the agent may choose `AVAILABLE` ("Ready Now"), `AWAY`, `OFFLINE`. `WRAP_UP`/`BUSY` cannot be chosen manually. `claimForCall` still needs `AVAILABLE`.
- `staffRepository.save` inserts an `AGENT_STATUS_LOG` row in the same tx whenever the availability differs from the loaded one, and for a new agent.
- `StaffSummary.agent` gains `statusChangedAt`.
- `recordLogin(now)` → `last_login_at`; `staffRepository.findByEmail(tx, email)`.
- Use cases: `finishWrapUps()` (sweep: `WRAP_UP` older than `wrapUpMs` → `AVAILABLE`, or `OFFLINE` when gone; per-agent tx, conflicts skipped; returns count), `markAgentDisconnected({ staffId })` (`AVAILABLE` → `OFFLINE`; other states untouched; no-op if reconnected meanwhile), `takeAbsentAgentsOffline()` (called once after startup: every `AVAILABLE`/`WRAP_UP` agent without a connected browser → `OFFLINE`; otherwise calls are routed to dead browsers after a restart).

**Call entity/use cases**
- `CALL_EVENT_TYPES` and `Actor` extended exactly as PRD §6.3. `CallSessionState`/`Summary` gain `candidateType: "DIRECT" | "RELAY" | null` (column `candidate_type`).
- `startCall({ caller, callReason, context? })`: `context` = `{ txRef?, txType?, txStatus?, cardLast4? }` for logged-in customers only (PRD §7.2), stored as `key=value;…` in the `CREATED` event's `detail` (`txRef=…;type=…;status=…;cardLast4=…`). The entity rejects any value containing `;`, `=`, control characters, longer than 40, or with 13–19 consecutive digits (could be a card number). A guest's call gets `caller.callUuid` as its uuid; reusing it → 409.
- The "already active" 409 carries `details: { activeCallUuid }` only when that call belongs to this same caller on this same device (so the app can rejoin), never otherwise.
- `assertOwnedBy` per identity type: `AUTHENTICATED` as today, `GUEST`: guest call + uuid + device, `CALL_TOKEN`: uuid + device. Mismatch → 404.
- `getCallerCall({ caller, uuid })` → summary after the ownership check.
- `markMissedCalls`: 180 s for `BLOCK_CARD`/`FRAUD_REPORT`, 300 s otherwise (`missedEmergencyMs`, `missedStandardMs`).
- Ring timeout keeps `queued_at` and sends the agent `AWAY`.
- `blockCard`: look the card up with `coreBanking.listCards(cif)` first (unknown → 404, already `BLOCKED` → 409); `blockedByRef` = the agent's `employeeCode`; event detail `last4=1234;reason=LOST;core_ref=BLK-…`; also publish `CARD_BLOCKED`.
- `failCall({ uuid, reason })`: `ONGOING` → `FAILED` by `SYSTEM`, agent released; not ongoing → returns null, no error.
- Connection events, recorded for `ONGOING` calls only (otherwise ignored): `recordMediaConnected({ uuid, role, candidateType, reconnected })`, `recordMediaDisconnected`, `recordSignalingDisconnected`, `recordSignalingReconnected` (`{ uuid, role }`). Actor `CALLER` or `AGENT`+id; detail `side=CALLER;candidate=RELAY`. `candidate_type`: the caller's latest value wins; the agent's is stored only while it is null.
- `recordTicketCreated(actor, ticketNumber, now)` on the entity: allowed in every status, emits `TICKET_CREATED` with detail `ticket=<number>`.
- `cancelCallAsSupervisor({ staffId, uuid })` (PRD §3.2): `QUEUED`/`RINGING` → `CANCELLED`, `ended_by = 'SYSTEM'`, event actor `SUPERVISOR`+id; a ringing agent is released to `AVAILABLE`.
- `forceAgentOffline({ actor: { staffId, role }, agentId, endActiveCall })` (PRD §5.3.4): no active call → `OFFLINE` even from `BUSY`; ringing call → back to the queue, then `OFFLINE`; ongoing call → 409 unless `endActiveCall`, then the call is `FAILED` (detail names the forced release) and the agent `OFFLINE`. One transaction.
- `getIncomingCall({ uuid })` for the screen-pop: summary + `context` (from the `CREATED` event), `priority: boolean`, customer `{ cif, fullName, phone } | null`, `openTickets` is **not** included here.
- `listQueuePositions()` → `[{ uuid, position }]` in dispatch order (read side, one query).
- `listOngoingWithMedia()` → `[{ uuid, agentId }]` for calls that are `ONGOING` with a `candidate_type` (restart recovery).
- `ORA-00001` from the new unique indexes during `startCall`/`dispatch` behaves like the existing conflict paths.

**Consent** (`entities/consent/recording-consent.entity.ts`, `repositories/recording-consents.repo.ts`, `use-cases/consent.use-cases.ts`)
- `getConsentState({ callUuid })` → `{ decision: "GIVEN" | "DECLINED" | null, prompt: { textVersion, textBody, textHash, nonce } | null }`; prompt only while the call is `ONGOING` and undecided; newest `CONSENT_TEXT` with `effective_from <= now`.
- `recordConsent({ callUuid, deviceId, decision, textVersion, nonce, deviceInfo, clientIp })`: validates the nonce (constant time; decision 4; ≤ 64 chars), call `ONGOING`, device matches, text version exists; writes `RECORDING_CONSENT` (with `text_hash` and the call's current `verification_status`) and the `RECORDING_CONSENT_GIVEN/DECLINED` event in **one** transaction. Second decision → 409. Declining never ends the call. Recording is Phase 2: nothing is started and no `RECORDING_STARTED` is written.

**Events:** `bus: AppEventBus` is a dependency of call, staff and consent use cases. After commit, one `CALL_CHANGED` per recorded `CALL_EVENT` (in order) and one `AGENT_CHANGED` per availability change, from every path including dispatch and sweeps. Nothing is published when the transaction fails. Export `appEvents` and `agentPresence` singletons from `use-cases/index.ts`.

**Sweep** (`src/index.ts`): ring timeouts → wrap-ups → missed → dispatch; one failing step must not skip the others.

**Verify:** unit tests for every rule above incl. races with the fakes; then each new/changed SQL statement against `localhost:1522` once Task 1's schema is there (throwaway script, rolled back).

## Task 4: Authentication, policies, RBAC

Owns: `src/shared/tokens.ts`, `src/gateways/wondr-auth/**`, `src/policies/**`, `src/use-cases/auth.use-cases.ts`, `src/controllers/**`, `src/routes/**`, `src/app.ts`, `tests/routes/**`, `tests/policies/**`, `tests/shared/tokens.test.ts`, `tests/gateways/wondr-auth/**`, `tests/use-cases/auth.use-cases.test.ts`, `tests/app.test.ts`.

- `shared/tokens.ts` per contract (`jose`, HS256, distinct audience per kind so one kind can never pass as another, fixed issuer, algorithms pinned).
- `shared/password.ts` gains `verify(plain, hash)`; a malformed hash (seed placeholder) is `false`, not an exception.
- `gateways/wondr-auth`: `interface WondrTokenVerifier { verify(token): Promise<CustomerIdentity & { expiresAt: Date } | null> }`, `jose` remote JWKS from `config.wondrAuth`, RS256 only, checks `iss`/`aud`/`exp`, zod-validated claims (`sub`, `cif`, `name`, `phone`, `device_id`; see `core-sim/crypto.ts`). JWKS unreachable → `AppError("SERVICE_UNAVAILABLE")`, not 401. A restarted core-sim has a new `kid`: verification must recover without restarting the backend.
- `auth.use-cases.ts`: `loginStaff({ email, password })` (unknown email, wrong password, inactive → the same 401 in about the same time; BCrypt outside the transaction; sets `last_login_at`; returns token + staff), `authenticateStaff({ token })` → active `StaffSummary` or null, `startGuestSession({ deviceId, guestName, guestPhone })` → token + `callUuid`.
- Policies: `requireStaff(...roles)` (Bearer; 401 without a valid token/active account, 403 for a wrong role; sets `req.staffId`, `req.staffRole`), `requireCaller` (wondr, guest or call token → `req.caller`; only a call token with role `CALLER`), `requireCustomer` (wondr only). `rate-limit.ts`: in-memory fixed window, injected clock, bounded memory, keys per route, 429 with `Retry-After`; per-IP uses `req.ip` with `trust proxy` = `config.trustProxyHops` hops.
- Endpoints: `POST /api/auth/staff/login`, `GET /api/auth/staff/me`, `POST /api/guest/session` (rate limited per device **and** IP; body `deviceId`, `guestName` ≤100, `guestPhone?` ≤20, optional `callReason` ignored here), `POST /api/staff/:id/force-offline { endActiveCall? }`, `POST /api/calls/:uuid/cancel-queued` (supervisor), `GET /api/me/calls` (customer's own history, caller-safe fields), and `context` on `POST /api/calls`. New call use cases are defined in Task 3's section; code against those signatures (add the method to the interface yourself only if Task 3 has not yet, and tell the controller).
- RBAC (PRD §3.2), replacing `dev-auth.ts` (delete it, the `X-Dev-*` headers, and the production refusal in `createApp`):

  | Routes | Roles |
  | --- | --- |
  | `POST /api/calls`, queue-position, cancel, hang-up | caller |
  | `GET /api/calls`, `/:uuid`, `/:uuid/events`; `GET /api/customers…` | AGENT, SUPERVISOR, ADMIN |
  | answer, reject, end, notes, verify, cards, block, fraud-report, `PUT /api/staff/me/availability` | AGENT |
  | cancel-queued | SUPERVISOR |
  | force-offline | SUPERVISOR, ADMIN |
  | `GET /api/staff`, `GET /api/staff/:id` | SUPERVISOR, ADMIN |
  | other `/api/staff`; write `/api/customers` | ADMIN |

- `HttpRequest` gains `staffRole` and `ip`. `StaffResponse.agent` gains `statusChangedAt`; `CallResponse` gains `candidateType`.

**Verify:** route tests run the real policies with real tokens and fake use cases: every row of the RBAC table (allowed, wrong role 403, none 401), token-kind confusion, expired tokens, deactivated staff, rate limits.

---

# Wave 2 (parallel, after wave 1 is reviewed)

## Task 5: Realtime signaling

Owns: `src/signaling/**`, `src/use-cases/realtime.use-cases.ts`, `src/shared/ice-servers.ts`, `src/index.ts`, changes to `call.controller.ts`/`call.dto.ts`/`call.routes.ts` for sessions, `GET /api/turn-credentials`, `tests/signaling/**`, `docs/realtime-api.md`.

**REST additions**
- `session` object: `{ callToken, expiresAt, signalingPath: "/ws/signaling", iceServers: [{ urls, username, credential }], iceExpiresAt, reconnect: { graceSec, retryDelaysMs: [2000, 5000, 10000] } }`.
- `POST /api/calls` (201) and `POST /api/calls/:uuid/answer` responses gain `session` (caller / agent role).
- `POST /api/calls/:uuid/session` (caller or the assigned agent): fresh session for an active call, for rejoin and token renewal; returns `{ call, session }`. Finished call → 409.
- `GET /api/turn-credentials` (caller or staff AGENT).
- TURN credentials: `username = "<expiryUnix>:<userId>"`, `credential = base64(HMAC-SHA1(TURN_SECRET, username))`. `userId`: `call-<uuid>-caller`, `staff-<id>`, or a hash of the device id; no names/phones/CIF.

**Socket.IO** on the same HTTP server, path `/ws/signaling`, CORS from config, handshake `auth: { token }`, handshake rate limit per IP, per-socket event rate limit. Two kinds of socket:
- *call socket* (call token): joins room of that call after checking in the DB that the call exists and, for an agent, is still assigned to them.
- *agent socket* (staff token of an active AGENT): presence + incoming calls.

Client → server (call socket), each with an ack `{ ok: true, data } | { ok: false, error: { code, message } }` and zod-validated payloads:
`get_rtp_capabilities`, `create_transport {direction}`, `connect_transport {transportId, dtlsParameters}`, `restart_ice {transportId}`, `produce {transportId, rtpParameters}`, `consume {transportId, rtpCapabilities}`, `resume_consumer {consumerId}`, `media_connected {candidateType}`, `media_disconnected {}`, `consent {callUuid, decision, textVersion, nonce}` (CALLER only). Media operations require the call to be `ONGOING` and, for an agent, still assigned.

Server → client:
- call room: `call_state` (on join and on every change; caller gets caller-safe fields only), `queue_position {position}` (caller, on join and whenever it changes), `consent_prompt` (caller, when answered and on rejoin while undecided), `consent_recorded {decision}`, `producer_ready {role}`, `peer_connection {role, signaling, media}`, `card_blocked {maskedNumber, blockRef, blockedAt}`, `ticket_created {ticketNumber, subject}`.
- agent socket: `incoming_call` (Task 3 `getIncomingCall` + `ringExpiresAt`), `call_state` for their calls (so a cancelled ring stops), `agent_state {availability, statusChangedAt}`. An agent that connects while a call is already ringing for them gets `incoming_call` at once.

**Reconnect matrix** (PRD §4.4.C), per call and side, tracking only sides that connected a socket at least once:
1. last socket of a side drops during `ONGOING` → `SIGNALING_DISCONNECTED`, start the grace timer; back in time → `SIGNALING_RECONNECTED`, send the latest state.
2. `media_disconnected` → record, start the grace timer; `media_connected` → `MEDIA_RECONNECTED` with the new candidate type.
3. grace expired: if only the socket is missing and `mediaServer.isPeerConnected` says audio still flows, wait another grace period; otherwise `failCall`.
4. a side that dropped while `QUEUED`/`RINGING` starts its grace timer when the call becomes `ONGOING`.
After a backend restart, `listOngoingWithMedia()` calls get a grace timer for both sides. A clean `hang-up`/`end` cancels timers. SFU unreachable during the check counts as not connected.

**Presence:** agent socket connect/disconnect feeds `agentPresence`; after the grace period `markAgentDisconnected`. `takeAbsentAgentsOffline()` runs once, one grace period after startup. **Media rooms** are closed when a call reaches a final status. Sockets of a finished call are disconnected after 60 s (the agent may still create a ticket during wrap-up). Shutdown: notify, close sockets, clear timers, then pool.

`docs/realtime-api.md`: for the mobile/web developers: connection, every event with payload, a complete `mediasoup-client` call flow for both sides, reconnect steps, error codes.

## Task 6: Mini-tickets

Owns: `src/entities/ticket/**`, `src/repositories/tickets.repo.ts`, `src/use-cases/ticket.use-cases.ts`, `src/controllers/ticket.*`, `src/routes/{ticket,me,guest}…` for tickets, tests for them, and the callback request route.

- `Ticket` aggregate (+ `TICKET_EVENT`, same pattern as `CallSession`): state machine of PRD §6.2 exactly. SLA: `URGENT` 4 h, `HIGH` 24 h, `MEDIUM` 72 h, `LOW` 120 h from creation. Default priority `HIGH` for `FRAUD_INVESTIGATION`/`CARD_REPLACEMENT`, else `MEDIUM`. `WAITING_CUSTOMER` pauses the SLA: on resume `sla_due_at` moves by the time waited (waiting since = the last `STATUS_CHANGED` to `WAITING_CUSTOMER` event). Changing priority recomputes the due date from `created_at` plus pauses so far.
- Picking up: `IN_PROGRESS` without an assignee assigns the actor; assigning a `CREATED` ticket moves it to `IN_PROGRESS`. `WAITING_CUSTOMER` needs a public message, `CANCELLED` a public reason, `COMPLETED` `resolutionNotes`. Closed tickets accept no changes or notes.
- Number `TKT-YYYYMMDD-NNNN` (UTC day, per-day sequence, grows past 9999), allocated under the unique constraint with a bounded retry.
- `save` is conditional on what was loaded (status + `updated_at`), 409 otherwise.
- Staff: `POST /api/tickets { callUuid, category?, priority?, subject, description }` (AGENT for a call assigned to them that is `ONGOING`, `ENDED` or `FAILED`; SUPERVISOR any call; category default from the call reason: `LOGIN_ISSUE`→`LOGIN_ISSUE`, `BLOCK_CARD`→`CARD_REPLACEMENT`, `FRAUD_REPORT`→`FRAUD_INVESTIGATION`, `GENERAL`→`GENERAL`). Links `customer_id` only when the call is `LOGGED_IN`/`VERIFIED`; `contact_phone` = customer phone or guest phone. Writes the ticket, its `CREATED` event and the call's `TICKET_CREATED` event in one tx; publishes `TICKET_CREATED` and the matching `CALL_CHANGED`.
- `GET /api/tickets` (all staff; filters `status` (repeatable), `category`, `priority`, `assignedTo` (id or `me`), `unassigned`, `overdue`, `dueWithinHours`, `cif`, `callUuid`, `q`; most urgent first: open before closed, then `sla_due_at`), `GET /api/tickets/:ticketNo` (with all events), `PATCH /api/tickets/:ticketNo { status?, assignedTo?, priority?, message?, resolutionNotes? }`, `POST /api/tickets/:ticketNo/notes { message, isPublic }` (AGENT, SUPERVISOR). An AGENT may change tickets they created, are assigned to, or that are unassigned, and may assign only themselves; SUPERVISOR everything, to any active AGENT/SUPERVISOR. ADMIN reads only.
- Customer (`requireCustomer`): `GET /api/me/tickets`, `GET /api/me/tickets/:ticketNo`, `POST /api/me/tickets/:ticketNo/reply { message }` (only `WAITING_CUSTOMER`, → `IN_PROGRESS`). Ownership by CIF; someone else's → 404. Response: `ticketNumber, subject, category, status, stage (1|2|3), stageLabel (Dibuat|Diproses|Selesai|Dibatalkan), needsAction, slaDueAt, resolutionNotes, createdAt, updatedAt`, public events only (type, status, message, time, `fromBank: boolean`). Never `description`, internal notes, staff ids or names.
- Guest: `POST /api/guest/tickets/lookup { ticketNumber, phone }`, rate limited per IP and per ticket number; phone compared after normalising (`+62812…`, `62812…`, `0812…`, spaces/dashes are equal) with `contact_phone`; unknown ticket and wrong phone give the identical 404. Response = customer response without customer replies.
- Callback: `POST /api/calls/:uuid/callback` (caller; own call, status `MISSED`, `FAILED` or `CANCELLED`, or `QUEUED` which is then cancelled in the same tx): creates a ticket with `created_by` null, actor `CALLER`, subject "Permintaan dihubungi kembali"; needs a phone (customer or guest, optional `phone` in the body for a guest without one); one per call (409).
- Sweep: `expireWaitingTickets()`: `WAITING_CUSTOMER` longer than `config.tickets.waitingExpiryMs` → `CANCELLED` by `SYSTEM` with a public message.

## Task 7: Supervisor dashboard

Owns: `src/repositories/dashboard.repo.ts`, `src/use-cases/dashboard.use-cases.ts`, `src/controllers/dashboard.*`, `src/routes/dashboard.*`, tests.

- `GET /api/dashboard/stream` (SUPERVISOR, ADMIN; `Authorization` header, so browsers use a fetch-based SSE client; tokens never go in the URL): SSE, read-only. Events: `snapshot` on connect, after changes (coalesced, at most one per second) and every 5 s while calls wait; `alert` `{ kind: "VERIFICATION_FAILED" | "FRAUD_REPORTED", callUuid, agentId, at }` the moment a call's verification becomes `FAILED` or fraud is reported. Comment heartbeat every 15 s, `X-Accel-Buffering: no`, `id:` per event. The stream ends when the staff token expires or the account is deactivated/loses the role (re-checked at least every minute). One snapshot computation serves all viewers; no polling while nobody is connected; a slow client must not grow memory without bound.
- `GET /api/dashboard/snapshot`: the same object once.
- Snapshot: `queue { emergency, standard, averageWaitSec, longestWaitSec, emergencySlaBreached (any emergency waiting > 30 s), calls: [{ uuid, position, callReason, priority, callerType, waitSec, status }] (first 50) }`, `activeCalls`, `today { total, ended, missed, cancelled, failed, abandonedRatePct, averageHandleSec, averageAnswerSec { emergency, standard } }`, `agents { counts per availability, roster: [{ id, fullName, employeeCode, availability, statusChangedAt, currentCallUuid }] }` (active accounts), `tickets { open, overdue, unassigned }`, `generatedAt`.
- `GET /api/dashboard/callbacks?date=YYYY-MM-DD&handled=&page=&pageSize=` (SUPERVISOR, ADMIN): `MISSED`/`FAILED` calls of that Jakarta day (default today): uuid, status, reason, caller name, callback phone (customer's or guest's), cif, endedAt, `ticketNumber` (null = not handled yet). Converting one = `POST /api/tickets`.
- Queries must use indexes on a table with 55k calls; check plans/timing on `localhost:1522`.

---

# Wave 3

## Task 8: End-to-end verification, docs, Postman

Two real Chromium clients with fake microphones through the real stack (Oracle, core-sim, SFU, coturn, backend), direct and relay-only, plus every PRD flow over HTTP/Socket.IO; README, CLAUDE.md, Postman.
