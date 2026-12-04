# Arsitektur Sistem In-App VoIP Call Center

Dec 2, 2026 · @Azhar Baihaqi Nurgaha

## Ringkasan

Nasabah menelepon CS langsung dari aplikasi banking (React Native) lewat VoIP berbasis WebRTC, dan agen CS menerima panggilan di aplikasi web. Semua audio selalu lewat media server sejak awal, sehingga perekaman cukup dinyalakan setelah nasabah setuju tanpa berganti protokol.

Keputusan utama:

- **Media:** WebRTC audio saja, semua panggilan lewat media server (SFU) yang juga merekam.
- **Signaling:** Socket.IO di atas Node.js, tetap terhubung selama panggilan untuk status, re-negosiasi, dan persetujuan.
- **NAT traversal:** coturn sebagai STUN dan TURN, dengan kredensial berbatas waktu.
- **Antrean:** service queue terpisah dengan Redis (atau RabbitMQ) untuk distribusi ke agen.
- **Event:** setiap perubahan status panggilan dicatat append-only di PostgreSQL dan dipublikasikan ke Kafka.
- **Pemantauan:** dashboard supervisor menerima event real-time lewat SSE.
- **Nasabah guest:** boleh menelepon tanpa login; verifikasi identitas dilakukan agen CS di dalam panggilan.

## Diagram arsitektur

&#91;embedded content: arsitektur in-app VoIP · klien, layanan inti, data dan event\]

Audio nasabah dan agen tidak melewati load balancer: masing-masing langsung ke media server, atau lewat coturn bila diblokir NAT. Semua signaling, API, dan dashboard masuk lewat load balancer ke layanan inti, yang membaca dan menulis Redis, PostgreSQL, dan Kafka. Core banking/CRM dipakai agen untuk mencocokkan data verifikasi nasabah guest (integrasi ini asumsi, sesuaikan dengan sistem yang ada).

## Model data (entity)

Semua entity di bawah disimpan di PostgreSQL dan berpusat pada `Call`; antrean (QueueEntry) dan status agen terkini disimpan sementara di Redis, bukan di sini.

&#91;embedded content: model data · 10 entity di PostgreSQL, berpusat pada Call\]

`customer_id` di `Call` boleh kosong untuk nasabah guest dan diisi setelah agen menandai verifikasi berhasil. `CallEvent` tidak pernah di-update atau dihapus, dan `Recording` hanya boleh ada bila ada `RecordingConsent` dengan keputusan setuju.

## Komponen sistem

Sistem terdiri dari dua klien, empat service backend inti, dan lapisan data/event. Media server dan coturn dipisah dari backend karena beban CPU dan bandwidth audionya besar.

| Komponen | Peran | Teknologi | Catatan deploy |
| --- | --- | --- | --- |
| Aplikasi nasabah | Memulai panggilan, kirim audio, tombol persetujuan rekaman | React Native + react-native-webrtc, Socket.IO client | Tangani background dan perpindahan jaringan |
| Aplikasi web agen | Menerima panggilan, ganti status agen, verifikasi nasabah | Browser WebRTC API, Socket.IO client | Wajib HTTPS agar mikrofon diizinkan |
| Dashboard supervisor | Pantau antrean, panggilan aktif, waktu tunggu | Web + SSE | Read-only, satu arah dari server |
| API Gateway / Backend | Buat sesi panggilan, terbitkan token guest, API agen, konfigurasi ICE | Node.js (Express atau Fastify) | Boleh satu codebase dengan signaling di awal |
| Signaling server | Tukar SDP offer/answer dan ICE candidate, persetujuan, heartbeat, status | Socket.IO, room per call ID | Autentikasi token saat handshake, rate limit per sesi |
| Queue & routing service | Antrean panggilan, prioritas, timeout, pilih agen tersedia | Redis (sorted set) atau RabbitMQ | Status agen disimpan di Redis |
| Media server (SFU) | Terima dan teruskan audio dua sisi, rekam setelah disetujui | mediasoup atau Janus | Service terpisah, beberapa instance |
| STUN/TURN | Temukan alamat publik, relay saat koneksi langsung gagal | coturn, port 3478 dan 5349 (TURNS) | Kredensial berbatas waktu, multi-region |
| Recording storage | Simpan file rekaman | Object storage terenkripsi | Akses dibatasi dan diaudit |
| Event store | Catatan permanen setiap perubahan status | PostgreSQL, tabel append-only | Cap waktu dari server |
| Event bus | Sebarkan event ke dashboard, audit, analitik, notifikasi | Kafka | Opsional di tahap awal |
| Monitoring | Metrik server, kualitas panggilan (packet loss, jitter), alert | Stack observability pilihan tim | Termasuk tipe kandidat (direct/relay) |

