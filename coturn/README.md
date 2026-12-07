# coturn (STUN + TURN) · In-App Call CS

Server relay audio WebRTC untuk panggilan yang tidak bisa P2P (CGNAT seluler, WiFi yang memblokir UDP). Express hanya membuat kredensial sementara dengan `TURN_SECRET` yang sama; Express dan coturn tidak saling memanggil.

| File | Isi |
| --- | --- |
| `docker-compose.yml` | Service `coturn` (host network, read-only, log dibatasi) |
| `docker-compose.local.yml`, `local-up.sh` | coturn untuk laptop (bridge network, tanpa TLS): lihat "Uji lokal" |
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

## Peer privat yang diizinkan (`TURN_ALLOWED_PEER_IPS`)

coturn menolak relay ke jaringan privat (10/8, 172.16/12, 192.168/16, dst.) supaya tidak jadi pintu SSRF. SFU mediasoup adalah peer dari relay, jadi bila SFU memakai alamat privat (satu VPC, atau laptop saat uji lokal), IP-nya harus dikecualikan:

```env
TURN_ALLOWED_PEER_IPS=10.0.0.5          # beberapa IP: dipisah koma; IPv4 atau IPv6
```

Kosong (bawaan) = tidak ada pengecualian, cocok bila SFU berada di IP publik. Isi yang bukan alamat IP membuat container berhenti dengan pesan jelas. Jangan isi dengan rentang jaringan, hanya IP SFU.

## Uji lokal (Docker Desktop)

Untuk pengembangan di macOS, Windows, atau Linux tanpa VPS. Beda dengan produksi: jaringan bridge (port 3478 udp+tcp dipublikasikan), TLS mati, kuota kecil. Port relay tidak dipublikasikan karena SFU tidak pernah memulai trafik; klien yang membuat alokasi relay.

```sh
# 1. .env backend: TURN_SECRET berisi `openssl rand -hex 32` (harus sama dengan yang dipakai Express)
bun run turn:up      # = sh coturn/local-up.sh
bun run turn:down
```

`local-up.sh` membaca `TURN_SECRET` dari `../.env` (berhenti dengan pesan jelas bila kosong) dan mengisi `TURN_ALLOWED_PEER_IPS` dengan `SFU_ANNOUNCED_IP`, atau IPv4 LAN pertama yang bukan interface internal, aturan yang sama dengan SFU. Backend memakai `TURN_URLS=turn:localhost:3478?transport=udp,turn:localhost:3478?transport=tcp` (nilai bawaan `.env.example`).

Catatan:

- `external-ip` lokal sengaja `127.0.0.1`. coturn menerjemahkan alamat peer yang sama dengan `external-ip` ke IP privat container-nya sendiri lalu menolaknya, jadi SFU di IP LAN yang sama dengan `external-ip` tidak akan terjangkau.
- Pada runtime container berbasis VM dengan NAT (diuji dengan Kiri), balasan UDP dari socket yang terikat ke `0.0.0.0` bisa keluar dari IP host yang lain dari yang dituju container, lalu dibuang NAT. Gejalanya: alokasi relay dan permission berhasil, tetapi tidak ada paket balasan dari SFU. Socket yang terikat ke IP yang diumumkan (mis. `10.241.142.22`) bekerja. Docker Desktop memproksi UDP sehingga tidak terpengaruh.
- Ganti IP LAN (pindah WiFi)? Jalankan `bun run turn:up` lagi, container dibuat ulang dengan IP baru.
