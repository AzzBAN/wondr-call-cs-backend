# Wondr In-App Call CS · ALP Database Kelompok 3

Ide: `In-App Call Customer Service di wondr by BNI` · Tema: `Perbankan` · Schema: `CS_APP @ FREEPDB1` · Awalan: tabel CS tanpa awalan, tabel core banking simulasi `CB_`, view `CS_` · Anggota: `<nama panggilan, peran>`

Repo ini berisi database ALP Kelompok 3 dari sesi 21-23 sekaligus **Backend Phase 1 & Phase 1.5** (`wondr Care` — In-App VoIP Call Center & Mini-Ticket System). Spesifikasi produk ada di [`docs/PRD.md`](docs/PRD.md), kontrak API lengkap untuk FE di [`docs/api-contract.md`](docs/api-contract.md), spesifikasi OpenAPI 3.0.3 di [`docs/openapi.yaml`](docs/openapi.yaml) (Swagger UI aktif di `http://localhost:3000/docs` saat non-production), spesifikasi database di [`db/docs/db-spec.md`](db/docs/db-spec.md), panduan realtime Socket.IO + `mediasoup-client` di [`docs/realtime-api.md`](docs/realtime-api.md), panduan migrasi di [`db/README.md`](db/README.md), dan setup TURN lokal di [`coturn/README.md`](coturn/README.md). Semua data simulasi: kode bertanda `SIM` dan `UJI`, email `example.com` / `dev.local`, tanpa data nasabah atau data internal bank.

## Menjalankan Backend (Phase 1 & 1.5)

Stack lokal terdiri dari 4 komponen yang berjalan terpisah:

| Layanan | Perintah | Port default | Keterangan |
| --- | --- | ---: | --- |
| **CS Backend** (Express 5 + Socket.IO + SSE) | `bun run dev` | `3000` | REST API `/api/**`, Socket.IO `/ws/signaling`, Supervisor SSE `/api/dashboard/stream` |
| **Wondr Core Simulator** (`core-sim/`) | `bun run dev:core` | `4000` | Wondr Auth RS256 JWKS (`/wondr/**`) & Core Banking (`/mb/**`) |
| **Media Server SFU** (`sfu/`, `mediasoup`) | `bun run dev:sfu` | `4100` (HTTP) + `44400` (RTC) | Audio router 2-leg (`Caller ↔ SFU ↔ Agent`) |
| **coturn** (`coturn/`, Docker) | `bun run turn:up` | `3478` (UDP/TCP) | STUN/TURN NAT relay lokal (HMAC-SHA1 dari `TURN_SECRET`) |
| **RustFS** (`rustfs/`, Docker, opsional) | `bun run storage:up` | `9000` (S3) + `9001` (console) | Penyimpanan S3 untuk rekaman panggilan terenkripsi (hanya bila `RECORDING_ENABLED=true`) |

Langkah cepat (setelah Oracle `CS_APP @ FREEPDB1` jalan):

```bash
# 1. Salin env dan isi DB_*, JWT_SECRET, TURN_SECRET, SFU_API_KEY
cp .env.example .env

# 2. Terapkan semua migrasi schema (otomatis baseline bila 00-run-all.sql sudah dijalankan)
bun run db:migrate
bun run db:status

# 3. Buat akun staf dev yang bisa login (agent1, agent2, supervisor, admin @dev.local)
DEV_STAFF_PASSWORD='DevPassword123!' bun run db:seed-dev-staff

# 4. Jalankan coturn lokal (Docker Desktop)
bun run turn:up

# 5. Jalankan core-sim + SFU + backend sekaligus
bun run dev:all

# Verifikasi test & typecheck (tidak butuh Oracle atau .env)
bun run typecheck
bun test
```

Koleksi Postman siap pakai (sudah memakai Bearer JWT untuk Agent, Supervisor, Admin, Customer Wondr, Guest, dan Call Token) tersedia di [`postman/wondr-call-cs.postman_collection.json`](postman/wondr-call-cs.postman_collection.json).

