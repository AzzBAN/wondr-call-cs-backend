#!/bin/sh
# Dipanggil certbot setiap sertifikat terbit atau diperpanjang:
#   certbot certonly --webroot -w /var/www/certbot -d turn.example.id \
#     --deploy-hook /opt/cs-turn/certbot-deploy-hook.sh
# Menyalin sertifikat agar terbaca user coturn (uid 65534) lalu memuat ulang tanpa memutus panggilan.
set -eu

dir=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$dir/certs"
install -o 65534 -g 65534 -m 0444 "$RENEWED_LINEAGE/fullchain.pem" "$dir/certs/fullchain.pem"
install -o 65534 -g 65534 -m 0400 "$RENEWED_LINEAGE/privkey.pem" "$dir/certs/privkey.pem"

# SIGUSR2 = coturn memuat ulang sertifikat TLS; alokasi yang berjalan tetap hidup.
if [ -n "$(docker compose --project-directory "$dir" ps --status running -q coturn)" ]; then
  docker compose --project-directory "$dir" kill -s SIGUSR2 coturn
fi
