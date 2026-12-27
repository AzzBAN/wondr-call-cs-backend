# Backend · In-App Call CS (wondr by BNI)

Default to using Bun instead of Node.js.

- Use `bun <file>` instead of `node <file>` or `ts-node <file>`
- Use `bun test` instead of `jest` or `vitest`
- Use `bun build <file.html|file.ts|file.css>` instead of `webpack` or `esbuild`
- Use `bun install` instead of `npm install` or `yarn install` or `pnpm install`
- Use `bun run <script>` instead of `npm run <script>` or `yarn run <script>` or `pnpm run <script>`
- Use `bunx <package> <command>` instead of `npx <package> <command>`
- Bun automatically loads .env, so don't use dotenv.

## APIs

- This project uses **Express 5 on Bun** for HTTP (team decision). Don't migrate it to `Bun.serve()` unless asked.
- Database is **Oracle** via `oracledb` (thin mode). Don't add another DB driver.
- `bun:sqlite` for SQLite. Don't use `better-sqlite3`.
- `Bun.redis` for Redis. Don't use `ioredis`.
- `Bun.sql` for Postgres. Don't use `pg` or `postgres.js`.
- **WebSockets & realtime:** Socket.IO (`socket.io`) mounted on the Express HTTP server at `path: "/ws/signaling"` (`src/signaling/`), paired with a separate `mediasoup` SFU process (`sfu/`) and `coturn` NAT relay (`coturn/`). Supervisor live wallboard uses read-only SSE (`GET /api/dashboard/stream`). See [`docs/realtime-api.md`](docs/realtime-api.md).
- **Object storage:** `Bun.S3Client` against RustFS (S3-compatible, `rustfs/`), only for consent-gated call recordings, which the backend AES-256-GCM encrypts before writing (`src/gateways/recording-storage/`). Don't add an AWS SDK. Setup/ops: [`docs/rustfs-setup.md`](docs/rustfs-setup.md).
- Prefer `Bun.file` over `node:fs`'s readFile/writeFile
- Bun.$`ls` instead of execa.

## Commands

| Command | What it does |
| --- | --- |
| `bun run dev` | Start CS backend in watch mode (`src/index.ts`); needs `.env` (copy `.env.example`), migrated Oracle (`bun run db:migrate`) |
| `bun run dev:core` | Start Wondr Core Simulator in watch mode (`core-sim/index.ts`, port 4000) |
| `bun run dev:sfu` | Start mediasoup SFU in watch mode (`sfu/index.ts`, port 4100) |
| `bun run dev:all` | Start `core-sim`, `sfu`, and CS backend together in watch mode |
| `bun run start` / `start:core` / `start:sfu` | Start each service without watch |
| `bun run db:migrate` / `db:status` | Apply pending versioned SQL migrations (`db/migrations/V1..V12`) or show status |
| `DEV_STAFF_PASSWORD=... bun run db:reset [--keep-calls]` | Dev only: drop, rebuild, migrate and reseed everything so ids restart at 1 (asks for the DB name). `--keep-calls` carries the app's own calls over with new ids (`scripts/lib/keep-calls.ts`). Stop the backend first |
| `bun run db:run <file.sql>` | Run an Oracle SQL script against the configured DB |
| `DEV_STAFF_PASSWORD=... bun run db:seed-dev-staff` | Create/update loginable dev staff (`agent1`, `agent2`, `supervisor`, `admin`@`dev.local`) |
| `bun run turn:up` / `turn:down` | Start/stop local `coturn` Docker container using `TURN_SECRET` from `.env` |
| `bun run storage:up` / `storage:down` | Start (and create bucket `call-recordings`, idempotent) / stop the local RustFS container `cs-rustfs-local` (S3 `127.0.0.1:9000`, console `:9001`) using `RUSTFS_ACCESS_KEY`/`RUSTFS_SECRET_KEY` from `.env`; the volume is kept. Guide: [`docs/rustfs-setup.md`](docs/rustfs-setup.md) |
| `bun run dev:mock` | Interactive mock UI on `:5173` (`mock/`: agent workspace incl. Recordings tab, mobile client), proxies `/api`, `/ws/signaling`, `/wondr` |
| `bun run e2e:recording` | Full-stack recording proof (`scripts/e2e-recording.ts`, not part of `bun test`): own backend `:3310` + SFU `:4110` on a **throwaway** Oracle (`E2E_DB_CONNECT_STRING`, default `localhost:1522/FREEPDB1`; refuses the app DB) + local RustFS + Chrome for Testing + ffmpeg |
| `bun test` | All tests (`tests/**`, mirrors `src/`, `sfu/`, `scripts/`, `core-sim/`); no test needs a DB or `.env` |
| `bun run typecheck` | `tsc --noEmit`; must pass before finishing a change |