### Perekaman panggilan (opsional)

Panggilan direkam **hanya** setelah penelepon menekan Tombol 1 (persetujuan `GIVEN`). SFU merekam kedua sisi, lalu menyerahkan file ke backend lewat jaringan internal; backend mengenkripsi file (AES-256-GCM) sebelum disimpan di RustFS, dan memutarnya kembali hanya untuk `SUPERVISOR` lewat tautan singkat yang diaudit. Indikator REC di aplikasi dan workspace agent mengikuti event Socket.IO `recording_state`.

```bash
# 1. Isi RUSTFS_*, S3_*, RECORDING_ENCRYPTION_KEYS, RECORDING_ACTIVE_KEY_ID, SFU_WEBHOOK_KEY di .env
#    dan RECORDING_ENABLED=true (perintah pembuatan kunci: docs/rustfs-setup.md §3.1)
# 2. Jalankan RustFS lokal + buat bucket call-recordings
bun run storage:up
# 3. Jalankan ulang bun run dev:all; log backend: "Recording storage ready (bucket call-recordings)"
```

Panduan lengkap (konfigurasi, verifikasi, hardening produksi, rotasi kunci, retensi, ukuran, troubleshooting): [`docs/rustfs-setup.md`](docs/rustfs-setup.md). Uji end-to-end: `bun run e2e:recording` (butuh Oracle sekali pakai di port 1522, RustFS, Chrome for Testing, ffmpeg).

> **Keamanan:** path `/internal/**` (webhook SFU → backend untuk mengunggah rekaman) **tidak boleh** dibuka lewat reverse proxy / ingress publik. Hanya SFU di jaringan internal yang boleh mengaksesnya; publikasikan hanya `/api/**`, `/health*`, dan `/ws/signaling`.

## Alur project

Hasil tiap sesi masuk ke repo ini, lalu repo diserahkan ke sesi backend:

```mermaid
---
config:
  look: classic
  flowchart:
    wrappingWidth: 260
---
flowchart LR
  s21["Sesi 21<br/>Tahap 1<br/>ERD + data dictionary"]
  s22["Sesi 22<br/>Tahap 2<br/>tabel + data contoh"]
  s23["Sesi 23<br/>Tahap 3<br/>laporan + index"]
  s24["Sesi 24<br/>16.00<br/>presentasi group"]
  be["Sesi backend<br/>Spring Boot"]
  s21 -->|data dictionary| s22
  s22 -->|tabel + data| s23
  s23 -->|README + bukti cek| s24
  s24 -->|repo group| be
  style s21 fill:#1C4587,color:#fff,stroke:#1C4587
  style s22 fill:#F06634,color:#fff,stroke:#F06634
  style s23 fill:#1C4587,color:#fff,stroke:#1C4587
  style s24 fill:#F06634,color:#fff,stroke:#F06634
  style be fill:#1C4587,color:#fff,stroke:#1C4587
```

## Masalah dan pengguna

**Ide:** fitur **In-App Call Customer Service** di wondr by BNI. Nasabah menelepon CS lewat panggilan suara di dalam aplikasi, tanpa pulsa dan tanpa keluar dari wondr. Sistem menyediakan antrean, distribusi ke agent yang tersedia, verifikasi identitas lewat core banking, blokir kartu, lapor fraud, dan audit trail. Nasabah yang tidak bisa login tetap bisa menelepon sebagai tamu (guest call).

Masalah yang diselesaikan (ringkasan [`db/docs/product-brief.md`](db/docs/product-brief.md)):

