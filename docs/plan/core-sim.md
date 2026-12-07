# Implementation Plan: Wondr Core Simulator (`core-sim/`)

## 1. Context & Goals

`core-sim/` implements the simulated **Wondr Core Service** (`db/docs/db-spec.md` §1, §6, §9, §10, §17) as a standalone Express 5 + Bun HTTP server on port `4000`, backed by the seeded `CB_*` tables in Oracle (`CB_CUSTOMER`, `CB_ACCOUNT`, `CB_CARD`, `CB_REFRESH_TOKEN`).

It serves two API surfaces defined in `db/docs/db-spec.md` §9:

1. **Core Banking internal API (`/mb/**`)** — called by the CS backend (`src/gateways/core-banking/http-core-banking.client.ts`) outside CS database transactions to verify guest callers, list a customer's cards across accounts, and block cards with CIF ownership enforcement.
2. **Wondr Auth API (`/wondr/auth/**` + `/wondr/.well-known/jwks.json`)** — called by the Wondr mobile app / Postman to authenticate customers, issue RS256 access tokens (`15m`) + rotating SHA-256 refresh tokens (`30d`) with reuse theft detection, revoke sessions on logout, and publish the public JWKS for token verification.

```mermaid
flowchart LR
  App[Wondr App / Postman] -->|/wondr/auth/**| Core[core-sim :4000]
  CS[CS Backend :3000\nHttpCoreBankingClient] -->|X-API-Key\n/mb/**| Core
  CS -.->|GET /wondr/.well-known/jwks.json| Core
  CS -->|default pool| DB1[(Oracle CS_APP\nSTAFF_USER / AGENT /\nCUSTOMER / CALL_*)]
  Core -->|poolAlias: core-sim| DB2[(Oracle CS_APP\nCB_CUSTOMER / CB_ACCOUNT /\nCB_CARD / CB_REFRESH_TOKEN)]
```

### Architectural Invariants

- **Strict bounded-context isolation (`CLAUDE.md`):**
  - `core-sim/` imports **nothing** from `src/`.
  - `src/` imports **nothing** from `core-sim/` and never queries `CB_*` tables; all communication happens over HTTP via `CoreBankingClient` (`HttpCoreBankingClient`) and JWKS HTTP fetch.
- **Zero new npm dependencies:** Uses already-installed `express`, `cors`, `oracledb`, `zod`, plus native `Bun.password` and `node:crypto` (`generateKeyPairSync`, `createPrivateKey`, `createPublicKey`, `createSign`, `createVerify`, `createHash`, `randomBytes`, `timingSafeEqual`).
- **Separate Oracle pool alias (`"core-sim"`):** `core-sim/index.ts` creates its pool with `poolAlias: "core-sim"` after setting `process.env.TZ = "UTC"`, avoiding collisions with `src/database.ts`'s default pool if both are loaded in an integration script.
- **Flat, minimal structure:** `core-sim/` is a simulator, not a second multi-folder enterprise app. Five focused files with one `CoreStore` interface seam allow full HTTP + unit testing in `bun test` without Oracle or `.env`.
- **Security & privacy (`db/docs/db-spec.md` §9, §17):**
  - Never return `birth_date`, `mother_maiden_name`, `password_hash`, or unmasked `account_number` in any HTTP response.
  - Never log request or response bodies (they carry verification answers, passwords, and tokens); log only HTTP method, path, and status code.

---

## 2. Scope Decisions

- **Endpoints included:** Full Wondr Core Service (`/mb/**` + `/wondr/auth/**` + `/wondr/.well-known/jwks.json` + `/health`).
- **Seeded placeholder password handling (`db/02-seed.sql`):**
  - `db/02-seed.sql` populates `CB_CUSTOMER.password_hash` with `'HASH-SIMULASI-BUKAN-PASSWORD'` for seeded Wondr users (`SIM-CIF-01`, `SIM-CIF-03`, `SIM-CIF-04`, `SIM-CIF-B0001..B0546`) and `NULL` for non-Wondr customers (`SIM-CIF-02`).
  - `core-sim` verifies real BCrypt hashes via `Bun.password.verify(plain, hash)`, and accepts `CORE_SIM_DEV_PASSWORD` (default `"password123"`) via constant-time digest comparison **only** when `password_hash === "HASH-SIMULASI-BUKAN-PASSWORD"`. Customers with `password_hash === null` or `wondr_user_id === null` (`SIM-CIF-02`) always fail login with `401`.

---

## 3. File Layout

