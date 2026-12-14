# RustFS setup guide (call recording storage)

How to run, check, harden and operate the object storage that holds the encrypted call recordings. Short
reference for the local container: [`rustfs/README.md`](../rustfs/README.md). API side: [`api-contract.md`](api-contract.md)
§4.11, signaling side (`recording_state`): [`realtime-api.md`](realtime-api.md) §7.

> **How far each step is verified.** Steps marked **✔** were run in this repository against `rustfs/rustfs:1.0.7`:
> during the storage task (health check, UID 10001, idempotent `storage:up`, put/get/delete round trip through the
> real gateway) or by the full-stack `bun run e2e:recording` run (encrypted object in the bucket, playback, purge).
> Steps marked **◇** come from the RustFS documentation or from reading the compose files and the code, and were
> **not** run here. Check them on your own setup before you depend on them.

## 1. What RustFS is used for

[RustFS](https://rustfs.com) is an S3-compatible object store. Here it holds exactly one thing: **finished call
recordings, encrypted**. Nothing else (no DB backups, no other uploads).

- Only calls where the caller pressed **Button 1 (consent `GIVEN`)** are recorded.
- The **backend owns storage and encryption**. The SFU never talks to S3 and never sees a storage key.
- Each object is sealed by the backend with **AES-256-GCM** before it is written. The object format is the `WREC1`
  envelope: `"WREC1" | keyIdLen (1 byte) | keyId | iv (12 bytes) | ciphertext | tag (16 bytes)`. The additional
  authenticated data (AAD) is the call UUID, so an object copied to another call's path does not decrypt.
- The bucket is **private**: no public policy and no presigned URLs. Playback always streams through the backend,
  which decrypts on the fly for an audited, 5-minute playback link (`SUPERVISOR` only).
- Object path: `recordings/<yyyy>/<mm>/<callUuid>-<start epoch ms>.ogg.enc` (UTC). It is deterministic, so an SFU
  retry overwrites the same key. The path and the checksum never leave the backend.

### Data flow

```text
 Caller app ──┐ DTLS-SRTP                                         Oracle (CS_APP)
              ├──▶ SFU (mediasoup) ── records the 2 legs           CALL_RECORDING, CALL_EVENT,
 Agent web  ──┘    after the backend arms it for a GIVEN consent   RECORDING_ACCESS
                         │                                              ▲
                         │ call ends: ffmpeg merges one Ogg Opus file   │ 3. row + RECORDING_STOPPED
                         │ (SFU_RECORDING_CHANNELS, default stereo) in │    (same transaction)
                         │ SFU_RECORDING_DIR (plaintext, SFU only)      │
                         ▼                                              │
        POST /internal/sfu/recordings/:uuid  (internal network only, X-Api-Key = SFU_WEBHOOK_KEY,
                         │                    X-Recording-Sha256 of the plain file)
                         ▼                                              │
                  CS Backend ── 1. checks consent + checksum ───────────┘
                         │      2. AES-256-GCM seal (WREC1, RECORDING_ACTIVE_KEY_ID)
                         ▼
          RustFS bucket `call-recordings`  (ciphertext only)
                         ▲
                         │ GetObject → decrypt → verify sha256 → stream (Range)
  Supervisor browser ── GET /api/calls/:uuid/recording-url ─▶ /api/recordings/:uuid/audio?token=…
                        (RECORDING_ACCESS ISSUED)               (RECORDING_ACCESS STREAMED)

  Retention sweep (backend, every CALL_SWEEP_INTERVAL_MS): retain_until passed → DeleteObject → purged_at set
```

After a successful delivery the SFU deletes its plaintext copy. If the backend is unreachable, the SFU keeps the
file and retries for up to 24 h (see §6).

## 2. Configuration reference

All backend variables are validated by [`src/config.ts`](../src/config.ts) at startup, the SFU ones by
[`sfu/config.ts`](../sfu/config.ts). Every one is listed in [`.env.example`](../.env.example).

### Backend

| Variable | Default | Meaning |
| --- | --- | --- |
| `RECORDING_ENABLED` | `false` (opt-in; compose sets `true`) | `false`: no arming, no re-arm sweep, `recording-url`/audio/ingest answer `503`. Consent is still stored. The retention sweep keeps purging as long as `S3_*` credentials are set |
| `S3_ENDPOINT` | `http://localhost:9000` | S3 API URL. Compose overrides it with `http://rustfs:9000` (`DOCKER_S3_ENDPOINT`). **Must be `https://` in production** |
| `S3_BUCKET` | `call-recordings` | Bucket name (min 3 chars) |
| `S3_REGION` | `us-east-1` | Region used for SigV4 signing. RustFS accepts `us-east-1` |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | (none) | Required when `RECORDING_ENABLED=true`. `rustfsadmin` is refused outside `development`/`test` |
| `S3_TIMEOUT_MS` | `30000` | Deadline of one storage operation (put, get, delete, startup ping). No answer in time = `502 UPSTREAM_ERROR`; the sweep moves on |
| `RECORDING_ENCRYPTION_KEYS` | (none) | `id:base64,id:base64`. Each key must decode to **32 bytes**; ids match `[A-Za-z0-9._-]{1,64}` and must be unique. Required when enabled |
| `RECORDING_ACTIVE_KEY_ID` | (none) | Id (from the list) that seals **new** recordings. Required when enabled |
| `RECORDING_URL_TTL_SEC` | `300` | Lifetime of a playback link |
| `RECORDING_MAX_BYTES` | `67108864` (64 MiB) | Upload size cap of the ingest webhook; larger = `413` |
| `RECORDING_RETENTION_DAYS` | `365` (1–3650) | `retain_until = stopped_at + this`, fixed when the recording is stored |
| `SFU_WEBHOOK_KEY` | (none) | Shared with the SFU, sent as `X-Api-Key` to `/internal/sfu/**`. Min 16 chars when enabled; must differ from `SFU_API_KEY` in production |

Startup rules (from `config.ts`): with `RECORDING_ENABLED=true` the backend refuses to start without S3 credentials,
a valid key list, an active key id that is in the list, and a webhook key of at least 16 characters. Then it
**pings the bucket** (a signed one-key listing) and exits with
`Startup failed: recording storage unreachable at <S3_ENDPOINT>` if that fails. ✔

### SFU (`sfu/`)

| Variable | Default | Meaning |
| --- | --- | --- |
| `SFU_RECORDING_ENABLED` | `true` | The SFU only records rooms the backend arms, so `true` is safe. Turned off automatically (one warning) when ffmpeg is missing or `SFU_WEBHOOK_KEY` is missing or shorter than 16 chars; calls keep working |
| `SFU_RECORDING_DIR` | `./.recordings` (compose: `/var/lib/wondr-sfu/recordings` on volume `sfu-recordings`) | Plaintext segments and merged files until delivered. Private, persistent disk |
| `SFU_FFMPEG_PATH` | `ffmpeg` | Used to merge the legs |
| `SFU_RECORDING_MAX_SEC` | `7200` | Length cap per call; the file is then marked `truncated` |
| `SFU_RECORDING_CHANNELS` | `stereo` | Layout of the merged file: `stereo` (customer left, agent right; best for QA), `mono` (both voices mixed into one channel) or `blend` (stereo, each voice 70% on its own side and 30% on the other, so both are heard in either ear). `mono`/`blend` add a limiter so over-talk does not clip. Read at SFU startup and applied to every merge after it, including recordings still waiting in the outbox; files already stored are not converted. Any other value stops the SFU at startup |
| `SFU_RECORDING_ORPHAN_MS` | `120000` | After an SFU restart, how long a half-recorded call waits to be re-armed before it is merged anyway |
| `SFU_BACKEND_URL` | `http://localhost:3000` (compose: `http://backend:3000`) | Where the SFU delivers recordings. Use the **internal** address, never the public URL |
| `SFU_WEBHOOK_KEY` | (none) | Same value as the backend's |

### Local RustFS container (`rustfs/local-up.sh`)

| Variable | Meaning |
| --- | --- |
| `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY` | Root credentials of the local container. `local-up.sh` requires at least 16 / 32 characters, alphanumeric only, and never `rustfsadmin` |
| `RUSTFS_PORT` / `RUSTFS_CONSOLE_PORT` | Host ports (default `9000` / `9001`, bound to `127.0.0.1`). Read from the shell environment, not from `.env` |
| `BACKEND_ENV_FILE` | Env file `local-up.sh` reads (default `../.env`) |

## 3. Local development

### 3.1 Generate the secrets (once)

Append the values to `.env` without printing them:

```sh
cd backend
echo "RUSTFS_ACCESS_KEY=rustfs$(openssl rand -hex 8)" >> .env       # 22 chars, alphanumeric
echo "RUSTFS_SECRET_KEY=$(openssl rand -hex 24)" >> .env            # 48 chars
echo "RECORDING_ENCRYPTION_KEYS=dev1:$(openssl rand -base64 32)" >> .env
echo "RECORDING_ACTIVE_KEY_ID=dev1" >> .env
echo "SFU_WEBHOOK_KEY=$(openssl rand -hex 32)" >> .env              # not the SFU_API_KEY value
```

Then set in `.env` (empty lines from `.env.example` count as "not set"; the last line of a key wins for
`local-up.sh`, but keep each key once):

```sh
RECORDING_ENABLED=true
S3_ENDPOINT=http://localhost:9000
S3_BUCKET=call-recordings
S3_REGION=us-east-1
S3_ACCESS_KEY_ID=<same value as RUSTFS_ACCESS_KEY>
S3_SECRET_ACCESS_KEY=<same value as RUSTFS_SECRET_KEY>
```

Locally the backend uses the RustFS root key. That is acceptable only on your machine; see §5 for production.

`openssl rand -base64 32` always gives 32 bytes, which is what `RECORDING_ENCRYPTION_KEYS` needs. **Losing this
key makes every recording sealed with it unreadable** (there is no recovery). For local development that only
costs test recordings.

### 3.2 Start and stop

```sh
bun run storage:up     # = sh rustfs/local-up.sh            ✔ (idempotent)
bun run storage:down   # = docker compose -f rustfs/docker-compose.local.yml down
```

`storage:up` reads the keys from `.env`, starts the container `cs-rustfs-local` (compose project
`cs-storage-local`, image `rustfs/rustfs:1.0.7`), waits for its health check, then runs the one-shot
`rustfs-init` job (`amazon/aws-cli:2.22.35`), which creates the bucket only when `head-bucket` says it is missing.
Running it again is a no-op. ✔

| What | Where |
| --- | --- |
| S3 API | `http://127.0.0.1:9000` (host only) |
| Admin console | `http://127.0.0.1:9001` (local compose only; off in `docker-compose.yml`) |
| Bucket | `call-recordings` (`S3_BUCKET`) |
| Data | named volume `cs-rustfs-local-data`, mounted at `/data` (`RUSTFS_VOLUMES=/data/rustfs0`) |

`storage:down` stops and removes the container but **keeps the volume**, so the recordings survive. To wipe them:
`docker volume rm cs-rustfs-local-data` (only after `storage:down`). Remember that Oracle still has the
`CALL_RECORDING` rows; playback of those then answers `502`.

### 3.3 Check that it works

1. **Health** ✔ (also what the compose health check runs inside the container):
   ```sh
   curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9000/health   # 200
   ```
2. **Bucket listing with the AWS CLI** ✔. The keys are read from `.env` into the shell and handed to the container
   by name (`-e VAR` without a value), so they never appear on the command line or in `docker inspect` output of
   another process:
   ```sh
   export AWS_ACCESS_KEY_ID="$(sed -n 's/^RUSTFS_ACCESS_KEY=//p' .env | tail -n 1)"
   export AWS_SECRET_ACCESS_KEY="$(sed -n 's/^RUSTFS_SECRET_KEY=//p' .env | tail -n 1)"
   docker run --rm --network cs-storage-local_default \
     -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION=us-east-1 \
     amazon/aws-cli:2.22.35 --endpoint-url http://rustfs:9000 s3 ls s3://call-recordings/ --recursive
   unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
   ```
   `cs-storage-local_default` is the default network of the `cs-storage-local` compose project, so `rustfs` resolves
   to the container. For the full stack (§4) use `--network wondr-cs_default` instead. An empty listing just means no
   call has been recorded yet.
3. **The objects are ciphertext** ✔. Copy one key from the listing and look at its first bytes; they must be
   `WREC1`, never `OggS` (the `write /dev/stdout: broken pipe` message from the CLI is harmless: `head` closed the
   pipe after 5 bytes):
   ```sh
   docker run --rm --network cs-storage-local_default \
     -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION=us-east-1 \
     amazon/aws-cli:2.22.35 --endpoint-url http://rustfs:9000 \
     s3 cp s3://call-recordings/recordings/<yyyy>/<mm>/<file>.ogg.enc - | head -c 5; echo
   ```
4. **Console login** ◇: open `http://127.0.0.1:9001`, sign in with `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY`, and
   browse the `call-recordings` bucket. Do not download recordings from the console for listening: they are
   encrypted, and access through the console bypasses the `RECORDING_ACCESS` audit.
5. **The backend sees it** ✔: `bun run dev` logs `Recording storage ready (bucket call-recordings)` at startup.
   The backend's `/health` does **not** report recording or storage state; the SFU's `GET /health` (port 4100,
   internal) reports `recording: { enabled, ffmpeg, pendingDeliveries }`.
6. **A real recording** ✔: run the mock (`bun run dev:mock`), make a guest call from `/client`, answer it in `/agent`,
   press "Tekan 1 · Setuju direkam", talk, hang up. Both REC indicators (agent header `REC · since …`, client
   `REC · Direkam`) light up while recording and turn off when the call ends. A few seconds after the call ends,
   sign in as `supervisor@dev.local`, open **Recordings**, select the call and press **Play**.

## 4. Docker Compose (full stack)

`docker-compose.yml` runs RustFS next to the other services:

- **`rustfs`**: `rustfs/rustfs:1.0.7`, `RUSTFS_VOLUMES=/data/rustfs0`, `RUSTFS_ADDRESS=0.0.0.0:9000`,
  `RUSTFS_CONSOLE_ENABLE=false`, **no published ports** (reachable only as `http://rustfs:9000` on the compose
  network). Health check `curl -fsS http://127.0.0.1:9000/health` every 10 s, 12 retries. ✔ (image and health check)
- **Volume `wondr-cs-rustfs-data`** mounted at `/data`. The image runs as user `rustfs`, **UID 10001**. A named
  volume is created with the right owner; a **bind mount** (`./data:/data`) is owned by your host user and RustFS
  fails with permission errors. If you must bind-mount: `sudo chown -R 10001:10001 ./data` first. ✔ (UID)
- **`rustfs-init`**: one-shot `amazon/aws-cli:2.22.35` job, after `rustfs` is healthy; `head-bucket` or
  `create-bucket` for `S3_BUCKET`, using the **root** key `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY`.
- **`backend`** gets `RECORDING_ENABLED=${RECORDING_ENABLED:-true}`, `S3_ENDPOINT=http://rustfs:9000` and the S3
  keys; `RECORDING_ENCRYPTION_KEYS`, `RECORDING_ACTIVE_KEY_ID` and `SFU_WEBHOOK_KEY` come from `.env` (`env_file`).
- **`sfu`** gets `SFU_BACKEND_URL=http://backend:3000`, `SFU_WEBHOOK_KEY` and the `sfu-recordings` volume.

Two behaviours to know (decided in the storage task, documented here on purpose):

1. **The backend `depends_on: rustfs-init` (completed successfully), even when `RECORDING_ENABLED=false`.** So the
   stack needs working RustFS root keys in `.env` even if you never record: with empty `RUSTFS_*` the init job
   cannot sign its request, it fails, and Compose does not start the backend. ◇ (read from the compose file; the
   exact error of the init job with empty keys was not observed). Set the two `RUSTFS_*` keys (§3.1) in any case.
2. **`S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` fall back to `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY`** when they
   are not set (`${S3_ACCESS_KEY_ID:-${RUSTFS_ACCESS_KEY:-}}`). That makes the backend use the **root** key. This is
   for local/demo stacks only. Production must set a dedicated least-privilege key (§5.2).

Check the rendered configuration with `docker compose config -q` (or `make config`). Logs: `make logs-rustfs`.

> **`/internal/**` must stay internal.** The SFU delivers recordings to `POST /internal/sfu/recordings/:uuid`
> (and `/failed`). Never route `/internal` through the public reverse proxy or ingress: only the SFU on the internal
> network may reach it. The `X-Api-Key` check is a second line of defence, not the first.

## 5. Production

### 5.1 Endpoint and network

- **TLS:** `config.ts` refuses a non-`https://` `S3_ENDPOINT` when `NODE_ENV=production`. Terminate TLS in RustFS
  (`RUSTFS_TLS_PATH`, ◇) or in a reverse proxy in front of it, with a certificate the backend trusts.
- Keep ports `9000` and `9001` off the public network. Only the backend (and your backup job) needs the S3 API.
- Keep the console disabled (`RUSTFS_CONSOLE_ENABLE=false`) or reachable only from an admin network.
- Keep clocks NTP-synced. S3 requests are signed with SigV4, which servers reject when the clocks differ by more
  than about 15 minutes (`RequestTimeTooSkewed`).

### 5.2 Dedicated least-privilege access key

The backend's gateway ([`src/gateways/recording-storage/s3-recording-storage.ts`](../src/gateways/recording-storage/s3-recording-storage.ts))
makes exactly these S3 calls:

| Call | When | S3 permission |
| --- | --- | --- |
| `PutObject` | ingest (new recording) | `s3:PutObject` on `call-recordings/recordings/*` |
| `GetObject` | playback (whole object, then decrypt) | `s3:GetObject` on `call-recordings/recordings/*` |
| `DeleteObject` | retention purge; cleanup when the DB insert after an upload fails | `s3:DeleteObject` on `call-recordings/recordings/*` |
| `ListObjectsV2` (`max-keys=1`) | startup ping | `s3:ListBucket` on `call-recordings` |

No `HeadObject`, `CreateBucket`, bucket-policy or ACL calls are made. Bun's S3 client may split a large upload into
a multipart upload; in S3 policy semantics the multipart calls are covered by `s3:PutObject` (add
`s3:AbortMultipartUpload` if you want interrupted uploads to be cleaned up). ◇ (whether Bun uses multipart for these
sizes was not checked).

Policy document (`recordings-backend.json`):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:ListBucket"],
      "Resource": ["arn:aws:s3:::call-recordings"]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
      "Resource": ["arn:aws:s3:::call-recordings/recordings/*"]
    }
  ]
}
```

Creating the user and attaching the policy with the **admin REST API** ✔ (run against `rustfs/rustfs:1.0.7`: policy
created, user created and attached, then checked as below). `curl` (7.75+) signs the requests itself with
`--aws-sigv4`, using the root key. Run it from a host that can reach the S3 port (the backend host, or inside the
compose network); the secrets are read from files/variables and never typed on the command line:

```sh
export RUSTFS_URL=https://rustfs.internal:9000            # local: http://127.0.0.1:9000
ROOT_AK="$(sed -n 's/^RUSTFS_ACCESS_KEY=//p' .env | tail -n 1)"
ROOT_SK="$(sed -n 's/^RUSTFS_SECRET_KEY=//p' .env | tail -n 1)"
SIG=(--aws-sigv4 "aws:amz:us-east-1:s3" --user "$ROOT_AK:$ROOT_SK" -fsS -w ' [%{http_code}]\n')
BACKEND_AK=csbackendrec                                     # access key of the new user
BACKEND_SK="$(openssl rand -hex 24)"                        # store it in your secret manager