Tests use `bun:test` (`import { test, expect, describe } from "bun:test"`).

---

# Project Architecture

Backend for **In-App Call Customer Service in wondr by BNI**. Business spec: `README.md` and `../docs/db-spec.md` (call statuses §7, guest flow §8, core banking API contract §9, business rules §10, security §17). Schema source of truth: `db/` (run `db/00-run-all.sql`).

## Style: Clean Architecture (Express), like the reference

Reference: [Clean Architecture in ExpressJS Applications](https://merlino.agency/blog/clean-architecture-in-express-js-applications). The code is split **by layer** (one folder per layer), not by feature. One app, one process, one Oracle pool.

```
request ─▶ routes ─▶ (policies) ─▶ make-callback ─▶ controllers ─▶ use-cases ─▶ entities
                                                                       │
                                                                       └──▶ repositories (Oracle) / gateways (core banking)
```

**The Dependency Rule:** a file may import only from its own layer or a layer **further right** in the table. Never the other way.

| # | Layer | Folder | What it does | Knows about |
| --- | --- | --- | --- | --- |
| 5 | Frameworks & drivers | `src/index.ts`, `app.ts`, `config.ts`, `database.ts` | Starts the server, builds Express, reads env, owns the Oracle pool | everything |
| 4 | Routes | `src/routes/`, `src/policies/` | URL + HTTP method → policy → controller. Express glue: `make-callback.ts`, `error-handler.ts`, `response.ts` | controllers |
| 3 | Controllers (interface adapters) | `src/controllers/` | Plain `HttpRequest` in, `HttpResponse` out: validate with zod DTOs, call one use case, map the result to a response DTO. **No Express** | use cases, entities |
| 2 | Use cases | `src/use-cases/` | One file per domain (`call.use-cases.ts`, `customer.use-cases.ts`, `staff.use-cases.ts`); each use case is one method (`startCall`, `blockCard`). Opens transactions, loads entities, calls their methods, saves them | entities, repository + gateway **types**, other domains' use-case **types** |
| 1b | Repositories, gateways | `src/repositories/`, `src/gateways/` | Talk to the outside world: Oracle SQL (`*.repo.ts`), core banking HTTP. Each file exports an **interface** + a `make…` factory | entities |
| 1 | Entities | `src/entities/` | The business: entities, value objects, status rules, domain events, domain errors. **Imports nothing** but each other | nothing |
| – | Shared | `src/shared/` | `app-error.ts`, `logger.ts`, `page.ts`, `password.ts`. Any layer may import these | nothing |

## The one pattern: `make…(deps)` + `index.ts`

Every repository, gateway, use-case, controller and route file follows the same two steps:

1. **The file exports a factory** that receives its dependencies (Dependency Injection) and returns the thing. It never imports a real implementation from another layer, only **types**.
2. **The folder's `index.ts` plugs in the real dependencies** and exports ready-made instances. Only `index.ts` files import other layers' `index.ts`.

```ts
// use-cases/call.use-cases.ts: the domain's use cases. Testable with fakes.
export interface CallUseCases {
  /** The ringing agent picks up. */
  answerCall(input: AgentCallInput): Promise<CallSessionSummary>;
  // …
}
export function makeCallUseCases({ callSessionRepository, transaction, clock, … }: CallUseCaseDeps): CallUseCases {
  function changeCall(uuid, fn) { … } // shared steps are private functions in the factory
  const useCases: CallUseCases = {
    answerCall({ agentId, uuid }) {
      return changeCall(uuid, (call) => call.answer(agentId, clock()));
    },
    // …
  };
  return Object.freeze(useCases);
}

// use-cases/index.ts: the wiring.
import { callSessionRepository, transaction } from "../repositories";
export const callUseCases = makeCallUseCases({ callSessionRepository, transaction, clock, … });
```

Wiring chain (built once, at import): `database.ts` → `repositories/index.ts` (+ `gateways/core-banking/index.ts`, reads `config`) → `use-cases/index.ts` → `controllers/index.ts` → `routes/index.ts` → `src/index.ts` passes `routes` to `createApp({ corsOrigins, nodeEnv, routes })`. Tests skip the chain: they call the `make…` factories with fakes and pass their own `routes` to `createApp`, so no test reads `config` or opens Oracle.

## Folder layout

```
src/
├── index.ts                     # [5] entry: setupLogger, initPool, assertSchemaCurrent, createApp({ routes }), listen, attachSignaling, sweep, graceful shutdown
├── app.ts                       # [5] createApp: trust proxy → cors → json → /health → /health/db → routes → 404 → error handler. No listen()
├── config.ts                    # [5] reads + validates ALL env vars once; typed `config`. Nothing else reads process.env
├── database.ts                  # [5] initPool (forces TZ=UTC), closePool, query(sql, binds, opts, conn?), withTransaction, likeEscape
├── schema-version.ts            # [5] assertSchemaCurrent(): refuses startup when DB migrations (V1–V12) are missing
├── entities/                    # [1] business rules, no framework, no DB
│   ├── aggregate-root.ts, domain-error.ts
│   ├── call/                    # call-session.entity.ts, call-session.events.ts, call.errors.ts
│   ├── consent/                 # recording-consent.entity.ts, consent.errors.ts
│   ├── customer/                # customer.entity.ts, customer.errors.ts
│   ├── recording/               # call-recording.entity.ts, recording.errors.ts
│   ├── staff/                   # staff.entity.ts, staff.errors.ts
│   └── ticket/                  # ticket.entity.ts, ticket.events.ts, ticket.errors.ts
├── repositories/                # [1b] Oracle. One file per entity (+ dashboard read queries)
│   ├── types.ts                 # Tx (open transaction), Transaction (runner), Query
│   ├── call-recordings.repo.ts  # CALL_RECORDING + RECORDING_ACCESS (audit, retention purge)
│   ├── call-sessions.repo.ts    # CALL_SESSION + CALL_EVENT
│   ├── customers.repo.ts        # CUSTOMER
│   ├── dashboard.repo.ts        # Read-only wallboard + callbacks queries (index-backed on IX_CALL_STATUS)
│   ├── performance.repo.ts      # Read-only: handled (ENDED) calls per time slice, agent and reason, one statement per report
│   ├── recording-consents.repo.ts # CONSENT_TEXT + RECORDING_CONSENT
│   ├── staff-refresh-tokens.repo.ts # STAFF_REFRESH_TOKEN (rotating SHA-256 refresh tokens + reuse revocation)
│   ├── staff.repo.ts            # STAFF_USER + AGENT + AGENT_STATUS_LOG
│   ├── tickets.repo.ts          # TICKET + TICKET_EVENT
│   └── index.ts                 # repository singletons + transaction (= withTransaction)
├── gateways/
│   ├── core-banking/            # CoreBankingClient + HttpCoreBankingClient (/mb/**)
│   ├── media-server/            # MediaServerClient + HttpMediaServerClient (sfu/ control API, incl. recording arm/stop)
│   ├── recording-storage/       # RecordingStorage + S3 (Bun.S3Client → RustFS) + recording-cipher.ts (AES-256-GCM WREC1, key rotation)
│   └── wondr-auth/              # WondrTokenVerifier + JwksWondrTokenVerifier (RS256 JWKS)
├── use-cases/                   # [2] one file per domain, one method per use case
│   ├── app-events.ts            # AppEvent union + AppEventBus (post-commit in-process bus)
│   ├── unit-of-work.ts          # Post-commit event publish + dispatch trigger helper
│   ├── auth.use-cases.ts        # Staff login/auth + guest session + caller token auth
│   ├── call.use-cases.ts        # Caller, agent, supervisor, dispatch, timeout/missed sweeps, connection events
│   ├── consent.use-cases.ts     # Button-1 consent prompt (HMAC nonce) + recordConsent
│   ├── customer.use-cases.ts    # upsertCustomer + CRUD + listCustomerCalls
│   ├── dashboard.use-cases.ts   # Snapshot + callbacks + stream hub wiring
│   ├── dashboard-stream.ts      # Shared SSE hub (coalescing, alerts, heartbeat, token/account recheck, backpressure)
│   ├── performance.use-cases.ts # Team + own performance report (today/week/month, Jakarta periods)
│   ├── realtime.use-cases.ts    # Call sessions, TURN credentials, media room proxy (+ recording re-arm on a recreated room)
│   ├── recording.use-cases.ts   # Arm SFU recording after consent, SFU ingest/failure webhooks, QA list/detail/access, playback URL + stream, re-arm + retention sweeps
│   ├── staff.use-cases.ts       # CRUD, availability, WRAP_UP sweep, absent-agent offline
│   ├── ticket.use-cases.ts      # 5-phase mini-tickets, SLA pause/resume, customer/guest views, callback, expiry sweep
│   └── index.ts                 # All use-case singletons, appEvents, agentPresence, tokenService
├── controllers/                 # [3] no Express: auth, call, customer, dashboard, me, performance, realtime, recording, staff, ticket (+ *.dto.ts, http.ts)
├── policies/                    # [4] requireStaff(...roles), requireCaller, requireCallParticipant, requireCustomer, requireSfu (X-Api-Key), requireRecordingToken (?token=), rate-limit.ts
├── routes/                      # [4] auth, call, customer, dashboard, internal (/internal/sfu/**, never public), me, realtime, recording, staff, ticket + make-callback, make-stream-callback, make-binary-callback (Range), error-handler, response
├── signaling/                   # [4/5] Socket.IO server (/ws/signaling), 4-case reconnect tracker (call-connections.ts), keyed-serial.ts
└── shared/                      # app-error.ts, agent-presence.ts, event-bus.ts, ice-servers.ts, jakarta-day.ts, logger.ts, page.ts, password.ts, phone.ts, sweep.ts, tokens.ts
sfu/                             # dedicated mediasoup SFU process (index.ts, app.ts, config.ts, media.ts)
│   └── recording/               # per-leg Ogg Opus recorder, ffmpeg merge (stereo default; SFU_RECORDING_CHANNELS mono/blend), manifest, delivery outbox (→ /internal/sfu/recordings, 24 h retries)
core-sim/                        # simulated Wondr Core Service (/wondr/auth/**, /mb/**)
coturn/                          # STUN/TURN server (production + docker-compose.local.yml + local-up.sh)
rustfs/                          # S3 storage for encrypted recordings (docker-compose.local.yml + local-up.sh); guide docs/rustfs-setup.md
mock/                            # interactive mock UI (agent.html/ts incl. REC badge + Recordings tab, client.html/ts, server.ts proxy)
db/migrations/                   # versioned Oracle migrations (V1__init .. V12__failed_transaction_reason)
scripts/                         # migrate.ts, run-sql.ts, seed-dev-staff.ts, db-reset.ts, e2e-recording.ts (+ e2e/call-peer.ts)
tests/                           # mirrors src/, sfu/, scripts/, core-sim/ (no DB needed)
```

## What goes where

| Layer | Files | Must | Must not |
| --- | --- | --- | --- |
| Entities | `<name>.entity.ts`, `<name>.events.ts` (only if it records events), `<area>.errors.ts` | Own every business rule; throw `DomainError` subclasses (→ 409); take time as `now: Date` | Import Express, `oracledb`, `zod`, `config`, or any other layer |
| Repositories | `<entities>.repo.ts` (plural, like `customers.repo.ts`) | Export `interface XxxRepository` + `makeXxxRepository({ query })`. Write side takes `tx` first and returns entities; read side (screens) has no `tx` and returns `…Summary` | Contain business rules |
| Gateways | `<system>/<system>.client.ts` (interface + types), `http-….client.ts` (implementation) | Map external payloads to our types (anti-corruption layer); turn external failures into `AppError` | Leak raw payloads or log request bodies (they hold verification answers) |
| Use cases | `<domain>.use-cases.ts` | Export the domain's input/output types, `interface <Domain>UseCases` (one method per use case, JSDoc on each), `<Domain>UseCaseDeps` and `make<Domain>UseCases(deps)`. Shared steps (`loadCall`, `changeCall`…) are private functions inside the factory. Each method takes one input object, returns plain types (`…Summary`), never entities, and throws `AppError` (`notFound()`, `conflict()`…). A use case from another domain is injected by name (`upsertCustomer: CustomerUseCases["upsertCustomer"]`) | Know HTTP (`req`, status codes, zod), write SQL, contain rules that belong in an entity |
| Controllers | `<area>.controller.ts`, `<area>.dto.ts` | Read identity with `staffIdOf`/`callerOf`, validate with `validateRequest`, call the use case, map with `to…Response`, return `ok()`/`created()` | Import Express, contain business rules, return entities or DB rows |
| Routes | `<area>.routes.ts` | `router.<method>(path, policy, makeCallback(controller.x))` | Contain logic beyond picking the policy and controller |

### Naming

- Use-case method `callUseCases.answerCall` → controller handler `callController.answerCall` → route `makeCallback(controller.answerCall)`. Same name in every layer, so `grep answerCall` finds the whole flow.
- DTOs (only controllers and route tests import them), each request schema exported as a zod const **and** a same-name `z.infer` type:
  - path params: `<Resource><Key>Params` (`CallUuidParams`, `CallCardParams`, `CustomerCifParams`, `StaffIdParams`)
  - list query: `List<Resources>Query` (`ListCustomersQuery`, `ListCallSessionsQuery`, `ListStaffQuery`)
  - body: `<Verb><Thing>Body` (`StartCallBody`, `VerifyCallerBody`, `CreateStaffBody`)
  - response: `<Thing>Response` type + `to<Thing>Response()` mapper. Every response goes through one, so DTOs control what leaves the API (camelCase, never `PASSWORD_HASH` or internal columns).
- Use-case inputs are plain types (`CreateStaffInput`), never zod schemas. The controller passes the validated body (`useCases.createStaff(body)`) and TypeScript checks it still fits the input.

### Validation (two layers)

1. **Controller (zod):** `validateRequest(req, { params, query, body })` checks shape, types and lengths, coerces strings (`z.coerce.number()` for params and query), normalizes (`trim`, `toLowerCase`), applies defaults and strips unknown keys, and returns typed values (no casts). Any failure is one `400 VALIDATION_ERROR` whose `details` list `{ in, path, message }` for every issue. Policies run before the controller, so anonymous requests get 401, not 400.
2. **Entity:** the real invariants (`requiredText`, `Cif.of`, status transitions), throwing `DomainError` (→ 409). They hold for every caller, HTTP or not. Keep zod limits equal to the entity/DB limits.

### Transactions

| Use case called by | Shape | Transaction |
| --- | --- | --- |
| A controller, writes | `createStaff(input)`, `startCall(input)` | the use case opens it: `return transaction(async (tx) => { … })` |
| A controller, reads | `listCustomers(params)`, `getCall({ uuid })` | none: repository read side, one pooled connection |
| Another use case, inside its transaction | `upsertCustomer(tx, input)` | joins the caller's `tx` (injected as a dependency, like the reference's `postOrder(…, getPromoCodeDetails)`) |