```text
core-sim/
├── config.ts        # Zod env schema + typed CoreSimConfig (only file in core-sim reading process.env)
├── crypto.ts        # RS256 keypair/PEM loader, JWKS builder, JWT signer, SHA-256 hex, token generator, password verifier, account masker
├── store.ts         # interface CoreStore + makeOracleCoreStore(pool): all SQL over CB_CUSTOMER, CB_ACCOUNT, CB_CARD, CB_REFRESH_TOKEN
├── app.ts           # createCoreSimApp({ store, signer, apiKey, devPassword, corsOrigins, clock }): Express 5 app (no listen)
└── index.ts         # Entry: TZ=UTC, oracledb pool (poolAlias: "core-sim"), createCoreSimApp, listen(4000), SIGINT/SIGTERM shutdown
tests/
└── core-sim/
    └── core-sim.test.ts   # In-memory FakeCoreStore + real createCoreSimApp + real HttpCoreBankingClient + JWKS RS256 verification
```

Files modified outside `core-sim/` and `tests/core-sim/`:

- `.env.example` — document `CORE_SIM_*` variables.
- `package.json` — add `dev:core`, `start:core`, and `dev:all` scripts.
- `postman/wondr-call-cs.postman_collection.json` — add `coreBaseUrl` variable and `Wondr Core Simulator (core-sim)` folder covering `/mb/**` and `/wondr/auth/**`.
- `CLAUDE.md` — update `core-sim/` row in Implementation status table.

---

## 4. Database Schema & Seed Anchors (`db/01-ddl.sql`, `db/02-seed.sql`, `db/05-laporan.sql`)

All SQL in `core-sim/store.ts` must respect every Oracle column type, constraint, and validation view:

| Table | Key Columns & Types | Constraints to Respect | Seeded Test Anchors |
| --- | --- | --- | --- |
| `CB_CUSTOMER` | `id NUMBER(19)`, `cif_number VARCHAR2(20)`, `wondr_user_id VARCHAR2(64)`, `full_name VARCHAR2(100)`, `phone VARCHAR2(20)`, `birth_date DATE`, `mother_maiden_name VARCHAR2(100)`, `password_hash VARCHAR2(100)`, `is_active NUMBER(1)` | `uq_cb_customer_cif_number`, `uq_cb_customer_wondr_user_id`, `uq_cb_customer_phone`, `ck_cb_customer_is_active` (`0, 1`), `ck_cb_customer_password` (`wondr_user_id IS NULL OR password_hash IS NOT NULL`) | `SIM-CIF-01` (`080000000001`, `1993-04-12`, `Ibu Simulasi 1`, `SIM-USER-01`); `SIM-CIF-02` (`080000000002`, `1994-04-12`, `Ibu Simulasi 2`, `wondr_user_id = NULL`); `SIM-CIF-04` (no accounts) |
| `CB_ACCOUNT` | `id NUMBER(19)`, `customer_id NUMBER(19)`, `account_number VARCHAR2(20)`, `account_type VARCHAR2(20)`, `status VARCHAR2(20)` | `uq_cb_account_account_number`, `fk_cb_account_customer_id` | `SIM-ACC-01` (`SIM-CIF-01`), `SIM-ACC-02` (`SIM-CIF-02`), `SIM-ACC-03` (`SIM-CIF-03`) |
| `CB_CARD` | `id NUMBER(19)`, `account_id NUMBER(19)`, `card_type VARCHAR2(20)`, `masked_number VARCHAR2(19)`, `last4 CHAR(4)`, `status VARCHAR2(20)`, `blocked_at TIMESTAMP`, `blocked_reason VARCHAR2(20)`, `block_ref VARCHAR2(30)`, `blocked_channel VARCHAR2(20)`, `blocked_by_ref VARCHAR2(50)`, `source_ref VARCHAR2(50)` | `uq_cb_card_block_ref`, `ck_cb_card_status` (`ACTIVE`, `BLOCKED`), `ck_cb_card_blocked_reason` (`LOST`, `STOLEN`, `FRAUD`, `OTHER`), `ck_cb_card_blocked_channel` (`CS_CALL`, `APP`), `ck_cb_card_blocked_fields` (when `BLOCKED`, `blocked_at`, `blocked_reason`, `block_ref`, `blocked_channel` all `NOT NULL`), `CS_CEK_VALIDASI` (when `ACTIVE`, `blocked_at` and `block_ref` `NULL`) | Card `0001` (`SIM-ACC-01`, `DEBIT`, `ACTIVE`), Card `0002` (`SIM-ACC-02`, `DEBIT`, `BLOCKED`, `SIM-BLOCK-02`), Card `0003` (`SIM-ACC-03`, `CREDIT`, `ACTIVE`) |
| `CB_REFRESH_TOKEN` | `id NUMBER(19)`, `customer_id NUMBER(19)`, `token_hash VARCHAR2(64)`, `device_id VARCHAR2(64)`, `expires_at TIMESTAMP`, `revoked_at TIMESTAMP`, `replaced_by NUMBER(19)`, `created_at TIMESTAMP` | `uq_cb_refresh_token_token_hash`, `fk_cb_refresh_token_replaced_by`, `ck_cb_refresh_token_replaced` (`replaced_by IS NULL OR revoked_at IS NOT NULL`) | `SIM-TOKEN-01B` (active, `SIM-DEVICE-01`), `SIM-TOKEN-01A` (revoked + `replaced_by -> 01B`), `SIM-TOKEN-03` (active), `SIM-TOKEN-04` (revoked) |