# 1. policy (body = the JSON above, saved as recordings-backend.json)
curl "${SIG[@]}" -X PUT --data-binary @recordings-backend.json \
  "$RUSTFS_URL/rustfs/admin/v3/add-canned-policy?name=recordings-backend"
# 2. user
curl "${SIG[@]}" -X PUT --data-binary "{\"secretKey\":\"$BACKEND_SK\",\"status\":\"enabled\"}" \
  "$RUSTFS_URL/rustfs/admin/v3/add-user?accessKey=$BACKEND_AK"
# 3. attach
curl "${SIG[@]}" -X PUT \
  "$RUSTFS_URL/rustfs/admin/v3/set-user-or-group-policy?policyName=recordings-backend&userOrGroup=$BACKEND_AK&isGroup=false"
# 4. check: {"policyName":"recordings-backend","status":"enabled",…}
curl "${SIG[@]}" "$RUSTFS_URL/rustfs/admin/v3/user-info?accessKey=$BACKEND_AK"
unset ROOT_AK ROOT_SK
```

Each call answers `[200]`. To undo: `DELETE …/remove-user?accessKey=<user>` and
`DELETE …/remove-canned-policy?name=recordings-backend` (same signing). ✔

What the policy allows, as observed with such a user ✔: `ListObjectsV2` on the bucket, put/get/delete under
`recordings/` work; a put **outside** `recordings/` and `CreateBucket` answer `AccessDenied`. (`ListBuckets` still
shows the bucket name, which leaks nothing.) The backend started with this key (`Recording storage ready`) and
streamed an existing recording (`206`, `OggS`).

Alternatives ◇ (not run here): the RustFS console (*Identity* → *Policies* / *Users*), or the `rc` CLI
(`rc admin user add …`, `rc admin policy create …`); older `rc`/RustFS combinations answered `501 NotImplemented`
for policy commands (rustfs/cli issue #6).

Then set `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` to the new user (in Compose, set them explicitly so the root-key
fallback is not used) and restart the backend. Check: the backend starts (the ping needs `ListBucket`), and a test
call can be recorded and played back. A key without `ListBucket` fails at startup; a key without `PutObject` makes the
ingest answer `502`, so the SFU retries (§6).

### 5.3 Bucket hygiene

- **No public access.** Do not attach a bucket policy that allows anonymous reads; the code never needs one. Do not
  hand out presigned URLs.
- **No versioning, no object lock** on `call-recordings`. The retention purge deletes the object; with versioning
  on, a delete only adds a delete marker and the audio stays in older versions, which defeats the retention rule
  (◇ standard S3 semantics). If your platform forces versioning, add a lifecycle rule that expires noncurrent
  versions quickly.
- Only the backend writes to `recordings/`. Do not upload, rename or copy objects by hand: the AAD binds each object
  to its call UUID, and the stored checksum is checked on every playback.

### 5.4 Root credentials

- Use `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY` only to bootstrap (bucket, user, policy) and for break-glass
  administration. Never give them to the backend in production (`config.ts` also refuses the default `rustfsadmin`
  outside development/test).
- Generate them randomly (§3.1) and store them in your secret manager, not in the repository.
- **Rotation** ◇: RustFS reads the root key from the environment at start. Rotate by changing the two variables and
  restarting the container; also update the `rustfs-init` job's environment. The backend is not affected when it
  uses its dedicated key. Rotate the backend's dedicated key by creating a second user/key with the same policy,
  switching `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`, restarting the backend, then disabling the old key.

### 5.5 Encryption keys (`RECORDING_ENCRYPTION_KEYS`)

What the code supports (see [`recording-cipher.ts`](../src/gateways/recording-storage/recording-cipher.ts)):

- **Several keys at once.** Every object records the id of the key that sealed it. New recordings use
  `RECORDING_ACTIVE_KEY_ID`; reading looks up the object's key id in the whole list.
- **Rotation** = add a new key, make it active, keep the old one:
  ```sh
  # .env (or your secret store): new key first, old key kept
  RECORDING_ENCRYPTION_KEYS=k2027a:<base64 of 32 new random bytes>,dev1:<old base64>
  RECORDING_ACTIVE_KEY_ID=k2027a
  ```
  Restart the backend. Existing objects are **not** re-encrypted (there is no re-encryption tool); they stay readable
  as long as their key id is in the list.
- **Removing an old key** is safe only after every object sealed with it has been purged by retention, i.e. at
  least `RECORDING_RETENTION_DAYS` (the value in force when those recordings were stored) after the rotation. A
  recording whose key is missing answers `500 INTERNAL_ERROR` ("Recording could not be decrypted").
- **Key loss = recordings lost.** Without the key the ciphertext cannot be decrypted by anyone, including you. Keep
  the key list in a secret manager with its own backup, separate from the RustFS data backup, and restrict who can
  read it.
- The retention purge does **not** need the keys: with `RECORDING_ENABLED=false` but `S3_*` set, a delete-only
  client keeps purging expired objects.

### 5.6 Backups and replication

A recording needs three things to be played back: the **object** (RustFS), the **`CALL_RECORDING` row** (Oracle:
storage path, checksum, consent) and the **key** with the object's key id. Back them up together.

- Object data ◇: either back up the RustFS data volume (`wondr-cs-rustfs-data`) with RustFS stopped, e.g.
  `docker run --rm -v wondr-cs-rustfs-data:/data:ro -v "$PWD":/backup alpine tar czf /backup/rustfs-data.tgz -C /data .`,
  or copy the bucket at the S3 level with the AWS CLI (`aws --endpoint-url … s3 sync s3://call-recordings ./backup/`)
  using a read-only key. The objects are already encrypted, so the backup holds ciphertext only.
