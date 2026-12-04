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
- **WebSockets (realtime signaling) are not decided yet.** Express has no built-in WebSocket server; Bun's built-in one needs `Bun.serve()`. Options: `ws`/socket.io on the Express server, or a separate `Bun.serve` WebSocket server. Ask the user before building realtime signaling.
- Prefer `Bun.file` over `node:fs`'s readFile/writeFile
- Bun.$`ls` instead of execa.

## Commands

| Command | What it does |
| --- | --- |
| `bun run dev` | Start with watch mode (`src/index.ts`); needs `.env` (copy `.env.example`) and a running Oracle |
| `bun run start` | Start without watch |
| `bun test` | All tests (`tests/**`, mirrors `src/`); no test needs a DB or `.env` |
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
├── index.ts                     # [5] entry: setupLogger, initPool, createApp({ routes }), listen, graceful shutdown
├── app.ts                       # [5] createApp: cors → json → /health → routes → 404 → error handler. No listen(). Refuses production (temporary auth)
├── config.ts                    # [5] reads + validates ALL env vars once; typed `config`. Nothing else reads process.env
├── database.ts                  # [5] initPool (forces TZ=UTC), closePool, query(sql, binds, opts, conn?), withTransaction, likeEscape
├── entities/                    # [1] business rules, no framework, no DB
│   ├── aggregate-root.ts, domain-error.ts
│   ├── call-session.entity.ts   # CallSession + value objects (CallUuid, CallReason, CallStatus…) + status machine (spec §7) + CallSessionSummary/toCallSessionSummary
│   ├── call-session.events.ts   # CallEvent (1 event = 1 CALL_EVENT row), Actor, CallEventView
│   ├── call.errors.ts           # InvalidCallInput, InvalidCallTransition, AgentNotAssigned, CallNotOngoing, Verification…, CallerNotVerified
│   ├── customer.entity.ts       # Customer + Cif value object + CustomerSummary/toCustomerSummary
│   ├── customer.errors.ts       # InvalidCustomerInput, DuplicateCustomer
│   ├── staff.entity.ts          # Staff (STAFF_USER + AGENT profile; roles, availabilities) + StaffSummary/toStaffSummary
│   └── staff.errors.ts          # InvalidStaffInput, DuplicateStaff
├── repositories/                # [1b] Oracle. One file per entity (= its tables)
│   ├── types.ts                 # Tx (open transaction), Transaction (runner), Query
│   ├── call-sessions.repo.ts    # interface CallSessionRepository + makeCallSessionRepository({ query }): CALL_SESSION + CALL_EVENT
│   ├── customers.repo.ts        # interface CustomerRepository + makeCustomerRepository({ query }): CUSTOMER
│   ├── staff.repo.ts            # interface StaffRepository + makeStaffRepository({ query }): STAFF_USER + AGENT
│   └── index.ts                 # callSessionRepository, customerRepository, staffRepository, transaction (= withTransaction)
├── gateways/
│   └── core-banking/
│       ├── core-banking.client.ts       # interface CoreBankingClient { verifyCustomer, listCards, blockCard } + types (spec §9)
│       ├── http-core-banking.client.ts  # HttpCoreBankingClient: /mb/** over fetch, zod-validated responses, X-API-Key
│       └── index.ts                     # coreBanking = new HttpCoreBankingClient(config.coreBanking)
├── use-cases/                   # [2] one file per domain, one method per use case
│   ├── call.use-cases.ts        # types (CallerIdentity, CallerCallInput, AgentCallInput, VerificationAnswers, QueuePosition, VerificationOutcome, CardBlocked),
│   │                            #   interface CallUseCases + makeCallUseCases(deps):
│   │                            #   caller: startCall, getQueuePosition, cancelCall, hangUpCall
│   │                            #   agent: answerCall, rejectCall, endCall, updateCallNotes, verifyCaller, listCallerCards, blockCard, reportFraud
│   │                            #   staff reads: listCalls, getCall, listCallEvents
│   ├── customer.use-cases.ts    # upsertCustomer (takes the caller's tx; used by calls), listCustomers, getCustomer
│   ├── staff.use-cases.ts       # createStaff (hashes the password outside the transaction), listStaff, getStaff
│   └── index.ts                 # callUseCases, customerUseCases, staffUseCases (calls get customerUseCases.upsertCustomer injected)
├── controllers/                 # [3] no Express
│   ├── http.ts                  # HttpRequest, HttpResponse, Controller, ok()/created(), validateRequest(), staffIdOf(), callerOf()
│   ├── call.dto.ts, customer.dto.ts, staff.dto.ts         # zod request schemas + to…Response mappers
│   ├── call.controller.ts, customer.controller.ts, staff.controller.ts   # make…Controller(useCases): one handler per use case, same name
│   └── index.ts                 # callController, customerController, staffController
├── policies/                    # [4] auth middleware: sets req.staffId / req.caller or answers 401
│   ├── express.d.ts             # adds staffId?, caller? to Express Request
│   ├── dev-auth.ts              # TEMPORARY devStaffAuth (X-Dev-Staff-Id), devCallerAuth (X-Dev-Caller JSON)
│   └── no-auth-yet.ts           # TEMPORARY open guard for /api/customers
├── routes/                      # [4]
│   ├── call.routes.ts, customer.routes.ts, staff.routes.ts   # make…Routes({ controller, policies }): Router
│   ├── make-callback.ts         # req → HttpRequest → controller → success envelope; errors → next(err)
│   ├── error-handler.ts         # notFoundHandler, createErrorHandler: the ONLY sender of error bodies
│   ├── response.ts              # envelope types, serverTime, sendSuccess
│   └── index.ts                 # `routes`: /api/customers (noAuthYet), /api/calls and /api/staff (dev policies)
└── shared/                      # app-error.ts (AppError + notFound()/conflict()…), logger.ts, page.ts (Page<T>, PageParams), password.ts (PasswordHasher, BCrypt)
core-sim/                        # simulated Wondr Core Service (/wondr/auth/**, /mb/**)
tests/                           # mirrors src/: entities/, use-cases/ (fakes, no DB), routes/ (HTTP via createApp), gateways/, fakes/, app.test.ts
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
- **Core banking runs outside the DB transaction** (spec §10). `verifyCaller`, `listCallerCards` and `blockCard` check in one transaction (`readCall`), call core banking, then record the result in a second one (`changeCall`).