- Akses CS harus praktis: tanpa keluar dari wondr dan tanpa pulsa.
- Nasabah yang gagal login tetap butuh bantuan, mis. untuk blokir kartu yang hilang.
- Panggilan perlu antrean dan distribusi agent yang teratur; kasus darurat (`BLOCK_CARD`, `FRAUD_REPORT`, `FAILED_TRANSACTION`) didahulukan.
- Agent hanya boleh bertindak atas rekening atau kartu setelah identitas penelepon terverifikasi.
- Semua aktivitas selama panggilan harus tercatat untuk audit.

| Posisi ide | Isi |
| --- | --- |
| Jenis ide | `Integrasi produk BNI yang sudah ada` (fitur baru di wondr by BNI) |
| Produk BNI yang dikaitkan | wondr by BNI (aplikasi dan login nasabah) dan core banking BNI (data nasabah, rekening, kartu) |
| Titik integrasi di database | `CUSTOMER.wondr_user_id` dan `CUSTOMER.cif_number` (identitas dari token wondr); tabel `CB_CUSTOMER`, `CB_ACCOUNT`, `CB_CARD`, `CB_REFRESH_TOKEN` (simulasi core banking dan login wondr); `CB_CARD.blocked_channel = 'CS_CALL'` dan `CB_CARD.source_ref` = `CALL_SESSION.call_uuid` (jejak blokir kartu dari panggilan CS) |

Integrasi disimulasikan di database group dengan data `SIM`, tanpa API atau data nasabah sungguhan. `CUSTOMER` dan `CB_CUSTOMER` tidak dihubungkan FK; keduanya dicocokkan lewat `cif_number`, sama seperti dua sistem terpisah yang berbicara lewat API.

| Pengguna | Kebutuhan |
| --- | --- |
| Nasabah (login) | Menelepon CS dari wondr dengan identitas dari token login, tanpa verifikasi ulang |
| Nasabah (tamu) | Menelepon CS walau gagal login, lalu diverifikasi agent untuk aksi protektif (blokir kartu, lapor fraud) |
| Agent (`STAFF_USER.role = 'AGENT'`) | Menerima panggilan dari antrean, mengatur status ketersediaan, memverifikasi penelepon, memblokir kartu, mencatat catatan panggilan |
| Admin (`STAFF_USER.role = 'ADMIN'`) | Mengelola akun staf dan agent, memantau antrean dan laporan dashboard |

## Fitur MVP

1. **Staff login** dengan role `AGENT` dan `ADMIN` (`STAFF_USER`).
2. **Authenticated call:** nasabah yang login di wondr menelepon dengan token wondr (`CB_CUSTOMER`, `CB_REFRESH_TOKEN`, `CUSTOMER`, `CALL_SESSION`).
3. **Guest call:** nasabah yang belum login menelepon lewat guest session dengan satu tombol per alasan panggilan; `guest_name` dan `guest_phone` opsional (`CALL_SESSION`).
4. **Antrean panggilan:** urut `queued_at`, panggilan `BLOCK_CARD`, `FRAUD_REPORT`, dan `FAILED_TRANSACTION` didahulukan (`CALL_SESSION`).
5. **Manajemen agent:** akun agent dan status `OFFLINE`, `AVAILABLE`, `BUSY`, `AWAY` (`STAFF_USER`, `AGENT`).
6. **Distribusi otomatis:** panggilan diberikan ke agent `AVAILABLE` yang paling lama idle (`AGENT.status_changed_at`).
7. **Verifikasi nasabah:** tanggal lahir dan nama ibu kandung dicocokkan di core banking; sistem CS hanya menyimpan hasilnya (`CB_CUSTOMER`, `CALL_SESSION.verification_status`).
8. **Blokir kartu:** agent meneruskan permintaan blokir ke core banking setelah penelepon terverifikasi (`CB_ACCOUNT`, `CB_CARD`). Untuk tamu, agent juga harus mencocokkan transaksi terakhir penelepon sebelum blokir kartu atau lapor fraud (`CB_TRANSACTION`).
9. **Status panggilan:** `QUEUED` → `RINGING` → `ONGOING` → `ENDED`, atau berakhir `MISSED`, `CANCELLED`, `FAILED` (`CALL_SESSION`).
10. **Riwayat dan audit trail:** setiap perubahan status, verifikasi, dan aksi kartu dicatat (`CALL_EVENT`).