- For availability, run RustFS in its distributed/erasure-coded mode or replicate the bucket to a second site (see
  the RustFS documentation). The single-volume setup in this repository is a development setup.
- **Retention applies to backups too.** A purged recording still exists in older backups until those expire. Keep
  backup retention no longer than your recording retention allows.

### 5.7 Retention and purge

- `retain_until = stopped_at + RECORDING_RETENTION_DAYS` is written when the recording is stored. Changing the
  variable affects **new** recordings only. ✔
- The backend's recording sweep (own timer, every `CALL_SWEEP_INTERVAL_MS`) picks at most 20 expired rows per tick
  (`FOR UPDATE SKIP LOCKED`, safe with several backend instances), **deletes the object first**, then sets
  `purged_at`. If storage fails, the tick stops and the next tick retries; a row never says "purged" while the audio
  still exists. ✔
- After the purge: `recording-url` and the audio answer **`410 GONE`**; metadata, timeline and the access log stay,
  and `GET /api/recordings?includePurged=true` still lists it with `purgedAt`. ✔
- If no S3 credentials are configured at all, expired rows are only logged (`… cannot be purged: no S3 storage is configured`).

### 5.8 Sizing

Measured in the e2e run: a 4.27 s stereo Opus recording was **21,776 bytes** (plus a 38-byte `WREC1` envelope for a
4-character key id); a 16 s call made through the mock UI was **87,602 bytes**. That is about **5.1–5.5 KB/s
≈ 330 KB/min ≈ 18–20 MB per recorded hour**. Speech with silence
compresses differently, so treat this as an order of magnitude and measure your own traffic.