## Alur panggilan end-to-end

Satu panggilan = satu call ID, satu room signaling, dan dua koneksi WebRTC (nasabah ke media server, agen ke media server).

1. **Buat sesi.** Nasabah menekan tombol telepon. Aplikasi memanggil API backend; backend membuat call ID, token sesi pendek (terikat call ID dan perangkat), dan konfigurasi ICE berisi kredensial TURN berbatas waktu. Event: `call_created`.
2. **Masuk signaling.** Aplikasi membuka koneksi Socket.IO dengan token di handshake, lalu bergabung ke room call ID.
3. **Masuk antrean.** Backend memasukkan panggilan ke queue service. Nasabah melihat status menunggu. Event: `queued`.
4. **Pilih agen.** Routing service mengambil panggilan teratas dan memilih agen berstatus online. Agen menerima notifikasi lewat Socket.IO. Event: `ringing`, lalu `answered` saat agen menerima. Status agen berubah menjadi busy.
5. **Negosiasi media.** Nasabah dan agen masing-masing bertukar SDP offer/answer dan ICE candidate dengan media server lewat signaling. ICE mencoba jalur langsung (host/srflx) dulu, lalu relay lewat coturn bila gagal. Event: `media_connected` beserta tipe kandidat terpilih.
6. **Verifikasi nasabah.** Agen menanyakan data verifikasi (misalnya nama ibu kandung, nomor HP, email) dan menandai hasilnya di aplikasi web. Event: `verified` atau `unverified`. Layanan yang menyentuh data rekening baru dibuka setelah `verified`.
7. **Persetujuan dan rekaman.** Lihat bagian persetujuan rekaman di bawah. Event: `recording_consent_given`, `recording_started`.
8. **Selesai.** Salah satu pihak menutup panggilan. Media server menghentikan rekaman dan menutup koneksi, agen kembali online atau masuk status wrap-up. Event: `recording_stopped`, `ended` dengan alasan (normal, timeout, gagal koneksi).

## Antrean dan distribusi agen

Antrean memakai Redis atau RabbitMQ, bukan Kafka; Kafka hanya untuk menyebarkan event. Jumlah nasabah yang menelepon bisa jauh melebihi jumlah agen, jadi setiap panggilan menunggu di antrean sampai ada agen online.

- **Data antrean:** call ID, waktu masuk, prioritas, dan status verifikasi awal. Di Redis bisa memakai sorted set dengan skor gabungan prioritas dan waktu masuk.
- **Status agen:** online, busy, wrap-up, break, offline. Disimpan di Redis agar cepat dibaca, diperbarui lewat Socket.IO dari aplikasi web agen.
- **Distribusi:** routing service memasangkan panggilan teratas dengan agen online, lalu mengunci agen tersebut (busy) agar tidak menerima dua panggilan sekaligus.
- **Timeout dan fallback:** bila tidak ada agen dalam batas waktu tertentu, tawarkan callback atau pesan alternatif. Batas waktunya ditentukan bersama tim produk.
- **Agen tidak menjawab:** panggilan dikembalikan ke posisi semula di antrean dan agen ditandai tidak tersedia.
- **Metrik:** panjang antrean, waktu tunggu rata-rata, panggilan yang ditinggalkan, ditampilkan di dashboard supervisor.

## Verifikasi, persetujuan, dan perekaman

Rekaman baru dimulai setelah event persetujuan tersimpan; tidak ada rekaman tanpa catatan persetujuan.