## Cara menjalankan

1. Pastikan container `oracle-alp` jalan (`docker ps` menunjukkan `(healthy)`).
2. Sekali saja, buat schema `CS_APP` sebagai SYSDBA dari terminal (script akan menanyakan password baru):

   ```bash
   docker cp db/setup/01-cs-app.sql oracle-alp:/tmp/01-cs-app.sql
   docker exec -it oracle-alp sqlplus / as sysdba "@/tmp/01-cs-app.sql"
   ```

3. Buka `db/00-run-all.sql` di VS Code, pasang koneksi `CS_APP @ FREEPDB1` (port 1521), tekan **F5**.
4. Hasil akhir jumlah baris (data `SIM` dari `02-seed.sql` + data `UJI` dari `04-test-data.sql`):

   | Tabel | Jumlah baris | Keterangan |
   | --- | ---: | --- |
   | `STAFF_USER` | 22 | 20 agent + 2 admin |
   | `AGENT` | 20 | |
   | `CUSTOMER` | 1.000 | 500 `SIM` + 500 `UJI` |
   | `CALL_SESSION` | 55.000 | 5.000 `SIM` (4.000 login, 1.000 tamu) + 50.000 `UJI` |
   | `CALL_EVENT` | 13.969 | |
   | `CB_CUSTOMER` | 550 | |
   | `CB_ACCOUNT` | 650 | |
   | `CB_CARD` | 500 | |
   | `CB_REFRESH_TOKEN` | 600 | aktif, kedaluwarsa, dicabut, dan dirotasi |

5. Test aturan data: `db/03-test-invalid.sql`, **F5**. Keenam perintah harus ditolak; script diakhiri `ROLLBACK`.
6. Test transaksi: `db/06-transaksi.sql`, **F5**. Skenario A (`COMMIT`) hanya berefek sekali; jalankan `00-run-all.sql` lagi untuk mengulang.

Isi folder `db/` dan urutan yang dipanggil `00-run-all.sql`:

```mermaid
---
config:
  look: classic
  flowchart:
    wrappingWidth: 260
---
flowchart TB
  run["00-run-all.sql · F5"]
  run -->|1| f01["01-ddl.sql<br/>9 tabel + constraint · sesi 22"]
  run -->|2| f02["02-seed.sql<br/>data SIM · sesi 22"]
  run -->|3| f04["04-test-data.sql<br/>50.000 panggilan UJI · sesi 23"]
  run -->|4| f05["05-laporan.sql<br/>4 view CS_ · sesi 23"]
  run -->|5| f07["07-index.sql<br/>index + plan · sesi 23"]
  subgraph sendiri["Dijalankan sendiri, tidak lewat 00-run-all.sql"]
    f00["setup/01-cs-app.sql<br/>buat schema CS_APP · SYSDBA"]
    f03["03-test-invalid.sql<br/>harus ditolak · sesi 22"]
    f06["06-transaksi.sql<br/>COMMIT dan ROLLBACK · sesi 23"]
  end
  f04 ~~~ sendiri
  style sendiri fill:#EEF3FA,stroke:#1C4587,color:#1B3868
  style run fill:#1C4587,color:#fff,stroke:#1C4587
  style f01 fill:#1C4587,color:#fff,stroke:#1C4587
  style f02 fill:#1C4587,color:#fff,stroke:#1C4587
  style f04 fill:#F06634,color:#fff,stroke:#F06634
  style f05 fill:#F06634,color:#fff,stroke:#F06634
  style f07 fill:#F06634,color:#fff,stroke:#F06634
  style f00 fill:#1C4587,color:#fff,stroke:#1C4587
  style f03 fill:#1C4587,color:#fff,stroke:#1C4587
  style f06 fill:#F06634,color:#fff,stroke:#F06634
```

