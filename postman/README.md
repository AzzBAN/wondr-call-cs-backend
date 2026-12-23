# Postman Collections & Automated Runs (`wondr Care`)

This folder contains the full Postman setup for the **Phase 1 + Phase 1.5** backend (CS API, Wondr Core Simulator, and mediasoup SFU):

| File | Purpose |
| --- | --- |
| [`wondr-call-cs.postman_collection.json`](./wondr-call-cs.postman_collection.json) | **Full API Reference Collection** (12 folders, 102 requests) covering every HTTP endpoint across CS Backend (`:3000`), `core-sim` (`:4000`), and `sfu` (`:4100`), with Bearer JWT auth, rotating staff refresh tokens, call hold/resume, and auto-saved tokens/IDs. Includes the **Recordings (QA)** folder (see below). |
| [`wondr-call-cs-e2e-runner.postman_collection.json`](./wondr-call-cs-e2e-runner.postman_collection.json) | **Automated E2E Postman Runner Suite** (8 folders, 82 requests) designed to execute sequentially top-to-bottom in Postman Collection Runner or Postman CLI with full `pm.test(...)` assertions and repeat-run safety. |
| [`wondr-local.postman_environment.json`](./wondr-local.postman_environment.json) | **Local Development Environment** with default URLs (`:3000`, `:4000`, `:4100`) and seeded test customer (`SIM-CIF-03`). |

## Setup

1. Ensure Oracle (`CS_APP`) is migrated, dev staff are seeded, and services are running:
   ```bash
   bun run db:migrate
   bun run db:run db/08-transactions.sql   # recent sample transactions for the guest transaction check
   DEV_STAFF_PASSWORD='DevPassword123!' bun run db:seed-dev-staff
   bun run turn:up
   bun run dev:all
   ```
2. Set `sfuApiKey` in `wondr-local.postman_environment.json` (or in Postman UI) to match `SFU_API_KEY` in `.env` (and `coreApiKey` if `CORE_BANKING_API_KEY` is set).

## Running in Postman UI

1. Import `wondr-call-cs-e2e-runner.postman_collection.json`, `wondr-call-cs.postman_collection.json`, and `wondr-local.postman_environment.json`.
2. Select environment **`wondr Care · Local (Phase 1.5)`**.
3. Open **`wondr Care · E2E Postman Runner (Phase 1.5)`** → click **Run** → **Run collection**.

## Running via Postman CLI

With `bun run dev:all` running:

```bash
bun run postman:run
```

Or invoke `postman` directly:

```bash
postman collection run postman/wondr-call-cs-e2e-runner.postman_collection.json \
  -e postman/wondr-local.postman_environment.json \
  --env-var "sfuApiKey=$(grep '^SFU_API_KEY=' .env | cut -d= -f2)"
```

## Recordings (QA) folder

In `wondr-call-cs.postman_collection.json`, after **Supervisor Dashboard**. Needs the three staff logins and at least one call recorded with consent `GIVEN` (mock UI, or `bun run e2e:recording` against its throwaway DB), with `RECORDING_ENABLED=true` and RustFS running ([`docs/rustfs-setup.md`](../docs/rustfs-setup.md)). Run it top to bottom:

1. **List Recordings (Supervisor)** saves `recordingUuid`; **List Recordings incl. Purged (Admin)** saves `purgedRecordingUuid` if a purged one exists.
2. Metadata + timeline and access log, each as Supervisor and as Admin.
3. **Get Playback URL (Supervisor)** saves `recordingToken` (valid `RECORDING_URL_TTL_SEC`, default 5 min); the two **Stream Audio** requests use it (`206` with `Range: bytes=0-99`, then `200`).
4. Negative RBAC: Admin `recording-url` → `403`, Agent list → `403`, no token → `401`, invalid playback token → `401`, purged recording → `410`.

The folder is not in the E2E runner collection: Postman cannot produce a recording (that needs real WebRTC audio through the SFU). `/internal/sfu/recordings/**` is deliberately absent: it is the SFU's internal upload webhook.

> **Realtime endpoints:** `GET /api/dashboard/stream` (SSE) and Socket.IO `/ws/signaling` are long-lived streams; test SSE manually via the **Supervisor Dashboard** folder in `wondr-call-cs.postman_collection.json` and Socket.IO/WebRTC per [`docs/realtime-api.md`](../docs/realtime-api.md).