**Nasabah guest.** Nasabah yang tidak bisa login tetap boleh menelepon. Token sesi guest hanya mengizinkan bergabung ke room call ID miliknya dan tidak memberi akses ke data rekening. Akses layanan dibuka setelah agen menandai `verified`.

**Alur persetujuan rekaman (tombol 1):**

1. Aplikasi menampilkan teks persetujuan (berversi) dan nasabah menekan tombol 1.
2. Aplikasi mengirim pesan `consent` lewat Socket.IO, membawa call ID, nonce sekali pakai, dan token sesi.
3. Signaling server memvalidasi token, nonce, dan bahwa pengirim memang peserta nasabah di call tersebut.
4. Backend menulis event `recording_consent_given` ke event store dengan cap waktu server, versi dan hash teks persetujuan, status verifikasi saat itu, serta info perangkat/IP.
5. Hanya setelah penulisan berhasil, backend memerintahkan media server mulai merekam.
6. Media server mengonfirmasi rekaman berjalan, dicatat sebagai `recording_started`. Agen melihat indikator rekaman.

**Perekaman.** Media server menerima audio kedua sisi, sehingga rekaman dibuat di sana lalu disimpan ke object storage terenkripsi dan ditautkan ke call ID. Bila nasabah menolak, panggilan tetap berjalan tanpa rekaman dan penolakan dicatat sebagai `recording_consent_declined`.

## Event dan status panggilan

Setiap perubahan status ditulis sekali ke PostgreSQL (append-only, tidak pernah di-update atau dihapus), lalu dipublikasikan ke Kafka untuk dibaca banyak consumer.

| Event | Kapan terjadi | Sumber |
| --- | --- | --- |
| `call_created` | Sesi panggilan dibuat | Backend |
| `queued` | Masuk antrean | Queue service |
| `ringing` | Agen dipilih dan diberi notifikasi | Routing service |
| `answered` | Agen menerima panggilan | Signaling |
| `media_connected` | Audio tersambung, beserta tipe kandidat (direct/relay) | Klien via signaling |
| `verified` / `unverified` | Agen menandai hasil verifikasi | Aplikasi agen |
| `recording_consent_given` / `recording_consent_declined` | Nasabah menekan tombol persetujuan | Aplikasi nasabah |
| `recording_started` / `recording_stopped` | Media server mulai/berhenti merekam | Media server |
| `signaling_disconnected` / `signaling_reconnected` | Socket putus/tersambung lagi | Signaling |
| `media_disconnected` / `media_reconnected` | Jalur audio putus/pulih (termasuk pindah ke relay) | Klien via signaling |
| `ended` | Panggilan selesai, dengan alasan | Signaling/backend |

**Struktur baris event:** event ID, call ID, tipe event, aktor (nasabah, agen, sistem), payload JSON, dan cap waktu server.

**Consumer Kafka:** dashboard supervisor (diteruskan ke browser lewat SSE), audit, analitik waktu tunggu, dan notifikasi (misalnya verifikasi gagal). Kontrol agen tetap lewat Socket.IO karena butuh dua arah.

## Putus koneksi dan reconnect

Socket signaling dan jalur media putus secara terpisah, jadi keduanya dipantau dan dicatat terpisah. Bila keduanya putus bersamaan, socket dipulihkan dulu karena re-negosiasi media butuh signaling.

| Kondisi | Perilaku klien | Perilaku server |
| --- | --- | --- |
| Socket putus, media hidup | Audio tetap jalan; Socket.IO reconnect otomatis dengan backoff, lalu join ulang room call ID | Kirim status terbaru setelah join ulang; catat `signaling_disconnected`/`reconnected` |
| Media putus, socket hidup | Tampilkan "menyambung ulang"; ICE restart dan kirim offer baru; bila gagal, paksa relay lewat TURN | Teruskan offer/answer baru; catat `media_disconnected`/`reconnected` |
| Keduanya putus | Reconnect socket dulu, join ulang room, baru re-negosiasi media | Tahan sesi selama masa tenggang sebelum menandai panggilan gagal |
| Gagal melewati batas waktu | Akhiri panggilan dengan pesan jelas | Catat `ended` dengan alasan gagal koneksi; agen kembali tersedia |