---

## 5. Detailed Design by Module

### Step 1: Configuration & Scripts (`core-sim/config.ts`, `.env.example`, `package.json`)

`core-sim/config.ts` validates environment variables once at startup with Zod:

| Env Var | Validation & Default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `enum(["development", "test", "staging", "production"]).default("development")` | Controls error detail logging; refuses `"production"` if `CORE_SIM_DEV_PASSWORD` fallback is enabled without an explicit override |
| `CORE_SIM_PORT` | `z.coerce.number().int().positive().default(4000)` | Matches `CORE_BANKING_URL=http://localhost:4000` in `src/config.ts` |
| `CORS_ORIGINS` | Comma-separated string, default `"http://localhost:3000"` | Browser/mobile WebView CORS origins |
| `DB_USER` | `z.string().min(1)` | Reuses `.env` Oracle credentials (`CS_APP`) |
| `DB_PASSWORD` | `z.string().min(1)` | Reuses `.env` Oracle password |
| `DB_CONNECT_STRING` | `z.string().min(1)` | Reuses `.env` Oracle connect string (`localhost:1521/FREEPDB1`) |
| `CORE_BANKING_API_KEY` | Optional (`""` treated as `undefined`) | Shared with CS backend; when set, `/mb/**` requires matching `X-API-Key` header |
| `CORE_SIM_DEV_PASSWORD` | `z.string().min(1).default("password123")` | Accepted only for rows whose `password_hash = 'HASH-SIMULASI-BUKAN-PASSWORD'` |
| `CORE_SIM_RSA_PRIVATE_KEY_PEM` | Optional PEM string (`\n` unescaped) | Optional persistent RS256 signing key across restarts; auto-generates 2048-bit RSA keypair when omitted |
| `CORE_SIM_JWT_ISSUER` | `z.string().min(1).default("http://localhost:4000/wondr")` | `iss` claim in Wondr access tokens |
| `CORE_SIM_JWT_AUDIENCE` | `z.string().min(1).default("wondr-cs")` | `aud` claim in Wondr access tokens |

`package.json` scripts to add:

```json
{
  "scripts": {
    "dev": "bun --watch src/index.ts",
    "dev:core": "bun --watch core-sim/index.ts",
    "dev:all": "trap 'kill 0' INT TERM; bun --watch core-sim/index.ts & bun --watch src/index.ts & wait",
    "start": "bun src/index.ts",
    "start:core": "bun core-sim/index.ts",
    "test": "bun test",
    "typecheck": "tsc --noEmit"
  }
}
```

### Step 2: Cryptography, Token Signing & Masking (`core-sim/crypto.ts`)

1. **RS256 Signer & JWKS (`makeJwtSigner`):**
   - Accepts `{ privateKeyPem?: string; issuer: string; audience: string; accessTtlSec?: number }` (default `accessTtlSec = 900`, i.e. 15 minutes per `db-spec.md` §9).
   - If `privateKeyPem` is provided, parses private key via `createPrivateKey(pem)` and derives public key via `createPublicKey(privateKey)`; otherwise calls `generateKeyPairSync("rsa", { modulusLength: 2048 })`.
   - Exports public JWK via `publicKey.export({ format: "jwk" })` and computes deterministic `kid = createHash("sha256").update(jwk.n + "." + jwk.e).digest("hex").slice(0, 16)`.
   - `jwks()` returns `{ keys: [{ kty: "RSA", use: "sig", alg: "RS256", kid, n: jwk.n, e: jwk.e }] }`.
   - `signAccessToken(claims, now)` builds header `{ alg: "RS256", typ: "JWT", kid }` and payload:
     ```ts
     {
       sub: claims.wondrUserId,
       cif: claims.cif,
       name: claims.fullName,
       phone: claims.phone,
       device_id: claims.deviceId,
       iss: issuer,
       aud: audience,
       iat: Math.floor(now.getTime() / 1000),
       exp: Math.floor(now.getTime() / 1000) + accessTtlSec,
     }
     ```
     Base64url-encodes `header.payload` and signs with `createSign("RSA-SHA256")`.