| Example | Storage |
| --- | --- |
| 1 call of 10 min | ≈ 3 MB |
| 1,000 recorded hours per month, 365-day retention | ≈ 18 GB/month, ≈ 220 GB steady state |
| `SFU_RECORDING_MAX_SEC=7200` (2 h cap) | ≈ 37 MB per file, below `RECORDING_MAX_BYTES` (64 MiB ≈ 3.5 h) |

Memory and CPU on the backend: the ingest buffers the whole upload (up to `RECORDING_MAX_BYTES`), and **every**
playback request, including each `Range` request of a seeking player, downloads and decrypts the whole object in
memory. Plan memory for concurrent playbacks × file size. The SFU needs disk in `SFU_RECORDING_DIR` for live calls
plus any backlog it is still retrying (up to 24 h of recordings if the backend is down).

### 5.9 Monitoring

- **Backend startup:** `Recording storage ready (bucket …)` or `Startup failed: recording storage unreachable at …`
  (the process exits; in Compose it restarts).
- **Backend logs (warn/error):** `Recording storage write|read|delete|ping failed: <ErrorName>`, `Purging the
  recording object of call … failed, retried next tick`, `The recording of call … failed its checksum check`,
  `Re-armed the recording of N call(s) without RECORDING_STARTED`. Logs never contain audio, keys, tokens or object
  paths.
