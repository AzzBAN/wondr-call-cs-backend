# coturn (STUN + TURN) · In-App Call CS

Server relay audio WebRTC untuk panggilan yang tidak bisa P2P (CGNAT seluler, WiFi yang memblokir UDP). Express hanya membuat kredensial sementara dengan `TURN_SECRET` yang sama; Express dan coturn tidak saling memanggil.

| File | Isi |
| --- | --- |
| `docker-compose.yml` | Service `coturn` (host network, read-only, log dibatasi) |
| `.env.example` | Semua variabel beserta penjelasannya |
| `start-coturn.sh` | Membuat `turnserver.conf` dari `.env` saat start, lalu menjalankan coturn |
| `certbot-deploy-hook.sh` | Menyalin sertifikat Let's Encrypt dan memuat ulang coturn tanpa memutus panggilan |

## Prasyarat

- VPS Linux dengan IP publik (region Jakarta/Singapura). Tidak bisa di laptop atau internet rumah karena CGNAT.
- Docker Engine + Compose plugin.
- DNS A record `turn.<domain>` ke IP VPS.

## Langkah

1. Salin folder ini ke VPS, misalnya `/opt/cs-turn`.
2. Buat `.env`:
   ```sh
   cp .env.example .env && chmod 600 .env
   sed -i "s/^TURN_SECRET=.*/TURN_SECRET=$(openssl rand -hex 32)/" .env
   ```
   Isi `TURN_REALM`. Di AWS/GCP/Alibaba isi juga `TURN_PRIVATE_IP` (IP dari `ip -4 addr`).
3. Buka firewall (contoh `ufw`; samakan di security group/firewall panel cloud):
   ```sh
   ufw allow 3478/udp && ufw allow 3478/tcp
   ufw allow 443/tcp
   ufw allow 49152:65535/udp
   ```
   Jangan buka 5349 ke publik bila TLS lewat Nginx di 443.
4. Terbitkan sertifikat untuk `turn.<domain>` lalu jalankan hook sekali:
   ```sh
   certbot certonly --webroot -w /var/www/certbot -d turn.example.id \
     --deploy-hook /opt/cs-turn/certbot-deploy-hook.sh
   ```
   Perpanjangan otomatis certbot akan memanggil hook yang sama.
5. Jalankan:
   ```sh
   docker compose up -d
   docker compose logs -f coturn   # cari baris "start-coturn: ..." dan listener 3478/5349
   ```

### TLS 443 berbagi IP dengan Nginx

Pakai `TURN_TLS_PORT=5349` dan modul `stream` Nginx:

```nginx
stream {
  map $ssl_preread_server_name $upstream {
    turn.example.id  127.0.0.1:5349;
    default          127.0.0.1:8443;   # server{} HTTPS Nginx pindah ke 8443
  }
  server {
    listen 443;
    ssl_preread on;
    proxy_pass $upstream;
  }
}
```

Kalau client TURN di HP ternyata tidak mengirim SNI, pakai IP publik kedua: `TURN_TLS_PORT=443` dan `TURN_LISTEN_IP=<IP kedua>`.

## Pasangan di backend Express

```env
TURN_SECRET=<sama persis dengan .env coturn>
TURN_URLS=turn:turn.example.id:3478?transport=udp,turn:turn.example.id:3478?transport=tcp,turns:turn.example.id:443?transport=tcp
TURN_CREDENTIAL_TTL=3600
```

`GET /api/turn-credentials` mengembalikan `username = "<expiryUnix>:<userId>"` dan `credential = base64(HMAC-SHA1(TURN_SECRET, username))`. Jam VPS dan server Express harus sinkron (NTP), karena coturn menolak username yang sudah lewat waktunya.

## Uji

- Dari VPS: `docker compose exec coturn bash -c 'turnutils_uclient -y -W "$TURN_SECRET" -u test 127.0.0.1'`. Harus muncul `Total lost packets 0`. Perlu `TURN_PRIVATE_IP` di cloud NAT 1:1; tanpa itu log berisi `peer IP ... denied`, yang memang perilaku yang benar untuk IP privat.
- Dari browser: halaman WebRTC samples "Trickle ICE", isi URL + username + credential dari endpoint Express; harus muncul kandidat `relay` dengan IP VPS.
- End-to-end: set `iceTransportPolicy: "relay"` sementara di client. Kalau suara tetap ada, relay berfungsi. Ulangi dengan hanya `turns:...:443` dari jaringan yang memblokir UDP.

| Gejala | Penyebab umum |
| --- | --- |
| Container langsung berhenti | Lihat `docker compose logs coturn`; pesan `start-coturn:` menyebut variabel yang salah |
| Tidak ada kandidat `relay` | `TURN_SECRET` beda dengan Express, jam tidak sinkron, atau 3478 tertutup |
| Kandidat `relay` ada tapi tidak ada suara | `TURN_PRIVATE_IP` kosong di cloud NAT 1:1, atau rentang 49152-65535/udp tertutup |
| UDP jalan, `turns:` gagal | Sertifikat kedaluwarsa/tidak terbaca, atau routing SNI Nginx salah |

Docker Desktop (macOS/Windows) tidak cocok untuk host network ini; untuk uji lokal cukup Docker Linux atau VPS.
