#!/bin/sh
# Starts the local RustFS (docker-compose.local.yml) with the keys from the backend .env and creates the
# recordings bucket when missing (idempotent).
# Usage: bun run storage:up   (or: sh rustfs/local-up.sh)
# Optional: BACKEND_ENV_FILE (default ../.env).
set -eu

here=$(cd "$(dirname "$0")" && pwd)
env_file=${BACKEND_ENV_FILE:-$here/../.env}

fail() { echo "local-up: $*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || fail "docker not found; start Docker Desktop"
[ -f "$env_file" ] || fail "$env_file does not exist; copy .env.example to .env and fill RUSTFS_ACCESS_KEY / RUSTFS_SECRET_KEY"

# Reads one variable from the env file without sourcing it (it is not a shell file): last line wins, quotes stripped.
read_env() {
  sed -n "s/^$1=//p" "$env_file" | tail -n 1 | tr -d '\r' | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

access=$(read_env RUSTFS_ACCESS_KEY)
secret=$(read_env RUSTFS_SECRET_KEY)
[ -n "$access" ] || fail "RUSTFS_ACCESS_KEY in $env_file is empty; use: echo rustfs\$(openssl rand -hex 8)"
[ -n "$secret" ] || fail "RUSTFS_SECRET_KEY in $env_file is empty; use: openssl rand -hex 24"
[ "${#access}" -ge 16 ] || fail "RUSTFS_ACCESS_KEY needs at least 16 characters"
[ "${#secret}" -ge 32 ] || fail "RUSTFS_SECRET_KEY needs at least 32 characters"
[ "$access" != "rustfsadmin" ] && [ "$secret" != "rustfsadmin" ] || fail "do not use the RustFS default key rustfsadmin"
case $access$secret in
  *[!A-Za-z0-9]*) fail "RUSTFS_ACCESS_KEY / RUSTFS_SECRET_KEY must be alphanumeric (openssl rand -hex)" ;;
esac

bucket=$(read_env S3_BUCKET)
region=$(read_env S3_REGION)

export RUSTFS_ACCESS_KEY=$access RUSTFS_SECRET_KEY=$secret S3_BUCKET=${bucket:-call-recordings} S3_REGION=${region:-us-east-1}
compose="docker compose -f $here/docker-compose.local.yml"

$compose up -d --wait rustfs
$compose --profile init run --rm rustfs-init
echo "local-up: RustFS S3 on http://localhost:${RUSTFS_PORT:-9000}, console on http://localhost:${RUSTFS_CONSOLE_PORT:-9001}, bucket $S3_BUCKET"
echo "local-up: backend .env needs S3_ENDPOINT=http://localhost:${RUSTFS_PORT:-9000}, S3_ACCESS_KEY_ID=<RUSTFS_ACCESS_KEY>, S3_SECRET_ACCESS_KEY=<RUSTFS_SECRET_KEY>"