## ERD

ERD ada di `db/docs/erd.drawio.png` (bisa dibuka dan diedit di VS Code dengan ekstensi Draw.io); detail kolom ada di [`db/docs/data-dictionary.md`](db/docs/data-dictionary.md).

![ERD](db/docs/erd.drawio.png)

Database terdiri dari dua kelompok tabel. Kelompok **CS** (`STAFF_USER`, `AGENT`, `CUSTOMER`, `CALL_SESSION`, `CALL_EVENT`) adalah milik aplikasi CS. Kelompok **core banking simulasi** (`CB_*`) mewakili data wondr dan core banking BNI yang di produksi berada di sistem lain. Entity pusatnya `CALL_SESSION`.

| Relasi | Arti |
| --- | --- |
| `STAFF_USER 1:0..1 AGENT` | Akun staf ber-role `AGENT` punya satu profil agent (kode pegawai, status ketersediaan); admin tidak punya |
| `CUSTOMER 1:N CALL_SESSION` | Satu nasabah bisa menelepon berkali-kali; `customer_id` boleh kosong untuk tamu yang belum terverifikasi |
| `AGENT 1:N CALL_SESSION` (`agent_id`) | Satu agent menangani banyak panggilan; wajib terisi mulai status `RINGING` |
| `AGENT 1:N CALL_SESSION` (`verified_by`) | Agent yang memverifikasi identitas penelepon tamu |
| `CALL_SESSION 1:N CALL_EVENT` | Setiap panggilan punya jejak audit: dibuat, berdering, dijawab, diverifikasi, kartu diblokir, selesai |
| `STAFF_USER 1:N CALL_EVENT` (`actor_id`) | Staf yang melakukan aksi; kosong jika pelakunya `SYSTEM` atau `CALLER` |
| `CB_CUSTOMER 1:N CB_ACCOUNT` | Satu nasabah core banking punya banyak rekening |
| `CB_ACCOUNT 1:N CB_CARD` | Satu rekening punya banyak kartu; kepemilikan kartu dicek lewat rekening (`CB_CARD → CB_ACCOUNT → CB_CUSTOMER`) |
| `CB_CUSTOMER 1:N CB_REFRESH_TOKEN` | Satu nasabah punya banyak sesi login wondr (per device) |
| `CB_REFRESH_TOKEN 1:0..1 CB_REFRESH_TOKEN` (`replaced_by`) | Rotasi token: token lama menunjuk token penggantinya |
| `CUSTOMER ~ CB_CUSTOMER` (`cif_number`, tanpa FK) | Data CS dan core banking dicocokkan lewat CIF, seperti integrasi lewat API |

## Aturan data penting

Semua aturan ada di `db/01-ddl.sql` dan diuji di `db/03-test-invalid.sql`.

| Aturan | Constraint | Alasan bisnis |
| --- | --- | --- |
| Role staf hanya `AGENT` atau `ADMIN` | `ck_staff_user_role` | Hak akses dashboard ditentukan role; nilai lain tidak punya arti |
| Email staf unik | `qu_staff_user_email` | Email dipakai untuk login; dua akun dengan email sama membuat login ambigu |
| Panggilan `AUTHENTICATED` wajib punya `customer_id` | `ck_call_session_auth_cust` | Nasabah login sudah dikenali dari token wondr, jadi harus tertaut ke `CUSTOMER` |
| Status `VERIFIED` wajib punya `verified_by` dan `verified_at` | `ck_call_session_verified` | Verifikasi identitas harus bisa diaudit: siapa agent-nya dan kapan |
| Status `RINGING` dan seterusnya wajib punya agent; status final wajib punya `ended_at` dan `ended_by` | `ck_call_session_agent`, `ck_call_session_ended_at`, `ck_call_session_ended_by_req` | Tidak ada panggilan "melayang" tanpa penanggung jawab atau tanpa waktu selesai |
| Kartu `BLOCKED` wajib punya `blocked_at`, `blocked_reason`, `block_ref`, `blocked_channel` | `ck_cb_card_blocked_fields` | Setiap blokir kartu harus bisa dilacak: kapan, kenapa, nomor referensi, dan dari kanal apa |
| Pelaku event `AGENT`/`ADMIN` wajib punya `actor_id`; `SYSTEM`/`CALLER` tidak boleh | `ck_call_event_actor_id` | Audit trail harus menunjuk staf yang benar-benar melakukan aksi |
| Nasabah yang punya riwayat panggilan tidak bisa dihapus | `fk_call_session_customer_id` | Riwayat panggilan adalah bukti audit |

