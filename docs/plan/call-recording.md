# Plan: Phase 2 · Consent-gated Call Recording + audited QA playback

**Status:** ⬜ Planned

| Wave | Task | Status |
| --- | --- | --- |
| Wave 1 | Task 1: Migration `V6`, `CallRecording` entity, `CallSession` recording events, `call-recordings.repo.ts` | ⬜ |
| Wave 1 | Task 2: SFU recorder (`sfu/recording/`): RTP → Ogg Opus per leg, ffmpeg stereo merge, delivery outbox | ⬜ |
| Wave 1 | Task 3: Backend gateways: `MediaServerClient` recording calls, `RecordingStorage` (S3-compatible object storage + AES-256-GCM), recording token, local object-storage container | ⬜ |
| Wave 2 | Task 4: `recording.use-cases.ts` (arm, ingest, fail, metadata, playback URL, stream, retention purge) + signaling `recording_state` | ⬜ |
| Wave 2 | Task 5: Controllers, routes, policies (`requireSfu`, `requireRecordingToken`), RBAC matrix, OpenAPI | ⬜ |
| Wave 3 | Task 6: E2E (real Chromium audio → recorded file), mock UI REC badge + player, docs, Postman | ⬜ |

**Goal:** PRD §4.4.B, §5.3 (QA "Synchronized Call Player"), §9.1. Once the caller presses "Tombol 1", the SFU records both legs.
When the call ends, the recording is stored encrypted in S3-compatible object storage and linked to the call (`CALL_RECORDING`). A supervisor can play it back; each playback goes through a short-lived URL and leaves an audit row. Admins can see recordings and the access log, read-only. Recordings are deleted after `RECORDING_RETENTION_DAYS` (default 365).
**Spec:** `docs/PRD.md` §4.4.B, §5.3, §8 (Phase 2 row), §9.1, §10 #5; `docs/Arsitektur Sistem In-App VoIP Call Center.md` ("Verifikasi, persetujuan, dan perekaman"). **Architecture rules:** `CLAUDE.md`.
**Out of scope:** speech-to-text / AI summary (PRD §7.6), `CALL_FEEDBACK` / `CALL_QUALITY`, Redis, Kafka.

## Rulings (owner decisions, 2026-12-14)

| # | Question | Ruling | Where it lands |
| --- | --- | --- | --- |
| R1 | Recording storage | **RustFS** (Apache-2.0, S3-compatible, `rustfs/rustfs:1.0.7`). It replaces the first choice, MinIO: see the note below. There is no local-filesystem driver: tests use an in-memory fake, dev and Docker use the RustFS container. | Decision 3, Task 3 |
| R2 | Retention | **365 days**, configurable with `RECORDING_RETENTION_DAYS`. `retain_until = stopped_at + N days` is fixed when the recording is stored; changing the env affects new recordings only. A sweep deletes expired objects and marks the row `purged_at`. Replaces the PRD's 5 y / 1 y proposal. | Task 1 (V6), Task 4 (purge) |
| R3 | REC indicator for the caller | **Yes.** `recording_state` goes to both the caller and the agent; the mobile app shows the badge. | Task 4 signaling, Task 6 docs + mock client |
| R4 | Admin access | **Admin can see recordings**: list, metadata + timeline, and the `RECORDING_ACCESS` log, read-only. **Playback stays SUPERVISOR-only**, as in PRD §3. To also let Admin listen, add `"ADMIN"` to the policy of the two playback routes. | Task 5 |

> **Why not MinIO (checked 2026-12-14).** MinIO Community Edition is archived and source-only. `minio/minio` and `minio/mc` return **404 on Docker Hub**, and `quay.io/minio/*` is no longer pullable anonymously (401, while other public quay repos return 200). No images have been published since late 2025, not even for security fixes. The owner then chose **RustFS**: Apache-2.0, actively released (1.0.7 on 2026-11-26), MinIO-style API and console.
> The gateway only speaks S3 through `Bun.S3Client`, so changing servers again later is a compose change, not a code change.

## What exists today

| Piece | State |
| --- | --- |
| `CALL_RECORDING` table (V3) | ✅ `call_id` PK, `consent_id` UNIQUE FK → `RECORDING_CONSENT`, `storage_path`, `checksum CHAR(64)`, `mime_type`, `size_bytes`, `duration_sec`, `started_at`, `stopped_at`, `uploaded_by` (NULL = SFU). Every column is NOT NULL except `uploaded_by`, so a row is written **only for a finished recording**. |
| `CALL_EVENT` types | ✅ `RECORDING_STARTED`, `RECORDING_STOPPED` are already allowed by `ck_call_event_event_type` and listed in `call-session.events.ts`. No entity method emits them yet. |
| Consent | ✅ `consentUseCases.recordConsent` commits `RECORDING_CONSENT` + `RECORDING_CONSENT_GIVEN/DECLINED`; signaling sends `consent_recorded`. It **does not start anything** yet (comment: "Recording is Phase 2"). |
| SFU (`sfu/media.ts`) | ✅ one router per call, one `WebRtcTransport` send/recv per role, **one producer per role** (replaced on reconnect: `createTransport("send")` closes the old producer). No recording code. |
| Room close | ✅ signaling calls `realtimeUseCases.closeMediaRoom` on every final status; the SFU also closes rooms that stay idle for 10 min, and drops them when a worker dies. |
| Tooling | mediasoup 3.34 supports `router.createDirectTransport()` + `consumer.on("rtp", buf)`. `ffmpeg` 9 is installed locally (and needs to be added to the SFU image). |

## Decisions (proposed, confirm before Wave 1)

