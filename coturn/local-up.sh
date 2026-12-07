#!/bin/sh
# Menjalankan coturn lokal (docker-compose.local.yml) dengan TURN_SECRET dari .env backend.
# Pakai: bun run turn:up   (atau: sh coturn/local-up.sh)
# Variabel opsional: BACKEND_ENV_FILE (default: ../.env), SFU_ANNOUNCED_IP, TURN_PORT.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
env_file=${BACKEND_ENV_FILE:-$here/../.env}

fail() { echo "local-up: $*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || fail "docker tidak ditemukan; nyalakan Docker Desktop"
[ -f "$env_file" ] || fail "$env_file tidak ada; salin .env.example ke .env lalu isi TURN_SECRET"

# Baca satu variabel dari file env tanpa meng-source-nya (file itu bukan shell): baris terakhir menang, kutip dibuang.
read_env() {
  sed -n "s/^$1=//p" "$env_file" | tail -n 1 | tr -d '\r' | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

secret=$(read_env TURN_SECRET)
[ -n "$secret" ] || fail "TURN_SECRET di $env_file masih kosong; isi dengan: openssl rand -hex 32"
case $secret in
  *[!A-Za-z0-9]*) fail "TURN_SECRET harus alfanumerik (openssl rand -hex 32)" ;;
esac
[ "${#secret}" -ge 32 ] || fail "TURN_SECRET minimal 32 karakter (openssl rand -hex 32)"

# Aturan yang sama dengan SFU (sfu/config.ts): SFU_ANNOUNCED_IP, atau IPv4 pertama yang bukan interface internal.
announced=${SFU_ANNOUNCED_IP:-$(read_env SFU_ANNOUNCED_IP)}
if [ -z "$announced" ]; then
  announced=$(bun -e 'import { networkInterfaces } from "node:os";
for (const list of Object.values(networkInterfaces()))
  for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) { console.log(a.address); process.exit(0); }') \
    || fail "gagal mendeteksi IP LAN; isi SFU_ANNOUNCED_IP"
fi
[ -n "$announced" ] || fail "tidak ada IPv4 LAN; isi SFU_ANNOUNCED_IP"

# external-ip sengaja 198.51.100.1 (RFC 5737), bukan IP LAN dan bukan 127.0.0.1:
# - kalau sama dengan IP LAN, coturn menerjemahkan peer SFU ke IP privat container-nya sendiri lalu menolaknya;
# - kalau 127.0.0.1, Safari/WebKit di HP membuang kandidat relay loopback;
# - SFU tidak pernah memulai koneksi ke external-ip (ia belajar alamat NAT dari paket STUN klien).
TURN_SECRET=$secret TURN_ALLOWED_PEER_IPS=$announced TURN_EXTERNAL_IP=198.51.100.1 \
  docker compose -f "$here/docker-compose.local.yml" up -d
echo "local-up: coturn di port ${TURN_PORT:-3478} (udp+tcp), peer yang diizinkan: $announced"
echo "local-up: pakai TURN_URLS=turn:localhost:${TURN_PORT:-3478}?transport=udp,turn:localhost:${TURN_PORT:-3478}?transport=tcp"
echo "local-up: log: docker compose -f coturn/docker-compose.local.yml logs -f coturn"