## Peta fitur → tabel → query

Endpoint `/wondr/**` dan `/mb/**` mengikuti kontrak API di [`../docs/db-spec.md`](../docs/db-spec.md) bagian 9; endpoint `/api/**` lainnya adalah usulan untuk backend CS.

| Fitur MVP | Tabel | Query / pola | Endpoint usulan |
| --- | --- | --- | --- |
| Staff login + role | `STAFF_USER` | `SELECT id, password_hash, role FROM STAFF_USER WHERE email = :email AND is_active = 1` | `POST /api/auth/login` |
| Login wondr (simulasi) | `CB_CUSTOMER`, `CB_REFRESH_TOKEN` | `SELECT ... WHERE phone = :phone`; `INSERT` token baru, `UPDATE` token lama `revoked_at`, `replaced_by` | `POST /wondr/auth/login`, `POST /wondr/auth/refresh` |
| Authenticated call | `CUSTOMER`, `CALL_SESSION`, `CALL_EVENT` | `MERGE INTO CUSTOMER ... ON (cif_number)`, lalu `INSERT CALL_SESSION` (`QUEUED`, `LOGGED_IN`) + `INSERT CALL_EVENT 'CREATED'` | `POST /api/calls` |
| Guest call | `CALL_SESSION`, `CALL_EVENT` | `INSERT CALL_SESSION` (`GUEST`, `UNVERIFIED`, `customer_id NULL`) + `INSERT CALL_EVENT 'CREATED'` | `POST /api/guest/session`, lalu `POST /api/calls` |
| Antrean | `CALL_SESSION` | `WHERE status = 'QUEUED' ORDER BY CASE WHEN call_reason IN ('BLOCK_CARD','FRAUD_REPORT','FAILED_TRANSACTION') THEN 0 ELSE 1 END, queued_at FETCH FIRST 1 ROW ONLY` | `GET /api/calls/{uuid}/queue-position` |
| Manajemen agent | `STAFF_USER`, `AGENT` | `INSERT STAFF_USER` + `INSERT AGENT`; `UPDATE AGENT SET availability = :a, status_changed_at = ...` | `POST /api/admin/agents`, `PATCH /api/agents/me/availability` |
| Distribusi otomatis | `AGENT`, `CALL_SESSION` | `SELECT user_id FROM AGENT WHERE availability = 'AVAILABLE' ORDER BY status_changed_at FETCH FIRST 1 ROW ONLY`, lalu conditional `UPDATE` agent → `BUSY` dan call → `RINGING` | Internal (dipicu saat call masuk atau agent `AVAILABLE`) |
| Verifikasi nasabah | `CB_CUSTOMER`, `CUSTOMER`, `CALL_SESSION`, `CALL_EVENT` | Core banking: `SELECT cif_number ... WHERE phone = :p AND birth_date = :d AND mother_maiden_name = :m`; CS: `UPDATE CALL_SESSION SET verification_status = 'VERIFIED', verified_by, verified_at, customer_id` + `INSERT CALL_EVENT 'VERIFIED'`; maksimal 3 `VERIFICATION_FAILED` | `POST /api/calls/{uuid}/verify` → `POST /mb/customers/verify` |
| Blokir kartu | `CB_ACCOUNT`, `CB_CARD`, `CALL_EVENT` | `SELECT k.* FROM CB_CARD k JOIN CB_ACCOUNT a ON a.id = k.account_id JOIN CB_CUSTOMER c ON c.id = a.customer_id WHERE c.cif_number = :cif`; `UPDATE CB_CARD SET status = 'BLOCKED', blocked_at, blocked_reason, block_ref, blocked_channel = 'CS_CALL', source_ref = :callUuid` + `INSERT CALL_EVENT 'CARD_BLOCKED'` | `GET /api/calls/{uuid}/cards`, `POST /api/calls/{uuid}/cards/{id}/block` → `POST /mb/cards/{id}/block` |
| Status panggilan | `CALL_SESSION`, `CALL_EVENT` | `UPDATE CALL_SESSION SET status = ... WHERE call_uuid = :u AND status = :lama` + `INSERT CALL_EVENT` dalam satu transaksi (contoh di `06-transaksi.sql`) | `POST /api/calls/{uuid}/answer`, `/end`, `/cancel` |
| Riwayat dan audit trail | `CALL_SESSION`, `CALL_EVENT` | `CS_QUERY_UTAMA`: `WHERE customer_id = :id AND queued_at >= :dari AND queued_at < :sampai`; `SELECT * FROM CALL_EVENT WHERE call_id = :id ORDER BY created_at` | `GET /api/customers/{cif}/calls?from=&to=`, `GET /api/calls/{uuid}/events` |
| Dashboard admin | `CUSTOMER`, `CALL_SESSION` | `CS_LAP_RINGKASAN`; statistik hari ini `GROUP BY status` | `GET /api/admin/dashboard/summary` |