1. **Capture in-process with `DirectTransport`, not a live `PlainTransport` + ffmpeg pipe.** For each role, the SFU creates a `DirectTransport` consumer on that role's producer. The RTP packets arrive in Node, and we write the Opus payloads straight into an Ogg Opus file (no re-encoding, no extra UDP ports, no child process while the call runs). The live path cannot be slowed down by ffmpeg, and a renewed producer (reconnect cases 2/3) just starts a new **segment**.
2. **Segments + offline merge.** Each leg is a list of segments `rec/<callUuid>/<ROLE>-<epochMs>.ogg`. When the recording stops, ffmpeg places every segment at its wall-clock offset and outputs **one stereo file: caller = left, agent = right** (`audio/ogg;codecs=opus`, 48 kbps VBR, `-application voip`). Stereo split is the QA standard: you can tell who spoke, and over-talk stays intelligible. *(Later addition: `SFU_RECORDING_CHANNELS` = `stereo` (default) | `mono` (both mixed, `-ac 1`) | `blend` (70/30 pan); `mono`/`blend` add `alimiter`. See `docs/superpowers/specs/2026-12-14-recording-channel-layout-design.md`.)*
3. **Storage and encryption are owned by the backend; the SFU only keeps a scratch copy.** After the merge, the SFU POSTs the file to the backend (`POST /internal/sfu/recordings/:callUuid`, raw body). The backend checksums it, encrypts it (AES-256-GCM, AAD = `callUuid`) and writes it through a `RecordingStorage` gateway: S3-compatible object storage via `Bun.S3Client` everywhere (R1), and an in-memory fake in tests. Why the backend: only one service holds the keys and storage credentials, it fits Clean Architecture (gateway + fakes in tests), and `config.ts` stays the only env reader. *Alternative (PRD §2.1 diagram):* the SFU uploads straight to storage. That gives a stronger media-zone isolation but duplicates crypto/config into `sfu/`.
4. **Playback streams through the backend, not a presigned S3 URL.** The object is encrypted at the application level, so a raw presigned URL would serve ciphertext. "Short-lived signed URL" (PRD §9.1) therefore means our own URL with a 5-minute HS256 **recording token**: `GET /api/recordings/:uuid/audio?token=…`. A token in the query string is needed because `<audio src>` cannot send an `Authorization` header. The backend decrypts and serves with `Range` support and `Cache-Control: no-store`.
5. **Audit table instead of `CALL_EVENT`** for playback. `CALL_EVENT` is the call's own timeline, and its actor CHECK would mislabel a supervisor listening days later. New append-only `RECORDING_ACCESS` (V6). Admin reads it (R4).
6. **Strict ordering (PRD §4.4.B):** consent commit → post-commit hook → backend arms the SFU → SFU confirms → `RECORDING_STARTED` is committed → `recording_state { active: true }` lights the REC badge. The REC badge is driven by `recording_state`, **not** by `consent_recorded` (the mock does the latter today).
7. **`RECORDING_STOPPED` is written by the ingest webhook**, together with the `CALL_RECORDING` row, in one transaction (detail `result=STORED;durationSec=…`). On failure it is written by the failure webhook (`result=FAILED|EMPTY;reason=…`). This keeps a single writer, and the call is usually already `ENDED`.
8. **The SFU also enforces consent.** `PUT /rooms/:uuid/recording` requires a `consentId`, which the SFU echoes back in the ingest call. The backend accepts a file only when that `consentId` is the call's `GIVEN` consent. `CallRecording.create` throws unless the consent is `GIVEN`.
9. **One recording per call** (`pk_call_recording`). If the recording is armed again after an SFU restart, it appends segments to the same `rec/<uuid>/` directory (it needs a persistent volume), so the final merge still produces one file.
10. **Kill switch:** `RECORDING_ENABLED=false` in the backend skips arming (consent is still stored). This is the default in `NODE_ENV=test`. Tests that need recording opt in.
11. **Retention is enforced by the app, not by a bucket lifecycle rule** (R2). One source of truth (`CALL_RECORDING.retain_until`), visible in the DB, and the same on any S3 server. The object is deleted first and then the row gets `purged_at`, so a crash can never leave a row that says "purged" while the audio still exists.

## Lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant C as Caller app
    participant BE as Backend (signaling + use cases)
    participant DB as Oracle CS_APP
    participant SFU as SFU (mediasoup + recorder)
    participant ST as RustFS (S3 API)
    participant A as Agent web
    participant S as Supervisor web

    rect rgb(30, 58, 95)
    note over C,A: 1. Consent, then arm the recorder
    C->>BE: socket "consent" { GIVEN, textVersion, nonce }
    BE->>DB: TX: RECORDING_CONSENT + CALL_EVENT RECORDING_CONSENT_GIVEN
    BE-->>C: ack { decision: GIVEN }
    BE-->>C: consent_recorded { GIVEN }
    BE-->>A: consent_recorded { GIVEN }
    note over BE: post-commit hook: onConsentGiven(uuid)
    BE->>DB: read call (ONGOING?) + consent (GIVEN?) gives consentId
    BE->>SFU: PUT /rooms/:uuid (open room, idempotent)
    BE->>SFU: PUT /rooms/:uuid/recording { consentId }
    SFU-->>BE: 201 { startedAt } (room flag on, legs attach to current + future producers)
    BE->>DB: TX: CALL_EVENT RECORDING_STARTED (only if call still ONGOING)
    alt call still ONGOING
        BE-->>C: recording_state { active: true, startedAt }
        BE-->>A: recording_state { active: true, startedAt } (REC badge on)
    else call ended between arm and commit
        BE->>SFU: DELETE /rooms/:uuid/recording
        note over SFU: legs discarded, later reported as EMPTY (no file is sent)
    end
    end

    rect rgb(25, 70, 45)
    note over SFU: 2. Recording during the call
    loop every RTP packet, per role (DirectTransport consumer)
        SFU->>SFU: depacketize Opus, write Ogg page (gaps filled with 20 ms silence)
    end
    note over SFU: producer renewed on reconnect: close segment, open ROLE-epochMs.ogg
    end

    rect rgb(85, 60, 20)
    note over C,A: 3. Call ends, file is merged, encrypted and stored
    A->>BE: POST /api/calls/:uuid/end (or caller hang-up, or FAILED after grace)
    BE->>DB: TX: status ENDED
    BE->>SFU: DELETE /rooms/:uuid (closeMediaRoom, already wired)
    SFU->>SFU: stop legs, ffmpeg merge to stereo .ogg, manifest state READY
    SFU->>BE: POST /internal/sfu/recordings/:uuid (raw audio/ogg + metadata headers, X-Api-Key)
    BE->>BE: verify sha256(plain), encrypt AES-256-GCM (aad = uuid)
    BE->>ST: put recordings/yyyy/mm/uuid.ogg.enc
    BE->>DB: TX: CALL_RECORDING + CALL_EVENT RECORDING_STOPPED
    alt TX ok
        BE-->>SFU: 201
        SFU->>SFU: delete rec/uuid/ (plaintext scratch)
    else TX failed
        BE->>ST: delete object (compensation)
        BE-->>SFU: 5xx
        note over SFU: outbox retries with backoff (up to 24 h)
    end
    end

    rect rgb(65, 35, 90)
    note over S,BE: 4. Audited supervisor playback
    S->>BE: GET /api/calls/:uuid/recording-url (SUPERVISOR)
    BE->>DB: INSERT RECORDING_ACCESS (ISSUED)
    BE-->>S: { url: /api/recordings/:uuid/audio?token=..., expiresAt: now + 5 min }
    S->>BE: GET /api/recordings/:uuid/audio?token=... (Range)
    BE->>DB: INSERT RECORDING_ACCESS (STREAMED, once per token)
    BE->>ST: get object
    BE->>BE: decrypt, verify checksum
    BE-->>S: 206 audio/ogg (Cache-Control no-store)
    end