2. **Refresh Token & SHA-256 Hashing:**
   - `sha256Hex(raw: string): string` → `createHash("sha256").update(raw, "utf8").digest("hex")` (lowercase 64-char hex, matching `LOWER(RAWTOHEX(STANDARD_HASH('SIM-TOKEN-01B', 'SHA256')))` in `db/02-seed.sql`).
   - `generateRefreshToken(): string` → `randomBytes(32).toString("base64url")`.
   - Refresh token TTL constant: `REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000` (30 days per `db-spec.md` §9).

3. **Password Verification (`verifyCustomerPassword`):**
   - Constant `SEED_PASSWORD_PLACEHOLDER = "HASH-SIMULASI-BUKAN-PASSWORD"`.
   - If `passwordHash === null` → returns `false`.
   - If `passwordHash === SEED_PASSWORD_PLACEHOLDER`:
     - Compare `createHash("sha256").update(plain).digest()` and `createHash("sha256").update(devPassword).digest()` with `timingSafeEqual`.
   - Otherwise: `return Bun.password.verify(plain, passwordHash)` (catches malformed hash errors and returns `false`).

4. **Constant-Time API Key Comparison (`matchesApiKey`):**
   - Compares SHA-256 digests of expected vs provided `X-API-Key` header via `timingSafeEqual` so key length does not leak.

5. **Account Number Masking (`maskAccountNumber`):**
   - `accountNumber.length <= 4 ? accountNumber : "*".repeat(accountNumber.length - 4) + accountNumber.slice(-4)`.
   - Produces `"******C-01"` for `"SIM-ACC-01"` (10 chars) and `"******5678"` for `"1234567890"`, matching `db-spec.md` §9 (`mis. ******5678`).

6. **Block Reference Generator (`generateBlockRef`):**
   - `BLK-${YYYYMMDD}-${randomBytes(4).toString("hex").toUpperCase()}` (21 chars, fits `VARCHAR2(30)` and `uq_cb_card_block_ref`, matches `BLK-20261130-0001` format in `db-spec.md` §5).

### Step 3: Data Store & SQL (`core-sim/store.ts`)

Export `interface CoreStore` + domain record/result types + `makeOracleCoreStore(pool: oracledb.Pool): CoreStore`.

#### Store Interface

```ts
export type CoreVerifiedCustomer = {
  cif: string;
  wondrUserId: string | null;
  fullName: string;
  phone: string;
};

export type CoreCardRecord = {
  id: number;
  cardType: string;
  maskedNumber: string;
  status: string;
  accountNumber: string;
};

export type BlockCardOutcome =
  | { outcome: "BLOCKED"; blockRef: string; blockedAt: Date }
  | { outcome: "NOT_FOUND" }
  | { outcome: "FORBIDDEN" }
  | { outcome: "ALREADY_BLOCKED" };

export type CoreLoginCustomer = {
  id: number;
  cif: string;
  wondrUserId: string | null;
  fullName: string;
  phone: string;
  passwordHash: string | null;
  isActive: boolean;
};

export type RotateTokenOutcome =
  | { outcome: "ROTATED"; customer: CoreVerifiedCustomer & { wondrUserId: string } }
  | { outcome: "INVALID" }
  | { outcome: "REVOKED_REUSE" };

export interface CoreStore {
  ping(): Promise<Date>;

  // /mb/**
  verifyCustomer(input: { phone: string; birthDate: string; motherMaidenName: string }): Promise<CoreVerifiedCustomer | null>;
  listCardsByCif(cif: string): Promise<CoreCardRecord[] | null>; // null = CIF not found in CB_CUSTOMER
  blockCard(input: {
    cardId: number;
    cif: string;
    reason: "LOST" | "STOLEN" | "FRAUD" | "OTHER";
    blockedByRef: string;
    sourceRef: string;
    blockRef: string;
    now: Date;
  }): Promise<BlockCardOutcome>;

  // /wondr/auth/**
  findCustomerByPhone(phone: string): Promise<CoreLoginCustomer | null>;
  createRefreshToken(input: {
    customerId: number;
    tokenHash: string;
    deviceId: string;
    expiresAt: Date;
    now: Date;
  }): Promise<void>;
  rotateRefreshToken(input: {
    oldTokenHash: string;
    newTokenHash: string;
    deviceId: string;
    newExpiresAt: Date;
    now: Date;
  }): Promise<RotateTokenOutcome>;
  revokeRefreshToken(input: { tokenHash: string; now: Date }): Promise<boolean>;
}
```

#### Exact SQL Queries & Transaction Rules

