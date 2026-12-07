#!/bin/bash
# Membuat turnserver.conf dari environment, lalu menjalankan coturn.
# Secret ditulis ke file di tmpfs, bukan argumen CLI, supaya tidak terlihat di `ps` host.
set -euo pipefail

fail() { echo "start-coturn: $*" >&2; exit 1; }

[[ $TURN_SECRET =~ ^[A-Za-z0-9]{32,}$ ]] \
  || fail "TURN_SECRET harus alfanumerik, minimal 32 karakter (openssl rand -hex 32)"
(( TURN_MIN_PORT < TURN_MAX_PORT )) || fail "TURN_MIN_PORT harus lebih kecil dari TURN_MAX_PORT"

# Daftar IP (dipisah koma) yang boleh dijangkau relay walau berada di rentang privat di bawah,
# mis. SFU di alamat privat. Kosong = tidak ada pengecualian. Divalidasi supaya tidak bisa menyisipkan baris konfigurasi.
allowed_peers=()
if [[ -n ${TURN_ALLOWED_PEER_IPS:-} ]]; then
  IFS=',' read -r -a raw_peers <<<"$TURN_ALLOWED_PEER_IPS"
  for peer in "${raw_peers[@]}"; do
    peer=${peer//[[:space:]]/}
    [[ -n $peer ]] || continue
    if [[ $peer =~ ^((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$ ]] \
      || [[ $peer =~ ^[0-9A-Fa-f:]*:[0-9A-Fa-f:]*:[0-9A-Fa-f:.]*$ ]]; then
      allowed_peers+=("$peer")
    else
      fail "TURN_ALLOWED_PEER_IPS berisi '$peer' yang bukan alamat IP"
    fi
  done
fi

external_ip=${TURN_EXTERNAL_IP:-}
if [[ -z $external_ip ]]; then
  external_ip=$(detect-external-ip) || fail "gagal mendeteksi IP publik; isi TURN_EXTERNAL_IP"
fi
mapping=$external_ip
if [[ -n ${TURN_PRIVATE_IP:-} ]]; then
  mapping="$external_ip/$TURN_PRIVATE_IP"
fi

cert=/etc/coturn/certs/fullchain.pem
pkey=/etc/coturn/certs/privkey.pem
if [[ $TURN_TLS_ENABLED == true ]]; then
  [[ -r $cert && -r $pkey ]] \
    || fail "TLS aktif tapi $cert / $pkey tidak ada atau tidak terbaca (uid 65534); lihat README"
fi

conf=/tmp/turnserver.conf
umask 077
{
  cat <<EOF
realm=$TURN_REALM
server-name=$TURN_REALM
listening-port=$TURN_PORT
tls-listening-port=$TURN_TLS_PORT
min-port=$TURN_MIN_PORT
max-port=$TURN_MAX_PORT
external-ip=$mapping

# Kredensial sementara: username "<expiryUnix>:<userId>", password HMAC-SHA1 dari Express.
use-auth-secret
static-auth-secret=$TURN_SECRET

fingerprint
stale-nonce=600
no-multicast-peers
no-tcp-relay
no-rfc5780
no-software-attribute
user-quota=10
total-quota=$TURN_TOTAL_QUOTA
max-bps=$TURN_MAX_BPS

log-file=stdout
pidfile=/tmp/turnserver.pid

# Relay hanya ke internet publik: blokir jaringan privat/khusus agar TURN tidak jadi pintu SSRF.
# Loopback sudah ditolak bawaan coturn.
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.0.0.0-192.0.0.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=198.18.0.0-198.19.255.255
denied-peer-ip=240.0.0.0-255.255.255.255
denied-peer-ip=::ffff:0.0.0.0-::ffff:255.255.255.255
denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff
EOF
  if [[ -n ${TURN_LISTEN_IP:-} ]]; then
    echo "listening-ip=$TURN_LISTEN_IP"
  fi
  if [[ -n ${TURN_PRIVATE_IP:-} ]]; then
    # Di balik NAT 1:1, panggilan relay-ke-relay lewat server ini memakai IP privatnya sendiri.
    echo "allowed-peer-ip=$TURN_PRIVATE_IP"
  fi
  for peer in "${allowed_peers[@]}"; do
    echo "allowed-peer-ip=$peer"
  done
  if [[ $TURN_TLS_ENABLED == true ]]; then
    echo "cert=$cert"
    echo "pkey=$pkey"
  else
    echo "no-tls"
  fi
} >"$conf"

echo "start-coturn: realm=$TURN_REALM external-ip=$mapping tls=$TURN_TLS_ENABLED relay=$TURN_MIN_PORT-$TURN_MAX_PORT allowed-peers=${allowed_peers[*]:-none}"
exec turnserver -c "$conf"