- Repository write functions take `tx` as their first argument; use cases get `tx` only from `transaction(...)`.
- Slow work that needs no database (BCrypt hashing, core banking calls) runs before or between transactions, never inside one.
- Never call `transaction`/`withTransaction` in controllers or routes.
- **Core banking runs outside the DB transaction** (spec §10). `verifyCaller`, `checkTransactions`, `listCallerCards` and `blockCard` check in one transaction (`readCall`), call core banking, then record the result in a second one (`changeCall`).

## Implementation status

Update this table whenever a piece is written.

| Area | Status |
| --- | --- |
| Frameworks & drivers: `index.ts`, `app.ts`, `config.ts`, `database.ts`, `schema-version.ts`; routes glue (`make-callback`, `make-stream-callback`, `error-handler`, `response`); `controllers/http.ts`; `shared/` | ✅ Done, tested (`tests/app.test.ts`, `tests/shared/`) |
| Database migrations (`db/migrations/V1..V12`), CLI (`db:migrate`, `db:status`, `db:run`, `db:reset`, `db:seed-dev-staff`), local `coturn` (`turn:up`), local RustFS (`storage:up`/`storage:down`) | ✅ Done, tested (`tests/scripts/`) + V1..V11 verified on Oracle (V12 not yet applied); RustFS 1.0.7 health check, bucket init and gateway round trip verified on the local container |
| Auth & RBAC: HS256 staff/guest/call tokens + opaque rotating staff refresh tokens with reuse theft detection (`shared/tokens.ts`, `staff-refresh-tokens.repo.ts`), Wondr RS256 JWKS (`gateways/wondr-auth/`), `policies/policies.ts`, `policies/rate-limit.ts`, `/api/auth/staff/{login,refresh,logout,me}`, `/api/guest/session` | ✅ Done, tested (`tests/routes/rbac.test.ts` — full route × actor matrix, `tests/routes/auth.routes.test.ts`, `tests/use-cases/auth.use-cases.test.ts`, `tests/gateways/wondr-auth/`) |
| Entities & Repositories: `CallSession`, `Customer`, `Staff` (`SUPERVISOR`, `WRAP_UP`, `AGENT_STATUS_LOG`), `RecordingConsent`, `Ticket` (+ `TICKET_EVENT`), `DashboardRepository` | ✅ Done, tested (`tests/entities/`) + SQL/EXPLAIN PLAN verified on Oracle |
| Gateways: Core Banking (`HttpCoreBankingClient`), Media Server (`HttpMediaServerClient`, incl. recording arm/stop), Wondr Auth (`JwksWondrTokenVerifier`), Recording storage (`s3-recording-storage.ts` + `recording-cipher.ts`, AES-256-GCM `WREC1`, multi-key rotation) | ✅ Done, tested (`tests/gateways/`, `tests/gateways/recording-storage/`, `tests/config.recording.test.ts`) |
| Dedicated SFU (`sfu/`): `mediasoup` multi-worker server, control API, idle room cleanup; consent-armed recording (`sfu/recording/`: per-leg Ogg Opus, ffmpeg merge in `SFU_RECORDING_CHANNELS` layout (`stereo` default, `mono`, `blend`), delivery outbox with 24 h retries) | ✅ Done, tested (`tests/sfu/sfu.test.ts`, `tests/sfu/recording/`) + real Chromium audio proofs `tests/sfu/audio.test.ts` (incl. armed mid-call + renewed producer → stereo Ogg Opus, both channels non-silent) |
| Realtime Signaling (`src/signaling/`, `realtime.use-cases.ts`, `consent.use-cases.ts`): Socket.IO `/ws/signaling`, TURN HMAC credentials, Button-1 consent, 4-case reconnect matrix, agent presence | ✅ Done, tested (`tests/signaling/`, `tests/routes/realtime.routes.test.ts`) + real Chromium Direct & TURN-relay E2E verified. Docs: [`docs/realtime-api.md`](docs/realtime-api.md) |
| Mini-Tickets (`ticket.use-cases.ts`, `/api/tickets`, `/api/me/tickets`, `/api/guest/tickets/lookup`, `/api/calls/:uuid/callback`) | ✅ Done, tested (`tests/entities/ticket.entity.test.ts`, `tests/use-cases/ticket.use-cases.test.ts`, `tests/routes/ticket.routes.test.ts`) |
| Supervisor Dashboard (`dashboard.use-cases.ts`, `dashboard-stream.ts`, `/api/dashboard/stream` SSE, `/snapshot`, `/callbacks`) | ✅ Done, tested (`tests/use-cases/dashboard*.test.ts`, `tests/routes/dashboard.routes.test.ts`) |
| `core-sim/` | ✅ Done, tested (`tests/core-sim/core-sim.test.ts`; `/health`, `/mb/**`, `/wondr/auth/**`, `/wondr/.well-known/jwks.json`) |
| Call recording, data (V6 migration `RECORDING_ACCESS` + retention columns, `CallRecording` entity, `call-recordings.repo.ts`, `RECORDING_STARTED`/`STOPPED` events on `CallSession`) | ✅ Done, tested (`tests/entities/call-recording.entity.test.ts`) + SQL verified on Oracle |
| Call recording, use cases + signaling (`recording.use-cases.ts`: consent post-commit arming, SFU ingest/failure webhooks, QA list/detail/access, audited playback, re-arm + retention sweeps; `recording_state` to CALLER & AGENT) | ✅ Done, tested (`tests/use-cases/recording.use-cases.test.ts`, `tests/signaling/`) |
| Call recording, HTTP (`recording.controller.ts`, `/api/recordings`, `/api/calls/:uuid/recording*`, `/internal/sfu/recordings/**`, `requireSfu`, `requireRecordingToken`, `make-binary-callback.ts` Range) | ✅ Done, tested (`tests/routes/recording.routes.test.ts`, `tests/routes/internal.routes.test.ts`, `tests/routes/rbac.test.ts`). Docs: [`docs/api-contract.md`](docs/api-contract.md) §4.11, `docs/openapi.yaml` |
| Call recording, end to end + ops (`bun run e2e:recording` on throwaway Oracle + RustFS + SFU + Chromium; mock REC badge + Recordings tab; Postman "Recordings (QA)" folder) | ✅ Done, verified (66/66 e2e checks). Setup & operations guide: [`docs/rustfs-setup.md`](docs/rustfs-setup.md) |
|Hold call + client-side hold music (V8 `held_at`, `HOLD_STARTED`/`HOLD_ENDED`, SFU room hold, `hold_state` + `hold_reminder` signaling, dashboard `onHold`, mock UI)|✅ Done, tested (`tests/entities/call-session.entity.test.ts`, `tests/sfu/sfu.test.ts`, `tests/sfu/audio.test.ts`, `tests/use-cases/call.use-cases.test.ts`, `tests/signaling/`, `tests/routes/`)|
|Caller location (V9 `location_*` columns on `CALL_SESSION`, `POST /api/calls/:uuid/location`, `LOCATION_SHARED` without coordinates, `caller_location` to the AGENT only, the last position is kept on the call after it ends; mock "Bagikan lokasi" + Leaflet map)|✅ Done, tested (`tests/entities/call-session.entity.test.ts`, `tests/use-cases/call.use-cases.test.ts`, `tests/routes/`, `tests/signaling/`, `tests/mock/`) + verified in a browser on Oracle|
|Transaction check for guests (V11 `CB_TRANSACTION` + `transactions_viewed_at`/`transactions_confirmed_at` on `CALL_SESSION`, `POST /api/calls/:uuid/transaction-check` and `/transaction-check/decision`, `transactionCheckPassed` on the staff call, core-sim `POST /mb/customers/:cif/transactions/lookup`; mock three-step panel). Sample data: `db/08-transactions.sql`. FE guide: [`docs/fe-transaction-check.md`](docs/fe-transaction-check.md)|✅ Done, tested (`tests/entities/call-session.entity.test.ts`, `tests/use-cases/call.use-cases.test.ts`, `tests/routes/`, `tests/core-sim/`, `tests/mock/verification-steps.test.ts`) + verified in a browser on Oracle|
|Performance reports (`performance.use-cases.ts`, `GET /api/dashboard/performance` for SUPERVISOR/ADMIN, `GET /api/staff/me/performance` for AGENT; only `ENDED` calls by `answered_at`, a cancelled ticket does not count as a ticket)|✅ Done, tested (`tests/use-cases/performance.use-cases.test.ts`, `tests/repositories/performance.repo.test.ts`, `tests/routes/performance.routes.test.ts`) + SQL verified on Oracle|
|Call reason `FAILED_TRANSACTION` ("Gagal Transaksi", V12): queue priority like `BLOCK_CARD`/`FRAUD_REPORT` (`PRIORITY_CALL_REASONS`), pre-fills ticket category `TRANSACTION_DISPUTE`; mock buttons|✅ Done, tested (`tests/entities/`, `tests/use-cases/`, `tests/repositories/`); V12 not yet applied to Oracle|
| Phase 2+: `CallFeedback`, `CallQuality`, reports, Redis, Kafka | ⬜ Out of scope for Phase 1.5 (tables created by V2/V3 migrations) |