## Laporan untuk dashboard

View ada di `db/05-laporan.sql`. Hasil di bawah diambil dari database setelah `00-run-all.sql` (2 Desember 2026).

**`CS_LAP_RINGKASAN`**: jumlah panggilan dan rata-rata durasi per nasabah `SIM` per status. Hasilnya 939 baris untuk 472 nasabah; contoh dan total per status:

| `cif_number` | `full_name` | `status` | `total_panggilan` | `rata_rata_detik` |
| --- | --- | --- | ---: | ---: |
| `SIM-CIF-01` | Nadia Putri | `QUEUED` | 1 | |
| `SIM-CIF-02` | Andi Pratama | `ENDED` | 1 | 300 |

| Status (total semua nasabah `SIM`) | Panggilan | Rata-rata durasi |
| --- | ---: | ---: |
| `ENDED` | 3.485 | 300 detik |
| `MISSED` | 498 | |
| `ONGOING` | 5 | |
| `QUEUED` | 13 | |

| View | Hasil |
| --- | --- |
| `CS_LAP_TANPA_PASANGAN` | 1 baris: `SIM-CIF-04` Dimas Saputra (nasabah core banking tanpa rekening) |
| `CS_CEK_VALIDASI` | 0 baris |
| `CS_QUERY_UTAMA` | 6 baris: panggilan `UJI-CIF-0001` di Maret 2026 (`UJI-032501`, `UJI-009001`, `UJI-031001`, `UJI-007501`, `UJI-029501`, `UJI-006001`), semua `GENERAL` / `MISSED` |

## Pertanyaan bisnis