1. **`verifyCustomer` (read-only, single pooled connection):**
   ```sql
   SELECT cif_number, wondr_user_id, full_name, phone
     FROM CB_CUSTOMER
    WHERE phone = :phone
      AND is_active = 1
      AND birth_date = TO_DATE(:birthDate, 'YYYY-MM-DD')
      AND LOWER(TRIM(mother_maiden_name)) = LOWER(TRIM(:motherMaidenName))
   ```
   - `TO_DATE(:birthDate, 'YYYY-MM-DD')` compares against Oracle `DATE` cleanly without timezone drift (`db/02-seed.sql` inserts `DATE '1993-04-12'` with `00:00:00` time component).
   - Case-insensitive trimmed comparison on `mother_maiden_name` avoids false negatives when an agent types `"ibu simulasi 1"` vs `"Ibu Simulasi 1"`.

2. **`listCardsByCif` (read-only, single pooled connection):**
   - Step A: `SELECT id FROM CB_CUSTOMER WHERE cif_number = :cif` → if 0 rows, return `null` (becomes `404` as expected by `HttpCoreBankingClient.listCards`).
   - Step B:
     ```sql
     SELECT cd.id, cd.card_type, cd.masked_number, cd.status, a.account_number
       FROM CB_ACCOUNT a
       JOIN CB_CARD cd ON cd.account_id = a.id
      WHERE a.customer_id = :customerId
      ORDER BY cd.id
     ```
   - Customers with 0 accounts/cards (such as `SIM-CIF-04`) return `[]` (`200 OK`).