## Business rules (entities)

- **Entities own their invariants.** State changes only through entity methods, never by setting fields from a use case. Methods throw domain errors when a rule is broken. `CallSession` methods: `startAuthenticated`/`startGuest` (create), `restore` (repository only), `ring`, `reject`, `ringTimeout`, `markMissed`, `answer`, `cancelByCaller`, `endByCaller`, `endByAgent`, `markFailed`, `updateNotes`, `assertCanVerify` + `recordVerificationSuccess`/`recordVerificationFailure`, `assertCanCheckTransactions` + `recordTransactionsViewed`/`recordTransactionLookupFailure`/`recordTransactionDecision` (guests, before card and fraud actions), `assertCanPerform` + `recordCardBlocked`/`recordFraudReported`, `assertCanCreateStaffTicket` (an answered call needs a `LOGGED_IN`/`VERIFIED` caller before staff write a ticket, so it always has a `CUSTOMER_ID`). Use the `assertCan…` methods **before** calling core banking.
- **`CallSession` covers `CALL_SESSION` + `CALL_EVENT`.** Each state change records a domain event; `callSessionRepository.save(tx, call)` writes the session and its new events as `CALL_EVENT` rows **in the same transaction** (spec rule #14). Never add a separate call-event repository or use case. Same for `Staff` + its `AGENT` profile: `staffRepository.save(tx, staff)` writes both rows.
- **`Staff` rules:** `register` lowercases the email (ck_staff_user_email); only an `AGENT` gets an `AGENT` row, starting `OFFLINE` (spec rule #10); its `employeeCode` (`AGT-000001`) is generated by the database (V10 column DEFAULT) and never changes (only the dev-only `db:reset --keep-calls` renumbers it); the role never changes (calls reference the `AGENT` row). Passwords are stored only as a BCrypt hash (`shared/password.ts`, injected as `passwordHasher`); the hash never leaves the backend (`StaffSummary` has none).
- **Invariants in `CallSession`:** transitions from spec §7; agent required from `RINGING` onward; final statuses need `ended_at`/`ended_by`; max 3 failed verifications (the three questions and the transaction check together), then `FAILED`; card and fraud actions only when `LOGGED_IN`, or `VERIFIED` with the transactions confirmed (`TransactionCheckRequired` otherwise, whatever the call reason; tickets need only `VERIFIED`); a verified guest gets protective actions only (spec rule #9).
- **Rules that span two entities go in the use case**, e.g. Phase 2 feedback: load the `CallSession` (must be `ENDED`, caller must match), then create `CallFeedback`.
- **Value objects** are immutable and validate themselves (`Cif.of(...)`, `CallUuid.of(...)`). Their values must match the DB CHECK constraints exactly. They live in the entity file.
- **Reference other entities by id** (`CallSession.agentId`, not an `Agent` object).
- **One `*.repo.ts` per entity**, loading and saving the whole entity. Screens' lists use the read-side functions (`list`, `findSummaryBy…`) instead of loading entities.
- **Time is passed in** (`now: Date`) to entity methods; use cases get it from their injected `clock`.
- **Concurrency:** `save()` updates conditionally (`WHERE id = :id AND status = :statusWhenLoaded`). Zero rows updated → 409 conflict.
- **Dispatch** (planned) changes `CallSession` (→ `RINGING`) and the agent (→ `BUSY`) in one transaction: one use case using both `callSessionRepository` and `staffRepository` with the same `tx`.

## Other rules

- **Time zone:** all `TIMESTAMP` columns hold **UTC** (seed data uses `SYS_EXTRACT_UTC`). `initPool` sets `process.env.TZ = "UTC"` before connecting so JS `Date`s are stored and read as UTC; don't remove it, and don't build `Date`s from local time.
- **Core banking is a separate bounded context.** Use cases reach it only through the `CoreBankingClient` interface. Only `core-sim/` touches `CB_*` tables.
- **Errors:** entities throw `DomainError` subclasses (→ 409); use cases, controllers, policies and gateways throw `AppError` from `shared/app-error.ts` (status from its code; wrap the underlying error as `{ cause }`). Never send error bodies yourself: `routes/error-handler.ts` maps `AppError`, `DomainError`, `ORA-00001` (→ 409) and body-parser errors to the standard error body. Stack traces, causes and ORA messages never reach `error`; they are logged for 5xx and shown only as `server_message` when `NODE_ENV` is `development` or `staging`.
- **Responses:** controllers return `ok(body)`/`created(body)`; `make-callback.ts` sends `{ success: true, data, server_time }`. Errors: `{ success: false, error: { code, message, details? }, server_time, server_message? }`. `server_time` is ISO-8601 UTC.
- **Wiring:** `src/index.ts` is the only place that starts the pool and listens. Startup fails fast if env is invalid or Oracle rejects the login. Routes that expose personal data must sit behind a staff policy.
- **Config:** read env only in `config.ts`; only `index.ts` files (wiring) and `src/index.ts` import `config`. Add every new variable to `.env.example`. No hardcoded ports, origins or secrets.
- **Security:** never store or log card numbers, CVV, PIN, birth date or mother's maiden name. The same goes for account numbers and transactions: the agent sees them once (`no-store`), and CS keeps only when they were viewed and confirmed, plus `via=…;count=…` in `CALL_EVENT`. Guests call without a form: only `device_id` is required, `guest_name` and `guest_phone` are optional. That input is not an identity until the call is `VERIFIED`.
- **Testing:**
  - Entities: unit tests, no DB (construct, call the method, assert state and events) → `tests/entities/`.
  - Use cases: build with `make<Domain>UseCases({ ...fakes, transaction: (fn) => fn(fakeTx), clock: () => T0 })` → `tests/use-cases/<domain>.use-cases.test.ts`. Shared fakes in `tests/fakes/`.
  - Controllers + routes: HTTP tests with `createApp({ corsOrigins: [], nodeEnv: "test", routes: Router().use("/api/x", makeXRoutes({ controller: makeXController(fakeUseCases), … })) })` → `tests/routes/`.
  - Repository SQL: checked against the local Oracle (`.env` has the `CS_APP` login) with throwaway scripts that write inside a transaction and **roll back**; never leave test rows behind.

## Adding a new use case

1. **Entity** (`entities/<name>.entity.ts`): add or extend the method that enforces the rule, plus its event and errors. Unit-test it.
2. **Repository** (`repositories/<entities>.repo.ts`): add the function to the interface and to `make…Repository` if you need a new query.
3. **Use case** (`use-cases/<domain>.use-cases.ts`): add the method (with JSDoc) to `<Domain>UseCases`, implement it in `make<Domain>UseCases` (transaction → load → entity method → save), add any new dependency to `<Domain>UseCaseDeps` and pass it in `use-cases/index.ts`. Test it with fakes.
4. **Controller**: request schema + response mapper in `<area>.dto.ts`; add a handler with the same name in `<area>.controller.ts`.
5. **Route**: `router.<method>("/path", policy, makeCallback(controller.xxx))` in `routes/<area>.routes.ts`. New area? Mount it in `routes/index.ts`.
6. New env vars go in `config.ts` and `.env.example`. Run `bun run typecheck` and `bun test`.