- **SFU `GET /health`** (internal, port 4100): `recording.enabled`, `recording.ffmpeg`, `recording.pendingDeliveries`
  (finished files the SFU has not delivered yet; should be 0 most of the time). SFU logs:
  `recording delivery rejected: …`, `recording delivery gave up after 24 h; files kept for manual recovery`.
- **RustFS:** `GET /health` on the S3 port (the compose health check); disk usage of the data volume.
- **Database:** `CALL_EVENT` rows `RECORDING_STOPPED` with `result=FAILED` or `EMPTY`, and calls with
  `RECORDING_CONSENT_GIVEN` but no `RECORDING_STARTED`.

## 6. Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Backend exits: `Invalid environment variables … S3_ACCESS_KEY_ID: Required when RECORDING_ENABLED=true` (or `RECORDING_ENCRYPTION_KEYS`, `SFU_WEBHOOK_KEY`) | Recording enabled without its settings | Fill §3.1 / §2, or set `RECORDING_ENABLED=false` |
| `RECORDING_ENCRYPTION_KEYS: recording key dev1 must decode to 32 bytes` / `active recording key … is not in the key list` | Bad key value or id | Regenerate with `openssl rand -base64 32`; make `RECORDING_ACTIVE_KEY_ID` one of the ids |
| `The RustFS default key is not allowed here` / `Must be https:// in production` | `rustfsadmin` or `http://` outside development | Use a real key (§5.2) and an `https://` endpoint |
| Backend exits: `Startup failed: recording storage unreachable at …` | RustFS down, wrong endpoint/port, wrong key, bucket missing, or a key without `s3:ListBucket` | `curl …:9000/health`; `bun run storage:up` (creates the bucket); check `S3_*`; add `ListBucket` |
| `NoSuchBucket` in the cause of a storage error | Bucket not created, or `S3_BUCKET` differs from the bucket that exists | `bun run storage:up` / let `rustfs-init` run; align `S3_BUCKET` |
| `SignatureDoesNotMatch` / `InvalidAccessKeyId` | Wrong secret or key, or the key was rotated | Fix `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` |
| `RequestTimeTooSkewed` | Backend and RustFS clocks differ by more than ~15 min (SigV4) | NTP on both hosts |
| `503 SERVICE_UNAVAILABLE` "Call recording is disabled" on `recording-url`, audio or `/internal/**` | `RECORDING_ENABLED=false` (or the webhook key is empty) | Enable recording (§3.1); existing recordings need `RECORDING_ENABLED=true` to be played |
| `502 UPSTREAM_ERROR` "Recording storage read failed" on audio | RustFS down or slower than `S3_TIMEOUT_MS`, or the object is missing (volume wiped) | Check RustFS; a missing object cannot be recovered without a backup |
| `502` on the SFU's upload | RustFS down at ingest | Nothing to do: 5xx is retried by the SFU (5 s backoff doubling to 10 min, for 24 h) |
| `410 GONE` on `recording-url` / audio | Retention purge ran (`purged_at` set) | Expected. Metadata and access log stay |
| `401` on audio | Playback link older than `RECORDING_URL_TTL_SEC`, or used for another call | Ask for a new link (`recording-url`) |
| `403` on `recording-url` | Signed in as `ADMIN` (or `AGENT`) | Only `SUPERVISOR` may play recordings (by design) |
| `500` "Recording could not be decrypted" | The object's key id is not in `RECORDING_ENCRYPTION_KEYS`, or the key value changed | Put the old key back (§5.5) |
| `500` "The recording failed its integrity check" | The object does not match the stored checksum (corrupted or replaced) | Restore the object from a backup |
| SFU log `recording delivery rejected: backend answered 401` | `SFU_WEBHOOK_KEY` differs between SFU and backend | Align both and restart. **4xx are not retried**: the files stay in `SFU_RECORDING_DIR` for manual recovery |
| SFU log `backend answered 413` | File larger than `RECORDING_MAX_BYTES` | Raise the cap or lower `SFU_RECORDING_MAX_SEC`; rejected files stay on the SFU |
| SFU log `delivery gave up after 24 h` | Backend unreachable from the SFU for 24 h (wrong `SFU_BACKEND_URL`?) | Fix the URL/network; files are kept on the SFU volume |
| REC never lights up, no recordings | `RECORDING_ENABLED=false`; SFU `/health` shows `recording.enabled=false` (ffmpeg missing, `SFU_WEBHOOK_KEY` missing/short); or the caller declined | Fix the cause; consent `DECLINED` never records (by design) |
| `local-up: RUSTFS_ACCESS_KEY … empty` / `needs at least 16 characters` / `must be alphanumeric` / `do not use … rustfsadmin` | `local-up.sh` guards | Generate the keys as in §3.1 |
| RustFS container restarts, `permission denied` on `/data` | Bind mount not owned by UID 10001 | Use the named volume, or `chown -R 10001:10001` the host directory |
| Compose: backend never starts, `rustfs-init` exited non-zero | `RUSTFS_*` keys missing (the init job cannot sign), RustFS unhealthy | Set `RUSTFS_*` in `.env` (needed even with recording off, §4); `docker compose logs rustfs-init` |
| `bind: address already in use` on 9000/9001 | Another service (e.g. MinIO) on the port | `RUSTFS_PORT=9100 RUSTFS_CONSOLE_PORT=9101 bun run storage:up` and `S3_ENDPOINT=http://localhost:9100` |