```

## Global constraints

Same as `docs/plan/phase-1.5.md`: Bun only, strict TS, `CLAUDE.md` layers and `make…(deps)` + `index.ts` wiring, SFU/storage calls **never inside a DB transaction**, no audio bytes / keys / tokens in logs, and tests without a DB or `.env`. Tests that need ffmpeg or Chrome are skipped when the binary is missing (`describe.skip`, like `tests/sfu/audio.test.ts`).

---

## Task 1 · Schema + domain (backend)

**Files:** `db/migrations/V6__recording_access_and_retention.sql`, `src/schema-version.ts` (`REQUIRED_SCHEMA_VERSION = 6`), `src/entities/recording/{call-recording.entity.ts,recording.errors.ts}`, `src/entities/call/call-session.entity.ts`, `src/repositories/call-recordings.repo.ts`, `src/repositories/index.ts`, `tests/fakes/call-recording-repository.fake.ts`, tests.

**V6** (resumable, Indonesian header, like V3):
```sql
-- RECORDING_ACCESS: jejak audit setiap akses rekaman (append-only)
CREATE TABLE IF NOT EXISTS RECORDING_ACCESS (
    id NUMBER(19) GENERATED BY DEFAULT ON NULL AS IDENTITY,
    call_id NUMBER(19) NOT NULL,
    staff_id NUMBER(19) NOT NULL,
    action VARCHAR2(10) NOT NULL,           -- ISSUED | STREAMED
    token_id VARCHAR2(36) NOT NULL,         -- jti of the recording token: STREAMED logged once per token
    client_ip VARCHAR2(45),
    user_agent VARCHAR2(200),
    created_at TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    CONSTRAINT pk_recording_access PRIMARY KEY (id),
    CONSTRAINT fk_racc_recording FOREIGN KEY (call_id) REFERENCES CALL_RECORDING (call_id),
    CONSTRAINT fk_racc_staff FOREIGN KEY (staff_id) REFERENCES STAFF_USER (id),
    CONSTRAINT ck_racc_action CHECK (action IN ('ISSUED', 'STREAMED')),
    CONSTRAINT uq_racc_token_action UNIQUE (token_id, action)
);
CREATE INDEX IF NOT EXISTS ix_racc_call ON RECORDING_ACCESS (call_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_racc_staff ON RECORDING_ACCESS (staff_id, created_at DESC);
-- CALL_RECORDING: kolom retensi (R2). Dicek dulu di user_tab_columns, seperti V3.
--   retain_until TIMESTAMP  -- stopped_at + RECORDING_RETENTION_DAYS, diisi aplikasi saat rekaman disimpan
--   purged_at    TIMESTAMP  -- diisi setelah objek dihapus dari object storage; baris tetap ada sebagai jejak audit
CREATE INDEX IF NOT EXISTS ix_rec_started ON CALL_RECORDING (started_at DESC);        -- QA list
CREATE INDEX IF NOT EXISTS ix_rec_retention ON CALL_RECORDING (purged_at, retain_until); -- purge sweep
```
The row stays after purge (it is referenced by `RECORDING_ACCESS` and is the proof that a recording existed and was deleted on schedule).

**`CallSession`** (new methods, unit-tested):
- `recordRecordingStarted(now)`: only `ONGOING` (else `CallNotOngoing`). Event `RECORDING_STARTED`, actor `SYSTEM`.
- `recordRecordingStopped(result: "STORED" | "FAILED" | "EMPTY", detail, now)`: any status. Event `RECORDING_STOPPED`, actor `SYSTEM`, bounded detail.

**`CallRecording` entity** (`create` + `restore` + `snapshot`):
- `create({ callId, consent: { id, decision }, storagePath, checksum, mimeType, sizeBytes, durationSec, startedAt, stoppedAt, retainUntil })`.
- Rules: `consent.decision === "GIVEN"` (else `RecordingWithoutConsent`, a DomainError → 409); checksum `/^[0-9a-f]{64}$/`; `mimeType ∈ {"audio/ogg;codecs=opus"}`; `0 < sizeBytes`; `stoppedAt > startedAt`; `durationSec` = integer ≥ 1 and ≤ `ceil((stoppedAt − startedAt)/1000) + 2`; `storagePath` ≤ 500 chars and matches `^recordings/\d{4}/\d{2}/[0-9A-Za-z-]{1,26}\.ogg\.enc$`.
- `retainUntil` = `stoppedAt + retentionDays` (computed in `create`, `retentionDays` is an integer 1–3650 passed in by the use case).
- `purge(now)`: sets `purgedAt`; throws `RecordingAlreadyPurged` if already set and `RecordingNotExpired` if `now < retainUntil`. `isPurged` getter.

**`call-recordings.repo.ts`** (interface + `makeCallRecordingRepository({ query })`):
- write: `save(tx, recording)` (insert, or conditional update of `purged_at WHERE purged_at IS NULL`), `findByCallId(tx, callId)`, `appendAccess(tx, access)` (ORA-00001 on `uq_racc_token_action` → treated as "already logged"), `findExpired(tx, now, limit)` (`purged_at IS NULL AND retain_until <= :now … FOR UPDATE SKIP LOCKED`, so two backend instances never purge the same row).
- read: `findSummaryByCallUuid(uuid)` (joins call + agent name + consent version, includes `retainUntil`/`purgedAt`), `list({ from, to, agentId, includePurged, page, pageSize })` (uses `ix_rec_started`), `listAccess(callUuid, page)`.
- `recordingConsentRepository`: add `findGivenConsent(tx | null, callId) → { id, decision } | null`.
- `callSessionRepository`: add `findRecordingFlag(callId) → { active: boolean; startedAt: Date | null }` (the latest of `RECORDING_STARTED`/`RECORDING_STOPPED` in `CALL_EVENT`), used when a socket rejoins.

**Verify:** entity tests; SQL checked on the throwaway Oracle (`localhost:1522`) with rollback; `EXPLAIN PLAN` for `list`.

---

## Task 2 · SFU recorder (`sfu/`)

**Files:** `sfu/recording/{rtp.ts,ogg-opus-writer.ts,leg-recorder.ts,room-recording.ts,merge.ts,delivery.ts,manifest.ts}`, `sfu/media.ts`, `sfu/app.ts`, `sfu/config.ts`, `sfu/index.ts`, `sfu/Dockerfile` (`apt-get install -y ffmpeg` in runtime stage), `docker-compose.yml` (`sfu-recordings` volume), `.env.example`, `tests/sfu/recording/*.test.ts`.

**`rtp.ts`**: parses an RTP header (V=2, CSRC count, extension header, padding) and returns `{ seq, timestamp, ssrc, payload }`. It never throws on garbage; it returns `null` instead.

**`ogg-opus-writer.ts`** (pure, no I/O besides an injected sink):
- `OpusHead` (version 1, channels 2, pre-skip 312, 48 kHz, mapping family 0) + `OpusTags` (vendor `wondr-care-sfu`). CRC-32 with the Ogg polynomial `0x04C11DB7`.
- One Opus packet per page. Pages are flushed at most every ~1 s to bound how much is lost on a crash. `granulepos` = cumulative 48 kHz samples. The Opus RTP clock is 48 kHz, so `Δtimestamp` maps directly.
- **Gap fill:** if `Δtimestamp > 960` (20 ms), insert `floor(Δ/960) − 1` Opus silence frames (`0xF8 0xFF 0xFE`). Packets that arrive late or duplicated (`seq` ≤ last written, with 16-bit wraparound) are dropped.
- `close()` writes the EOS page.

**`leg-recorder.ts`**: one per role per producer. It owns the `DirectTransport` consumer (`router.canConsume` → `directTransport.consume({ producerId, rtpCapabilities: router.rtpCapabilities })`) and one segment file `<ROLE>-<epochMs>.ogg`, where `epochMs` is the arrival time of the first packet. It writes through `Bun.file(path).writer()`. It stops on `producerclose`, `transportclose`, `close()`, the max duration (`SFU_RECORDING_MAX_SEC`, default 7200) or a disk error (logged, leg marked failed).

**`room-recording.ts`**: room-level state `{ consentId, startedAt, legs[], segments[] }`. It persists `rec/<uuid>/manifest.json` (`state: RECORDING | MERGING | READY | DELIVERED | FAILED`, `consentId`, `startedAt`, segment list, attempt count), and attaches a leg whenever a producer exists or appears for a role.

**`media.ts` hooks** (inside `inRoom`, so they are serialized with the other room operations):
- `Room` gets `recording: RoomRecording | null`.
- `startRecording(uuid, consentId)`: idempotent (same consentId → 200, different → `CONFLICT`); creates the room-level DirectTransport and attaches legs for existing producers.
- `produce()`: after a new producer, `room.recording?.attach(role, producer)`.
- `stopRecording(uuid)` and **every** room removal (`closeRoom`, idle `sweep`, worker death in `forgetRoom`, `close()` on shutdown): `recording.stop()`, then hand off to `merge` → `delivery` (detached, not on the room's queue).
- `recordingState(uuid)` → `{ active, startedAt, legs: [{ role, packets, bytes, segments }] }` (diagnostics + tests).

**`merge.ts`**: spawns ffmpeg with `Bun.spawn` (`nice`, timeout 2 min, stderr kept to 4 KB, never logged with the path of another call):
```
ffmpeg -nostdin -y -i CALLER-…ogg … -i AGENT-…ogg \
  -filter_complex "[i:a]adelay=<offsetMs>:all=1[si]; … [s0][s1]amix=inputs=n:normalize=0:duration=longest[caller]; …[agent];
                   [caller][agent]join=inputs=2:channel_layout=stereo:map=0.0-FL|1.0-FR,apad=whole_dur=<D>[out]" \
  -map "[out]" -t <D> -c:a libopus -b:a 48k -application voip -f ogg merged.ogg
```
A role with no segments uses `anullsrc=r=48000:cl=mono`. If **both** roles have no segments, the result is `EMPTY` and no file is produced. `D = stoppedAt − startedAt`. Duration comes from `ffprobe` (fallback: D).

**`delivery.ts`** (outbox):
- `POST {SFU_BACKEND_URL}/internal/sfu/recordings/:uuid`, body = `merged.ogg` (`Content-Type: audio/ogg;codecs=opus`), headers `X-Api-Key: SFU_WEBHOOK_KEY`, `X-Recording-Consent-Id`, `-Started-At`, `-Stopped-At`, `-Duration-Sec`, `-Sha256` (of the plain file).
- `EMPTY`/`FAILED` → `POST …/:uuid/failed` `{ consentId, result, reason }`.
- `2xx`, or `409` with the same checksum → delete `rec/<uuid>/`. `5xx` or network errors → retry with exponential backoff (5 s → 10 min, give up after 24 h → `FAILED`, files kept for manual recovery, `log.error`). `4xx` other than 409 → `FAILED` without retry.
- **On SFU startup:** scan `SFU_RECORDING_DIR`. `RECORDING` (crash mid-call): mark `MERGING` only if the room is not reopened within `SFU_RECORDING_ORPHAN_MS` (default 2 min), so a re-arm after a restart keeps appending. `MERGING` → merge again. `READY` → deliver again.

**Control API** (`sfu/app.ts`, same zod + error style):
| Method | Path | Body | Response |
| --- | --- | --- | --- |
| `PUT` | `/rooms/:callUuid/recording` | `{ consentId: number }` | `201 { startedAt }` new, `200` already on, `404` no room, `409` other consent, `503` recording disabled / ffmpeg missing |
| `DELETE` | `/rooms/:callUuid/recording` | — | `202` (merge + delivery run in the background) |
| `GET` | `/rooms/:callUuid/recording` | — | `200 { active, startedAt, legs }` |
| `GET` | `/health` | — | adds `recording: { enabled, ffmpeg: boolean, pendingDeliveries }` |

**SFU env:** `SFU_RECORDING_ENABLED` (default true), `SFU_RECORDING_DIR` (default `./.recordings`), `SFU_FFMPEG_PATH` (default `ffmpeg`), `SFU_RECORDING_MAX_SEC`, `SFU_RECORDING_CHANNELS` (`stereo` default, `mono` or `blend`), `SFU_RECORDING_ORPHAN_MS`, `SFU_BACKEND_URL` (default `http://localhost:3000`), `SFU_WEBHOOK_KEY` (min 16, required when enabled). At startup, `ffmpeg -version` is checked; if missing, recording is disabled and a warning is logged (live calls keep working).

**Tests:**
- `rtp.test.ts`, `ogg-opus-writer.test.ts`: page CRC, granule, gap fill, reordering, and a round trip through `ffprobe` when available.
- `room-recording.test.ts`: real mediasoup worker, plus a `PlainTransport` producer fed by `ffmpeg -f lavfi -i sine=f=440` (caller) and `sine=f=880` (agent). Assert `legs[*].packets > 0`; renewing the producer produces 2 segments; the merged file is stereo with duration ≈ D ±1 s, and the left channel has its main energy at 440 Hz, the right at 880 Hz (`ffmpeg -af astats`).
- `app.test.ts` additions: API key, zod, 404/409/503.
- `delivery.test.ts`: `Bun.serve` fake backend; retry/backoff with an injected clock; 409 with the same checksum = delivered; resume after restart.

---

## Task 3 · Backend gateways + tokens

**Files:** `src/gateways/media-server/{media-server.client.ts,http-media-server.client.ts}`, `src/gateways/recording-storage/{recording-storage.ts,s3-recording-storage.ts,recording-cipher.ts,index.ts}`, `tests/fakes/recording-storage.fake.ts` (in-memory), `src/shared/tokens.ts`, `src/shared/app-error.ts` (`gone()` → 410), `src/config.ts`, `.env.example`, `rustfs/{docker-compose.local.yml,local-up.sh,README.md}`, `package.json` (`storage:up` / `storage:down`), `docker-compose.yml`, tests.

**`MediaServerClient`** additions:
```ts
/** Arms recording on the room (open it first). 409 = armed for another consent. Call OUTSIDE a transaction. */
startRecording(callUuid: string, consentId: number): Promise<{ startedAt: Date; created: boolean }>;
stopRecording(callUuid: string): Promise<void>; // idempotent, 404 ignored
openRoom(callUuid: string): Promise<{ rtpCapabilities: unknown; created: boolean }>; // `created` from 201 vs 200
```

**`RecordingStorage`** (interface, used by the use cases only through it):
```ts
export interface RecordingStorage {
  /** Encrypts and stores. Returns the storage path. Overwrites (idempotent retry). */
  put(input: { callUuid: string; startedAt: Date; plain: Uint8Array }): Promise<{ storagePath: string }>;
  /** Reads and decrypts; throws AppError 500 when the tag or the AAD does not match. */
  get(input: { callUuid: string; storagePath: string }): Promise<Uint8Array>;
  /** Idempotent: a missing object is not an error (compensation after a failed insert, retention purge). */
  delete(storagePath: string): Promise<void>;
  /** Startup / health probe: bucket reachable with these credentials. */
  ping(): Promise<void>;
}
```
- Object format: `"WREC1"` | `keyIdLen:u8` | `keyId` | `iv(12)` | `ciphertext` | `tag(16)`, AES-256-GCM with **AAD = callUuid**, so swapping objects between calls fails to decrypt.
- Keys: `RECORDING_ENCRYPTION_KEYS="k2026a:<base64-32B>,k2025b:<…>"` plus `RECORDING_ACTIVE_KEY_ID`. Rotation works because old objects carry their own key id.
- `s3-recording-storage.ts`: `new Bun.S3Client({ endpoint, bucket, accessKeyId, secretAccessKey, region })`, using `s3.write()` / `s3.file(path).arrayBuffer()` / `s3.delete()` / `s3.exists()` (for `ping`). Path-style addressing (`virtualHostedStyle: false`), which is what self-hosted S3 servers expect. S3 errors → `upstreamError` (503) with `{ cause }`; object keys and bodies are never logged.
- The bucket is private: no public policy, no presigned URLs handed out (decision 4). Server-side encryption is not relied on; the AES-GCM layer is enough and works the same on every S3 server.
- `src/index.ts` calls `recordingStorage.ping()` at startup when `RECORDING_ENABLED=true` and fails fast like the Oracle check.
- **RustFS service** (R1), same pattern as `coturn/`:
  - Image `rustfs/rustfs:1.0.7`, pinned (never `latest`). S3 API on `9000`, console on `9001`. Data lives in a **named volume** mounted at `/data`, because the container runs as non-root UID `10001` and a bind mount would need a `chown`. `RUSTFS_VOLUMES=/data/rustfs0` (single node), `RUSTFS_ADDRESS=0.0.0.0:9000`.
  - Credentials: `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY` come from `.env` (min 16 / 32 chars, checked by `local-up.sh`). The image default `rustfsadmin` is **never** used; `config.ts` refuses it outside `development`/`test`.
  - Health: `curl -fsS http://127.0.0.1:9000/health` as the compose healthcheck; the backend `depends_on` it with `service_healthy`.
  - Bucket: an init job `rustfs-init` (pinned `amazon/aws-cli` image) runs `aws --endpoint-url http://rustfs:9000 s3api head-bucket --bucket "$S3_BUCKET" || … create-bucket …`. It is idempotent and runs before the backend, like `migrate`. `local-up.sh` runs the same command for `bun run storage:up`.
  - Console: `RUSTFS_CONSOLE_ENABLE=true` only in dev, with port `9001` bound to `127.0.0.1`. In compose/prod it is off and port `9000` is not published (only the backend reaches it on the compose network).
  - Backend env in compose: `S3_ENDPOINT=http://rustfs:9000`.
  - Production hardening (documented in `rustfs/README.md`, not automated): the backend uses a dedicated access key with a policy limited to `s3:GetObject`/`PutObject`/`DeleteObject` on the recordings bucket, not the root key. Use TLS (`RUSTFS_TLS_PATH`) and keep the data volume on encrypted disks.

**Tokens:** `issueRecordingToken({ callUuid, staffId, tokenId })` / `verifyRecordingToken`, audience `wondr-care/recording`, TTL `RECORDING_URL_TTL_SEC` (default 300). It cannot be accepted as any other token kind (existing audience pinning).

**Backend env:** `RECORDING_ENABLED`, `S3_ENDPOINT` (default `http://localhost:9000`, the RustFS S3 port), `S3_BUCKET` (default `call-recordings`), `S3_REGION` (default `us-east-1`), `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `RECORDING_ENCRYPTION_KEYS`, `RECORDING_ACTIVE_KEY_ID`, `RECORDING_URL_TTL_SEC` (default 300), `RECORDING_MAX_BYTES` (default 64 MB), **`RECORDING_RETENTION_DAYS` (default 365, 1–3650)**, `SFU_WEBHOOK_KEY`.
`superRefine` checks: when `RECORDING_ENABLED=true`, the S3 credentials are set, the keys decode to 32 bytes and the active id exists. Outside `development`/`test`: the S3 keys must not be the RustFS default `rustfsadmin`. In production: `S3_ENDPOINT` must be `https://` and `SFU_WEBHOOK_KEY ≠ SFU_API_KEY`.

**Tests:** cipher round trip, wrong key / AAD / tampered byte → error, S3 gateway against a `Bun.serve` fake S3 endpoint (PUT/GET/DELETE/HEAD, error mapping, no key in logs), HTTP media-server client against a `Bun.serve` fake (status mapping, `created`). A one-off manual check against the real local RustFS (`bun run storage:up`) is part of Task 6.

---

## Task 4 · Use cases + signaling

**Files:** `src/use-cases/recording.use-cases.ts`, `src/use-cases/consent.use-cases.ts` (add `onConsentGiven` dep, called post-commit), `src/use-cases/realtime.use-cases.ts` (re-arm when `openRoom` returns `created`), `src/use-cases/index.ts`, `src/signaling/signaling-server.ts`, `src/index.ts` (sweep), tests.

```ts
export interface RecordingUseCases {
  /**
   * Arms SFU recording for a call whose caller just gave consent (post-commit hook), or again after the SFU lost the room.
   * No-op when recording is disabled, the call is not ONGOING, or there is no GIVEN consent. On SFU success commits
   * RECORDING_STARTED (only the first time). SFU failures are logged and retried by the sweep; they never fail the call.
   */
  armRecording(input: { callUuid: string }): Promise<void>;
  /** SFU webhook: checks consent, encrypts + stores the file, then CALL_RECORDING + RECORDING_STOPPED in one TX. Idempotent. */
  ingestRecording(input: IngestRecordingInput): Promise<CallRecordingSummary>;
  /** SFU webhook for an empty or failed recording: RECORDING_STOPPED with result EMPTY/FAILED. Idempotent. */
  markRecordingFailed(input: { callUuid: string; consentId: number; result: "EMPTY" | "FAILED"; reason: string }): Promise<void>;
  /** QA list (SUPERVISOR, ADMIN). Purged recordings are listed only with `includePurged`. */
  listRecordings(input: ListRecordingsInput): Promise<Page<CallRecordingSummary>>;
  /** Metadata + the call's events with `offsetSec` from started_at, for the synchronized player (SUPERVISOR, ADMIN). 404 when none. */
  getRecording(input: { callUuid: string }): Promise<RecordingDetail>;
  /** Who issued and streamed this recording, newest first (SUPERVISOR, ADMIN). */
  listRecordingAccess(input: { callUuid: string; page: number; pageSize: number }): Promise<Page<RecordingAccessSummary>>;
  /** Writes RECORDING_ACCESS(ISSUED) and returns a 5-minute playback URL (SUPERVISOR). 410 when purged. */
  issuePlaybackUrl(input: { callUuid: string; staffId: number; clientIp: string | null; userAgent: string | null }): Promise<{ url: string; expiresAt: Date }>;
  /** Token already verified by the policy: logs STREAMED once per token, returns the decrypted bytes and the checksum check. 410 when purged. */
  streamRecording(input: { callUuid: string; staffId: number; tokenId: string; clientIp: string | null; userAgent: string | null }): Promise<{ bytes: Uint8Array; mimeType: string }>;
  /** Sweep: ONGOING calls with GIVEN consent but no RECORDING_STARTED for > 10 s → armRecording again (bounded per tick). */
  rearmStuckRecordings(): Promise<number>;
  /** Sweep (R2): deletes objects whose retain_until has passed, then marks them purged. At most `limit` per tick. */
  purgeExpiredRecordings(input: { limit: number }): Promise<number>;
}
```

`purgeExpiredRecordings` steps, per row: (1) `findExpired(tx, now, limit)` locks a batch (`SKIP LOCKED`); (2) **outside** the TX: `storage.delete(path)` (idempotent); (3) TX: `recording.purge(now)`, save. If (2) fails the row is skipped and retried next tick; if (3) fails the next tick deletes again (no-op) and marks it. Logged as `info` with the call uuid and count only.

`ingestRecording` steps:
1. Load the call + its GIVEN consent. A missing call → 404; a `consentId` mismatch or a non-GIVEN consent → 409.
2. `CallRecording` already exists: same checksum → return it (idempotent), else 409.
3. Verify `sha256(body) === header` (else 400) and size ≤ `RECORDING_MAX_BYTES` (413).
4. `storage.put()` **outside** the transaction.
5. In one TX: `CallRecording.create(…)` (`retainUntil = stoppedAt + retentionDays`), `call.recordRecordingStopped("STORED", …)`, save both. On TX failure: `storage.delete()` (best effort), then rethrow, and the SFU retries.

**Signaling:**
- On `CALL_CHANGED` with cause `RECORDING_STARTED` → `recording_state { active: true, startedAt }` to the whole call room, **caller and agent** (R3). With cause `RECORDING_STOPPED` → `{ active: false }`.
- A socket that (re)joins gets the current `recording_state` from `findRecordingFlag`.
- Signaling does **not** trigger arming. Arming lives in the use-case layer: `consent.use-cases` → `onConsentGiven: (uuid) => recordingUseCases.armRecording({ callUuid: uuid })`, the same pattern as `staffUseCases.onAgentAvailable`.

**Sweep** (`src/index.ts`, after the existing steps): `recordingUseCases.rearmStuckRecordings()`, then `recordingUseCases.purgeExpiredRecordings({ limit: 20 })` (cheap: index `ix_rec_retention`, usually zero rows).

**Tests** (fakes: media server, storage, repositories):
- Ordering: no SFU call before the consent commit; `DECLINED` → never armed; a call ended between commit and arming → no SFU call.
- SFU 5xx → no `RECORDING_STARTED`, the sweep re-arms; arming twice → one event.
- Ingest: wrong consent, bad checksum, duplicate (same / different checksum), TX failure deletes the object.
- Playback: `ISSUED` row written, `STREAMED` only once per token, an expired token is rejected by the policy, a checksum mismatch → 500 and logged, a purged recording → 410.
- Retention: `retainUntil` uses the configured days; nothing purged before `retainUntil`; storage delete failure → row not marked; mark failure → next run is a no-op delete + mark; already purged rows are skipped.
- Signaling: `recording_state` broadcast to both sides + rejoin push for the caller and the agent.

---

## Task 5 · Controllers, routes, policies

**Files:** `src/controllers/{recording.controller.ts,recording.dto.ts}`, `src/controllers/index.ts`, `src/policies/policies.ts` (`requireSfu`, `requireRecordingToken`), `src/routes/{recording.routes.ts,internal.routes.ts}`, `src/routes/index.ts`, `src/routes/make-binary-callback.ts` (sends bytes with `Range` / `206` / `Accept-Ranges` / `Cache-Control: no-store` / `Content-Disposition: inline`), `docs/openapi.yaml`, `tests/routes/{recording.routes.test.ts,internal.routes.test.ts,rbac.test.ts}`.

| Method | Path | Policy | Body / query | Response |
| --- | --- | --- | --- | --- |
| `POST` | `/internal/sfu/recordings/:uuid` | `requireSfu` (`X-Api-Key` = `SFU_WEBHOOK_KEY`, constant-time) | raw `audio/ogg` (`express.raw`, limit `RECORDING_MAX_BYTES`) + `X-Recording-*` headers | `201 { callUuid, storagePath, sizeBytes, durationSec }` |
| `POST` | `/internal/sfu/recordings/:uuid/failed` | `requireSfu` | `{ consentId, result, reason }` | `204` |
| `GET` | `/api/recordings` | `requireStaff("SUPERVISOR", "ADMIN")` | `?from&to&agentId&includePurged&page&pageSize` | `Page<RecordingResponse>` |
| `GET` | `/api/calls/:uuid/recording` | `requireStaff("SUPERVISOR", "ADMIN")` | — | `{ recording, consent: { textVersion, textHash, decidedAt }, timeline: [{ type, actorType, offsetSec, detail }] }` |
| `GET` | `/api/calls/:uuid/recording/access` | `requireStaff("SUPERVISOR", "ADMIN")` | `?page&pageSize` | `Page<{ action, staffId, staffName, clientIp, userAgent, createdAt }>` |
| `GET` | `/api/calls/:uuid/recording-url` | `requireStaff("SUPERVISOR")`, `noStore` | — | `{ url, expiresAt }` (PRD §8 path); `410` when purged |
| `GET` | `/api/recordings/:uuid/audio` | `requireRecordingToken` (`?token=`, `callUuid` must match) | `Range` header | `200`/`206 audio/ogg`; `410` when purged |

- The global `express.json()` in `app.ts` ignores `audio/ogg` bodies, so the ingest route adds its own `express.raw({ type: "audio/ogg", limit })`. Document in `README`/compose that the reverse proxy must not route `/internal` publicly; the SFU reaches it over the internal network only.
- RBAC matrix (`tests/routes/rbac.test.ts`): SUPERVISOR → all recording routes. ADMIN → list, metadata, access log; **403 on `recording-url`** (R4). AGENT / caller / guest → 403/401 on every recording route. A staff token on `/internal/**` → 401. A recording token on any other route → 401.
- DTOs never expose the bucket layout (keep `storagePath` out of `RecordingResponse`). They expose `sizeBytes`, `durationSec`, `startedAt`, `stoppedAt`, `mimeType`, `retainUntil`, `purgedAt`, agent name, call reason, verification status.

---

## Task 6 · E2E, mock UI, docs

- **Real audio proof:** extend `tests/sfu/audio.test.ts` (Chromium fake mic): arm recording mid-call, renew the caller's producer once, close the room, wait for the fake backend webhook. Assert a stereo Ogg Opus file with duration ≈ the talk time and both channels non-silent.
- **Full stack** on the throwaway Oracle + the local RustFS (`bun run storage:up`): guest call → answer → consent GIVEN → `recording_state active` on **both** sockets → end → `CALL_RECORDING` row (with `retain_until` = stop + 365 d) + `RECORDING_STOPPED` → encrypted object in the bucket (not playable as-is) → supervisor `recording-url` → audio `206` → two `RECORDING_ACCESS` rows → admin sees list + access log, gets 403 on `recording-url`. Then `RECORDING_RETENTION_DAYS=1` + a clock jump in a script: purge deletes the object, sets `purged_at`, playback → 410. Also: DECLINED → no `RECORDING_STARTED`, no row.
- **Mock UI:** the REC badge follows `recording_state` in **both** the agent workspace and the mobile client mock (R3). Add a "Recordings" view: list + event timeline for supervisor and admin; the `<audio>` player only for supervisor.
- **Docs:** `docs/realtime-api.md` (`recording_state` for CALLER & AGENT, §7 step 5–6), `docs/api-contract.md`, `docs/openapi.yaml`, `docs/PRD.md` (§3 matrix: Admin 🔍 recordings + access log; §10 #5 retention = `RECORDING_RETENTION_DAYS`, default 365; §8/§11 status), `CLAUDE.md` implementation table + folder layout + commands (`storage:up`/`storage:down`), `.env.example` (backend + SFU + `RUSTFS_ACCESS_KEY`/`RUSTFS_SECRET_KEY`), `docker-compose.yml` (`rustfs` + `rustfs-init` + volumes + `SFU_BACKEND_URL=http://backend:3000`), `Makefile` targets if the other services have them.
- **Postman:** recording folder (list, metadata, access log, URL, audio) for supervisor and admin, plus the negative RBAC cases.

## Edge cases checklist

| Case | Behaviour |
| --- | --- |
| Consent before any producer exists | Room flag set; legs attach when `produce()` runs. |
| Consent before the room exists | `armRecording` calls `openRoom` (idempotent) first. |
| Reconnect renews a producer | Old leg closes its segment; a new segment starts at its own offset; the merge aligns both. |
| SFU process restarts mid-call | Room lost, segments survive on the volume. The client reopens the room → `openRoom` returns `created` → `armRecording` re-arms with the same consent → new segments are appended to the same dir. The sweep is the safety net. |
| Worker dies | `forgetRoom` stops the recording; the backend re-arms when the room is recreated (same path as above). |
| Call ends before any audio | `EMPTY` → `RECORDING_STOPPED result=EMPTY`, no row. |
| Call ends between SFU arm and the `RECORDING_STARTED` commit | `recordRecordingStarted` throws `CallNotOngoing` → `armRecording` calls `stopRecording`; the SFU discards the legs and reports `EMPTY`, so no file exists without a `RECORDING_STARTED` event. |
| Mic muted / DTX | Gaps filled with silence frames; the timeline stays wall-clock true. |
| Webhook down | Outbox retries up to 24 h; the backend is idempotent on retries. |
| Disk full / ffmpeg crash | Leg or merge `FAILED` → failure webhook → `RECORDING_STOPPED result=FAILED`; files kept; `log.error`. |
| `DECLINED` / no consent | Never armed; the SFU refuses `PUT /recording` without a `consentId`; the backend refuses a file whose consent is not GIVEN. |
| Second consent / different consent id | 409 at the SFU and the backend. |
| Long call | Capped at `SFU_RECORDING_MAX_SEC`; then `RECORDING_STOPPED` is still written at the end, with detail `truncated=1`. |
| Retention reached | Sweep deletes the object, then sets `purged_at`; metadata and access log stay; playback → 410. |
| Retention env changed | Only new recordings use the new value; existing `retain_until` values are not rewritten. |
| Object storage down | Ingest → 503, the SFU outbox retries; playback → 503; purge skips and retries next tick. Live calls are not affected. |
| Two backend instances purge at once | `FOR UPDATE SKIP LOCKED` gives each row to one instance; delete is idempotent anyway. |

## Open questions

1. **Who writes to storage:** backend-owned storage + crypto (recommended, decision 3) vs the SFU uploading directly (PRD §2.1 diagram). The plan assumes the backend unless told otherwise.