| Pertanyaan | Dijawab oleh |
| --- | --- |
| Berapa panggilan tiap nasabah per status, dan berapa lama rata-rata panggilan yang selesai? | `CS_LAP_RINGKASAN` |
| Nasabah core banking mana yang belum punya rekening, sehingga tidak punya kartu yang bisa diblokir lewat CS? | `CS_LAP_TANPA_PASANGAN` |
| Adakah data yang melanggar aturan bisnis yang tidak dijaga constraint: profil agent dengan role bukan `AGENT`, urutan waktu panggilan terbalik, kartu diblokir sebelum penelepon terverifikasi, kartu `ACTIVE` yang masih menyimpan data blokir? | `CS_CEK_VALIDASI` |
| Apa saja panggilan satu nasabah dalam satu bulan (layar riwayat panggilan)? | `CS_QUERY_UTAMA` + index `cs_idx_call_customer_queued` |

## Bukti cek

| Cek | Skor |
| --- | --- |
| `cek-erd.mjs` (sesi 21) | 53 / 80 |
| `cek-lab.sql` sesi 22 | Belum dijalankan |
| `cek-lab.sql` sesi 23 | Belum dijalankan |
| `03-test-invalid.sql` | 6 dari 6 ditolak: `ORA-02290` `ck_staff_user_role`, `ORA-00001` `qu_staff_user_email`, `ORA-02292` `fk_call_session_customer_id`, `ORA-02290` `ck_call_session_verified`, `ORA-02290` `ck_cb_card_blocked_fields`, `ORA-02291` `fk_call_event_call_id` |
| `00-run-all.sql` dua kali berturut-turut | Belum dicek |
| Plan query utama | cost 241 (`TABLE ACCESS FULL CALL_SESSION`) → 7 (`INDEX RANGE SCAN CS_IDX_CALL_CUSTOMER_QUEUED`) |

Catatan `cek-erd.mjs` (`node <folder-cek>/cek-erd.mjs db/docs/erd.drawio.png db/docs/data-dictionary.md`): poin hilang terutama di tipe data (3/10), penamaan (2/5), dan kecocokan data dictionary dengan ERD (3/15). Di ERD, nama tipe menempel dengan nama kolom (mis. `IDNUMBER(19)`), `CUSTOMER` muncul dua kali, dan tabel core banking masih bernama `ACCOUNT`, `CARD`, `REFRESH_TOKEN` (di DDL: `CB_ACCOUNT`, `CB_CARD`, `CB_REFRESH_TOKEN`).

## Alur presentasi (5 menit)

1. Masalah, ide (In-App Call CS di wondr by BNI), dan fitur MVP (30 detik).
2. ERD: entity pusat `CALL_SESSION`, pemisahan tabel CS dan core banking `CB_*`, tabel user + role `STAFF_USER`, satu aturan data penting (`ck_cb_card_blocked_fields` atau `ck_call_session_verified`).
3. Demo: `00-run-all.sql`, satu perintah dari `03-test-invalid.sql`, view `CS_LAP_RINGKASAN`.
4. Peta fitur: `POST /api/auth/login`, `POST /api/calls`, `POST /api/calls/{uuid}/verify`.

## Checklist sebelum presentasi

- [ ] `00-run-all.sql` jalan dua kali berturut-turut tanpa error, di laptop yang dipakai presentasi.
- [ ] ERD punya tabel user + role (`STAFF_USER.role`); ERD dan data dictionary sama dengan tabel di database. Belum sama: lihat catatan `cek-erd.mjs` di atas, serta `CB_CARD` di data dictionary masih ber-FK `customer_id` (di DDL `account_id`).
- [ ] Bagian "Perubahan dari starter" di `docs/starter-changes.md` terisi (file belum ada).
- [x] `03-test-invalid.sql` minimal 3 perintah ditolak, kode ORA dicatat di komentar.
- [x] Empat view Lab 23 ada; `CS_CEK_VALIDASI` 0 baris.
- [ ] Bagian "Bukti cek" terisi (skor `cek-lab.sql` sesi 22 dan 23 belum ada).
- [x] Posisi ide terhadap produk BNI terisi dan titik integrasinya ada di ERD.
- [ ] Nama anggota dan peran di baris pembuka README terisi.