## 7. End-to-end verification (`bun run e2e:recording`)

`scripts/e2e-recording.ts` proves the whole path with real services: guest call → answer → consent `GIVEN` →
`recording_state active` on both sockets → end → `CALL_RECORDING` row (`retain_until` = stop + 365 d) → encrypted
`WREC1` object in the bucket → supervisor playback (`206` Range, checksum, stereo Opus, both channels non-silent) →
two `RECORDING_ACCESS` rows → admin list/access log and `403` on `recording-url` → `DECLINED` call records nothing →
restart with `RECORDING_RETENTION_DAYS=1`, move `retain_until` into the past → the sweep purges → `410`. ✔ (66/66
checks on the last run)

It needs:

- A **throwaway Oracle** migrated through V6 that may keep test rows, default `localhost:1522/FREEPDB1`
  (`E2E_DB_CONNECT_STRING`), with `DB_USER` / `DB_PASSWORD` from `.env`. It refuses to run against the app's own
  `DB_CONNECT_STRING` (unless `E2E_ALLOW_APP_DB=1`) and when `NODE_ENV=production`, and it **resets the dev staff
  passwords** on the target DB. Migrate it with `DB_CONNECT_STRING=localhost:1522/FREEPDB1 bun run db:migrate`.
- **RustFS up** with the bucket (`bun run storage:up`) and the recording settings of §3.1 in `.env`
  (`S3_*`, `RECORDING_ENCRYPTION_KEYS`, `RECORDING_ACTIVE_KEY_ID`, `SFU_WEBHOOK_KEY`).
- **Chrome for Testing** (looked up under `~/.agent-browser/browsers`, or `CHROME_BIN`) and **ffmpeg + ffprobe**
  on `PATH` (or in `/opt/homebrew/bin`, `/usr/local/bin`).
- Free ports `3310` (backend), `4110` (SFU) and `44510` (RTC), or `E2E_BACKEND_PORT`, `E2E_SFU_PORT`,
  `E2E_SFU_RTC_PORT`. It starts its own backend and SFU and stops them at the end, so a dev stack on 3000/4100 can
  keep running.

It prints one PASS/FAIL line per check and exits `1` on any failure, keeping the service logs in a temp directory.
The run leaves test calls and objects behind on the throwaway DB and bucket by design.