## Implementation status

Update this table whenever a piece is written.

| Area | Status |
| --- | --- |
| Frameworks & drivers: `index.ts`, `app.ts`, `config.ts`, `database.ts`; routes glue (`make-callback`, `error-handler`, `response`); `controllers/http.ts`; `shared/` | ✅ Done, tested (`tests/app.test.ts`) |
| Entities: `CallSession` (+ events, errors), `Customer`, `Staff` | ✅ Done. Tested: `tests/entities/` |
| Repositories: `call-sessions.repo.ts`, `customers.repo.ts`, `staff.repo.ts` | ✅ Done; SQL verified against local Oracle (rolled back) |
| Gateway: core banking (`HttpCoreBankingClient`) | ✅ Done, tested with a fake fetch (`tests/gateways/core-banking/`) |
| Use cases: `call.use-cases.ts` (15), `customer.use-cases.ts` (`upsertCustomer`, `listCustomers`, `getCustomer`) | ✅ Done. Tested with fakes: `tests/use-cases/` |
| Controllers + routes: `/api/calls`, `/api/customers`, `/api/staff` | ✅ Done, mounted. Tested: `tests/routes/`. **TEMPORARY auth:** `/api/customers` uses `noAuthYet` (no auth!), `/api/calls` and `/api/staff` use `devStaffAuth`/`devCallerAuth` (trusts headers); `createApp` refuses production. When staff auth exists, add `policies/require-staff.ts` (+ ADMIN check for `/api/staff`, wondr/guest token policy), swap them in `routes/index.ts`, delete `no-auth-yet.ts`, `dev-auth.ts` and the production check |
| Staff: `createStaff`, `listStaff`, `getStaff`, `POST/GET /api/staff`, `GET /api/staff/:id` | ✅ Done, mounted. Tested: `tests/entities/staff.entity.test.ts`, `tests/use-cases/staff.use-cases.test.ts`, `tests/routes/staff.routes.test.ts`. **TEMPORARY:** guarded by `devStaffAuth` (any staff id, no ADMIN check). Missing: login (JWT, `last_login_at`), update/deactivate, agent availability changes (`AVAILABLE`/`AWAY`/`OFFLINE`, `BUSY` by dispatch) |
| Calls, still missing | dispatch (QUEUED → RINGING, needs staff: `dispatchNextCall` in `call.use-cases.ts`, with `staffRepository` injected), ring-timeout/missed schedulers, agent BUSY/AVAILABLE (rule #15), guest token (`POST /api/guest/session`) |
| Reporting (dashboard, read-only `CS_LAP_*` views), realtime (TURN credentials, signaling) | ⬜ Not started: `repositories/reports.repo.ts` + `use-cases/reporting.use-cases.ts`; `use-cases/realtime.use-cases.ts` |
| `core-sim/` | ⬜ Empty |
| `shared/jwt.ts`, `policies/rate-limit.ts` | ⬜ With staff auth |
| Phase 2: `CallFeedback`, `CallQuality`, `CallRecording` | ⬜ Not started (spec §5, `V2__phase2.sql`): new entities, `*.repo.ts`, methods in `call.use-cases.ts` (split into `call-feedback.use-cases.ts` etc. only if the file gets hard to read) |

## Business rules (entities)

- **Entities own their invariants.** State changes only through entity methods, never by setting fields from a use case. Methods throw domain errors when a rule is broken. `CallSession` methods: `startAuthenticated`/`startGuest` (create), `restore` (repository only), `ring`, `reject`, `ringTimeout`, `markMissed`, `answer`, `cancelByCaller`, `endByCaller`, `endByAgent`, `markFailed`, `updateNotes`, `assertCanVerify` + `recordVerificationSuccess`/`recordVerificationFailure`, `assertCanPerform` + `recordCardBlocked`/`recordFraudReported`. Use the `assertCan…` methods **before** calling core banking.
- **`CallSession` covers `CALL_SESSION` + `CALL_EVENT`.** Each state change records a domain event; `callSessionRepository.save(tx, call)` writes the session and its new events as `CALL_EVENT` rows **in the same transaction** (spec rule #14). Never add a separate call-event repository or use case. Same for `Staff` + its `AGENT` profile: `staffRepository.save(tx, staff)` writes both rows.
- **`Staff` rules:** `register` lowercases the email (ck_staff_user_email); an `AGENT` must have an `employeeCode` and gets an `AGENT` row starting `OFFLINE`, an `ADMIN` must not (spec rule #10); the role never changes (calls reference the `AGENT` row). Passwords are stored only as a BCrypt hash (`shared/password.ts`, injected as `passwordHasher`); the hash never leaves the backend (`StaffSummary` has none).
- **Invariants in `CallSession`:** transitions from spec §7; agent required from `RINGING` onward; final statuses need `ended_at`/`ended_by`; max 3 failed verifications, then `FAILED`; card actions only when `LOGGED_IN` or `VERIFIED`; a verified guest gets protective actions only (spec rule #9).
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
- **Security:** never store or log card numbers, CVV, PIN, birth date or mother's maiden name. Guest input (`guest_name`, `guest_phone`, `device_id`) is not an identity until the call is `VERIFIED`.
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
