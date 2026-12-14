# RustFS (recording storage)

> Full guide (configuration, verification, production hardening, key rotation, sizing, troubleshooting):
> [`docs/rustfs-setup.md`](../docs/rustfs-setup.md). This file is the short reference.

S3-compatible object storage for call recordings, the same pattern as `coturn/`. The backend encrypts every
recording (AES-256-GCM, AAD = call uuid) before writing it, so the bucket only ever holds ciphertext. The
bucket is private: no public policy, no presigned URLs; playback streams through the backend.

Image `rustfs/rustfs:1.0.7` (pinned, never `latest`). S3 API on `9000`, admin console on `9001`. Data lives in a
named volume mounted at `/data` (the container runs as UID 10001, a bind mount would need a `chown`).
Health check: `curl -fsS http://127.0.0.1:9000/health`.

## Local

```sh
# .env: RUSTFS_ACCESS_KEY (min 16 chars), RUSTFS_SECRET_KEY (min 32), alphanumeric
echo "RUSTFS_ACCESS_KEY=rustfs$(openssl rand -hex 8)" >> .env
echo "RUSTFS_SECRET_KEY=$(openssl rand -hex 24)" >> .env

bun run storage:up     # starts cs-rustfs-local on 127.0.0.1:9000 (S3) and :9001 (console), creates the bucket
bun run storage:down   # stops it; the data volume cs-rustfs-local-data is kept
```

`storage:up` is idempotent: it waits for the health check, then creates the bucket only when missing. For the
backend, set `S3_ENDPOINT=http://localhost:9000`, and `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` to the same
values as `RUSTFS_*`. The default key `rustfsadmin` is refused by `local-up.sh`, and by `config.ts` outside
`development`/`test`.

## Docker Compose

`docker-compose.yml` runs `rustfs` (no published ports, console off, volume `wondr-cs-rustfs-data`) and the
`rustfs-init` job that creates the bucket before the backend starts. The backend reaches it at `http://rustfs:9000`.
The backend waits for `rustfs-init` even with `RECORDING_ENABLED=false`, so set `RUSTFS_*` in `.env` in any case;
without `S3_*` it falls back to the root key (dev only).

## Production hardening (not automated)

- Give the backend a dedicated access key whose policy allows only `s3:GetObject`, `s3:PutObject`,
  `s3:DeleteObject` and `s3:ListBucket` (startup `ping` lists one key) on the recordings bucket, not the root key.
- Terminate TLS (`RUSTFS_TLS_PATH`, or a reverse proxy); `config.ts` requires an `https://` `S3_ENDPOINT` in production.
- Keep the data volume on encrypted disks, and back up the bucket together with `RECORDING_ENCRYPTION_KEYS`:
  a recording cannot be read without the key id it was sealed with.
- Keep the console disabled and ports `9000`/`9001` off the public network.