3. **`blockCard` (transactional, `FOR UPDATE` row lock):**
   - Open connection (`autoCommit: false`), lock card + resolve owner CIF:
     ```sql
     SELECT cd.id, cd.status, c.cif_number
       FROM CB_CARD cd
       JOIN CB_ACCOUNT a ON a.id = cd.account_id
       JOIN CB_CUSTOMER c ON c.id = a.customer_id
      WHERE cd.id = :cardId
        FOR UPDATE OF cd.status
     ```
   - No row → rollback & return `{ outcome: "NOT_FOUND" }` (`404`).
   - `row.CIF_NUMBER !== input.cif` → rollback & return `{ outcome: "FORBIDDEN" }` (`403`, `db-spec.md` §9 & rule #8).
   - `row.STATUS === "BLOCKED"` → rollback & return `{ outcome: "ALREADY_BLOCKED" }` (`409`).
   - Otherwise update all required columns (`ck_cb_card_blocked_fields`):
     ```sql
     UPDATE CB_CARD
        SET status = 'BLOCKED',
            blocked_at = :now,
            blocked_reason = :reason,
            block_ref = :blockRef,
            blocked_channel = 'CS_CALL',
            blocked_by_ref = :blockedByRef,
            source_ref = :sourceRef
      WHERE id = :cardId
     ```
   - Commit and return `{ outcome: "BLOCKED", blockRef: input.blockRef, blockedAt: input.now }`.

4. **`findCustomerByPhone` & `createRefreshToken`:**
   - `SELECT id, cif_number, wondr_user_id, full_name, phone, password_hash, is_active FROM CB_CUSTOMER WHERE phone = :phone`.
   - `INSERT INTO CB_REFRESH_TOKEN (customer_id, token_hash, device_id, expires_at, created_at) VALUES (:customerId, :tokenHash, :deviceId, :expiresAt, :now)` with `autoCommit: true`.

5. **`rotateRefreshToken` (transactional, `FOR UPDATE` + reuse theft revocation per `db-spec.md` §6):**
   - Lock the refresh token row and join its customer:
     ```sql
     SELECT rt.id, rt.customer_id, rt.device_id, rt.expires_at, rt.revoked_at,
            c.cif_number, c.wondr_user_id, c.full_name, c.phone, c.is_active
       FROM CB_REFRESH_TOKEN rt
       JOIN CB_CUSTOMER c ON c.id = rt.customer_id
      WHERE rt.token_hash = :oldTokenHash
        FOR UPDATE OF rt.revoked_at
     ```
   - Missing row → rollback & return `{ outcome: "INVALID" }`.
   - **Reuse of revoked token (`rt.REVOKED_AT !== null`):**
     Per `db-spec.md` §6 (*"Jika token yang sudah dicabut dipakai lagi, anggap token dicuri: cabut semua token aktif milik customer tersebut"*):
     ```sql
     UPDATE CB_REFRESH_TOKEN
        SET revoked_at = :now
      WHERE customer_id = :customerId
        AND revoked_at IS NULL
     ```
     **Commit** this revocation (do not roll it back!), then return `{ outcome: "REVOKED_REUSE" }` (`401`).
   - Expired (`rt.EXPIRES_AT.getTime() <= now.getTime()`), wrong device (`rt.DEVICE_ID !== deviceId`), inactive customer (`c.IS_ACTIVE !== 1`), or missing Wondr account (`c.WONDR_USER_ID === null`) → rollback & return `{ outcome: "INVALID" }`.
   - Valid token:
     1. Insert new token first (`fk_cb_refresh_token_replaced_by` requires target `id` to exist):
        ```sql
        INSERT INTO CB_REFRESH_TOKEN (customer_id, token_hash, device_id, expires_at, created_at)
        VALUES (:customerId, :newTokenHash, :deviceId, :newExpiresAt, :now)
        RETURNING id INTO :newId
        ```
     2. Mark old token revoked + linked (`ck_cb_refresh_token_replaced` requires `revoked_at IS NOT NULL` when `replaced_by IS NOT NULL`):
        ```sql
        UPDATE CB_REFRESH_TOKEN
           SET revoked_at = :now,
               replaced_by = :newId
         WHERE id = :oldId
        ```
     3. Commit and return `{ outcome: "ROTATED", customer: ... }`.

6. **`revokeRefreshToken` (`POST /wondr/auth/logout`):**
   ```sql
   UPDATE CB_REFRESH_TOKEN
      SET revoked_at = NVL(revoked_at, :now)
    WHERE token_hash = :tokenHash
   ```
   Idempotent: revoking an already-revoked or unknown token still succeeds cleanly on logout without leaking token existence.

### Step 4: Express HTTP Adapter (`core-sim/app.ts`)

`createCoreSimApp(deps)` builds an Express 5 application without calling `.listen()`:

```ts
export type CoreSimAppDeps = {
  store: CoreStore;
  signer: JwtSigner;
  /** Optional X-API-Key required on /mb/**. When undefined, /mb/** is open for local dev. */
  apiKey?: string;
  /** Fallback password accepted only for SEED_PASSWORD_PLACEHOLDER rows. */
  devPassword: string;
  corsOrigins: string[];
  clock?: () => Date;
};
```

#### Wire Contract & Status Codes

1. **Health:**
   - `GET /health` → `200 { status: "ok" }`
   - `GET /health/db` → calls `store.ping()`, returns `200 { status: "ok", db_time: isoString }` or `503 { error: { code: "SERVICE_UNAVAILABLE", message: "Database unavailable" } }`.

2. **Core Banking (`/mb/**`) — snake_case wire format matching `HttpCoreBankingClient`:**
   - Middleware `requireApiKey`: when `deps.apiKey` is defined, reads `req.header("x-api-key")`; missing or mismatch → `401 { error: { code: "UNAUTHORIZED", message: "Invalid or missing X-API-Key" } }`.
   - `POST /mb/customers/verify`
     - Zod body:
       ```ts
       z.object({
         phone: z.string().trim().min(1).max(20),
         birth_date: z.iso.date(), // YYYY-MM-DD
         mother_maiden_name: z.string().trim().min(1).max(100),
       })
       ```
     - Match → `200 { match: true, cif, wondr_user_id, full_name, phone }`
     - No match → `200 { match: false }`
   - `GET /mb/customers/:cif/cards`
     - Zod params: `z.object({ cif: z.string().trim().min(1).max(20) })`
     - Unknown CIF (`null` from store) → `404 { error: { code: "NOT_FOUND", message: "Customer not found" } }`
     - Found → `200` array of `{ id, card_type, masked_number, status, masked_account_number: maskAccountNumber(accountNumber) }`
   - `POST /mb/cards/:id/block`
     - Zod params: `z.object({ id: z.coerce.number().int().positive() })`
     - Zod body:
       ```ts
       z.object({
         cif: z.string().trim().min(1).max(20),
         reason: z.enum(["LOST", "STOLEN", "FRAUD", "OTHER"]),
         blocked_by_ref: z.string().trim().min(1).max(50),
         source_ref: z.string().trim().min(1).max(50),
       })
       ```
     - Store outcomes:
       - `BLOCKED` → `200 { block_ref, blocked_at: blockedAt.toISOString() }`
       - `FORBIDDEN` → `403 { error: { code: "FORBIDDEN", message: "Card does not belong to this CIF" } }`
       - `NOT_FOUND` → `404 { error: { code: "NOT_FOUND", message: "Card not found" } }`
       - `ALREADY_BLOCKED` → `409 { error: { code: "CONFLICT", message: "Card is already blocked" } }`

3. **Wondr Auth (`/wondr/**`):**
   - `GET /wondr/.well-known/jwks.json` → `200 signer.jwks()` (`{ keys: [...] }`).
   - `POST /wondr/auth/login`
     - Zod body:
       ```ts
       z.object({
         phone: z.string().trim().min(1).max(20),
         password: z.string().min(1).max(72),
         device_id: z.string().trim().min(1).max(64),
       })
       ```
     - Looks up `store.findCustomerByPhone(phone)`.
     - Rejects with `401 { error: { code: "INVALID_CREDENTIALS", message: "Invalid phone or password" } }` when:
       - customer is missing, `!customer.isActive`, or `customer.wondrUserId === null` (`SIM-CIF-02`), OR
       - `!(await verifyCustomerPassword(password, customer.passwordHash, devPassword))`.
     - Generates raw `refreshToken = generateRefreshToken()`, stores `sha256Hex(refreshToken)` with `expiresAt = now + 30d`, signs `accessToken`, and returns:
       ```json
       {
         "access_token": "<RS256 JWT>",
         "token_type": "Bearer",
         "expires_in": 900,
         "refresh_token": "<opaque base64url token>"
       }
       ```
   - `POST /wondr/auth/refresh`
     - Zod body:
       ```ts
       z.object({
         refresh_token: z.string().trim().min(1).max(256),
         device_id: z.string().trim().min(1).max(64),
       })
       ```
     - Calls `store.rotateRefreshToken({ oldTokenHash: sha256Hex(refresh_token), newTokenHash: sha256Hex(nextRefreshToken), deviceId: device_id, newExpiresAt: now + 30d, now })`.
     - `INVALID` or `REVOKED_REUSE` → `401 { error: { code: "INVALID_REFRESH_TOKEN", message: "Refresh token is invalid, expired, or revoked" } }`.
     - `ROTATED` → `200 { access_token, token_type: "Bearer", expires_in: 900, refresh_token: nextRefreshToken }`.
   - `POST /wondr/auth/logout`
     - Zod body: `z.object({ refresh_token: z.string().trim().min(1).max(256) })`
     - Calls `store.revokeRefreshToken({ tokenHash: sha256Hex(refresh_token), now })`
     - Returns `200 { revoked: true }`.

4. **Validation, 404 & Error Middleware:**
   - Zod validation failures return `400 { error: { code: "VALIDATION_ERROR", message: "Invalid request", details } }`.
   - Malformed JSON body returns `400 { error: { code: "BAD_REQUEST", message: "Malformed JSON body" } }`.
   - Unknown routes return `404 { error: { code: "NOT_FOUND", message: "Route not found" } }`.
   - Unhandled errors log method + path + error message (never `req.body`) and return `500 { error: { code: "INTERNAL_ERROR", message: "Internal server error" } }`.

### Step 5: Server Entrypoint (`core-sim/index.ts`)

- Sets `process.env.TZ = "UTC"` before opening Oracle connections (matching `src/database.ts`).
- Configure `oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT`.
- Creates pool with `oracledb.createPool({ poolAlias: "core-sim", user, password, connectString, poolMin: 1, poolMax: 5, poolIncrement: 1 })` and tests one connection at startup so invalid credentials fail fast.
- Builds `signer = makeJwtSigner(...)`, `store = makeOracleCoreStore(pool)`, `app = createCoreSimApp(...)`, and listens on `config.port` (`4000`).
- Registers `SIGINT` and `SIGTERM` handlers to close HTTP server and `pool.close(10)`.

---

## 6. Testing & Verification Strategy

### A. Automated Unit + Gateway Contract Suite (`tests/core-sim/core-sim.test.ts` — no DB, no `.env`)

Starts `createCoreSimApp` on an ephemeral port (`app.listen(0)`) backed by an in-memory `FakeCoreStore` seeded with the exact `SIM-CIF-01..04` fixtures from `db/02-seed.sql`, and connects **the real `HttpCoreBankingClient`** (`src/gateways/core-banking/http-core-banking.client.ts`) to it:

1. **Gateway ↔ `core-sim` wire compatibility (`/mb/**`):**
   - `HttpCoreBankingClient.verifyCustomer` against `SIM-CIF-01` (`080000000001`, `1993-04-12`, `ibu simulasi 1` case-insensitive) returns `{ match: true, cif: "SIM-CIF-01", wondrUserId: "SIM-USER-01", fullName: "Nadia Putri", phone: "080000000001" }`, and confirm raw JSON never contains `birth_date` or `mother_maiden_name`.
   - `HttpCoreBankingClient.verifyCustomer` with wrong birth date / maiden name / inactive customer returns `{ match: false }`.
   - `HttpCoreBankingClient.listCards("SIM-CIF-01")` returns masked account number (`******C-01`) and card `0001`; `listCards("SIM-CIF-04")` returns `[]`; `listCards("UNKNOWN")` throws `404 NOT_FOUND`.
   - `HttpCoreBankingClient.blockCard` blocks active card `0001` (`200`, records `CS_CALL`, `blocked_by_ref`, `source_ref`), rejects second block with `409 CONFLICT`, rejects wrong CIF with `403 FORBIDDEN` (spec rule #8), and rejects unknown card ID with `404 NOT_FOUND`.
   - Missing or wrong `X-API-Key` when `apiKey` is configured returns `401`, which `HttpCoreBankingClient` maps to `502 UPSTREAM_ERROR`.

2. **Wondr Auth + JWKS (`/wondr/**`):**
   - `POST /wondr/auth/login` succeeds for `SIM-CIF-01` using `devPassword` (`HASH-SIMULASI-BUKAN-PASSWORD`) and for a customer with a real `Bun.password.hash(..., { algorithm: "bcrypt" })` hash.
   - `POST /wondr/auth/login` returns `401` for wrong password, inactive customer, and `SIM-CIF-02` (`wondr_user_id = null`).
   - Fetch `GET /wondr/.well-known/jwks.json`, import the RSA public JWK via `createPublicKey({ key: jwk, format: "jwk" })`, verify RS256 signature on `access_token`, and assert claims (`sub`, `cif`, `name`, `phone`, `device_id`, `iss`, `aud`, `exp - iat === 900`).
   - `POST /wondr/auth/refresh` rotates `SIM-TOKEN-01B` → issues new `access_token` + `refresh_token`, marks `SIM-TOKEN-01B` revoked + `replaced_by`.
   - Replaying the now-revoked `SIM-TOKEN-01B` (or seeded `SIM-TOKEN-01A`) returns `401` **and** revokes the newly issued active token for `SIM-CIF-01` (theft detection, `db-spec.md` §6).
   - Wrong `device_id` or expired token returns `401`.
   - `POST /wondr/auth/logout` revokes active refresh token so subsequent `/wondr/auth/refresh` returns `401`.

### B. Static & Suite Checks

- `bun run typecheck` (`tsc --noEmit`) — covers both `src/` and `core-sim/` (since `tsconfig.json` has no restrictive `include`, TypeScript typechecks the whole workspace).
- `bun test` — runs all entity, use-case, route, gateway, and `core-sim` tests with zero DB dependency.
- `jq empty postman/wondr-call-cs.postman_collection.json` — validates updated Postman JSON.

### C. Live Oracle Verification (when `oracle-alp` container is running)

Run a self-cleaning verification script against `CS_APP@localhost:1521/FREEPDB1`:

1. Snapshot row counts on `CB_CUSTOMER`, `CB_ACCOUNT`, `CB_CARD`, `CB_REFRESH_TOKEN` and active token count for `SIM-CIF-01`.
2. Verify `store.verifyCustomer` matches `SIM-CIF-01` (`080000000001`, `1993-04-12`, `Ibu Simulasi 1`) and `SIM-CIF-02` (`080000000002`, `1994-04-12`, `Ibu Simulasi 2`).
3. Verify `store.listCardsByCif("SIM-CIF-01")`, `store.listCardsByCif("SIM-CIF-04")` (`[]`), and `store.listCardsByCif("NO-SUCH-CIF")` (`null`).
4. Exercise `blockCard` (`FORBIDDEN` on wrong CIF, `ALREADY_BLOCKED` on `SIM-CIF-02`'s blocked card, `BLOCKED` on a temporary inserted customer/account/card, then clean up inside rolled-back / restored state) and confirm `SELECT COUNT(*) FROM CS_CEK_VALIDASI` remains `0`.
5. Insert a temporary customer + refresh token chain, exercise `login` → `rotateRefreshToken` → reuse theft revocation → `revokeRefreshToken`, delete the temporary rows, and assert all `CB_*` row counts match the initial snapshot.

---

## 7. Execution Checklist

- [ ] **Step 1:** Create `core-sim/config.ts`; update `.env.example` and `package.json` (`dev:core`, `start:core`, `dev:all`).
- [ ] **Step 2:** Create `core-sim/crypto.ts` (RS256 signer + JWKS, SHA-256 hex, password verifier with placeholder fallback, constant-time API key check, account masking, block ref generator).
- [ ] **Step 3:** Create `core-sim/store.ts` (`CoreStore` + `makeOracleCoreStore` covering `CB_CUSTOMER`, `CB_ACCOUNT`, `CB_CARD`, `CB_REFRESH_TOKEN`).
- [ ] **Step 4:** Create `core-sim/app.ts` and `core-sim/index.ts` (`/health`, `/mb/**`, `/wondr/**`, graceful shutdown).
- [ ] **Step 5:** Add `tests/core-sim/core-sim.test.ts` testing `createCoreSimApp` + `HttpCoreBankingClient` + JWKS/JWT + refresh rotation & theft detection.
- [ ] **Step 6:** Update `postman/wondr-call-cs.postman_collection.json` and `CLAUDE.md`; run `bun run typecheck`, `bun test`, and live Oracle check (when `oracle-alp` is running).