**Mobile:** perhatikan aplikasi masuk background dan perpindahan Wi-Fi ke seluler, karena keduanya sering memutus koneksi.

**Web agen:** tampilkan indikator kondisi koneksi yang jelas.

**Deteksi direct vs relay:** panggil `getStats()` pada RTCPeerConnection (browser dan react-native-webrtc), ambil pasangan kandidat terpilih. Tipe `host` atau `srflx` berarti langsung, `relay` berarti lewat TURN. Tipe ini dicatat di event `media_connected` dan `media_reconnected`.

Batas waktu tenggang dan jumlah percobaan ditentukan bersama tim produk.

## Keamanan

Audio terenkripsi di jalur (DTLS-SRTP bawaan WebRTC), tetapi media server mendekripsinya untuk merekam, jadi media server dan storage rekaman diperlakukan sebagai zona paling sensitif.

- **Transport:** semua lewat TLS: HTTPS untuk API, WSS untuk Socket.IO, TURNS di port 5349.
- **Token sesi:** pendek, terikat call ID dan perangkat, diperiksa saat handshake Socket.IO; pesan penting (seperti `consent`) membawa nonce sekali pakai agar tidak bisa diulang.
- **Guest:** token guest tidak memberi akses data rekening sampai agen menandai `verified`.
- **TURN:** kredensial berbatas waktu dari backend (bukan statis), tidak di-hard-code di frontend; batasi relay hanya ke rentang alamat yang diperlukan.
- **Rate limit:** per sesi dan per perangkat di signaling dan API pembuatan sesi, untuk mencegah spam panggilan.
- **Rekaman:** dienkripsi saat disimpan, akses berbasis peran, setiap akses dicatat.
- **Event store:** append-only dengan cap waktu server sebagai jejak audit.
- **Insertable Streams / E2EE:** tidak dipakai karena bertentangan dengan rekaman di media server; bisa ditinjau ulang bila kebutuhan berubah.

## Deployment dan skalabilitas

Mulai dengan backend dan signaling dalam satu codebase Node.js, tetapi media server dan coturn selalu di service terpisah sejak hari pertama.

| Tahap | Backend + signaling | Media server | coturn | Data/event |
| --- | --- | --- | --- | --- |
| Awal | Satu proses Node.js (Express + Socket.IO) di VPS | 1 instance terpisah | 1 instance di VPS | PostgreSQL + Redis; Kafka opsional |
| Production | Signaling dipisah dari API; beberapa instance dengan Socket.IO Redis adapter dan sticky session | Beberapa instance di belakang load balancing per call ID | Beberapa instance, multi-region | PostgreSQL dengan replika, Redis HA, Kafka cluster |

- **Media server adalah titik kegagalan utama**, karena semua audio lewat sana; siapkan beberapa instance dan health check.
- **Bandwidth:** setiap panggilan lewat media server memakai bandwidth masuk dan keluar untuk dua sisi; panggilan yang juga di-relay TURN menambah beban di coturn.
- **Kapasitas:** tidak ada angka umum; ukur dengan panggilan uji dan pantau CPU serta bandwidth per instance sebelum menentukan batas.
- **Firewall:** buka port coturn (3478, 5349, dan rentang port relay) serta rentang port RTP media server.

## Hal yang perlu dikonfirmasi

- [ ] Pilih media server: mediasoup atau Janus.
- [ ] Pilih antrean: Redis atau RabbitMQ.
- [ ] Kafka sejak awal, atau mulai dari PostgreSQL saja lalu tambahkan Kafka saat consumer bertambah.
- [ ] Batas waktu antrean, masa tenggang reconnect, dan jumlah percobaan (tim produk).
- [ ] Kekuatan bukti persetujuan rekaman dan masa simpan rekaman (tim legal dan compliance, termasuk ketentuan OJK dan perlindungan data pribadi).
- [ ] Daftar pertanyaan verifikasi nasabah guest dan siapa yang berwenang menetapkannya.
