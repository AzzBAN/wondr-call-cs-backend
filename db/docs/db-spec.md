# Spesifikasi Database: In-App Call CS (fitur di dalam Wondr)

Database: Oracle (12c ke atas, termasuk Oracle Database 23ai Free dan Autonomous Database).
Migrasi schema: Flyway.

## 1. Konteks dan batas sistem

Fitur Call CS adalah **modul di dalam aplikasi Wondr**, bukan aplikasi terpisah. Konsekuensinya:

- Nasabah **tidak punya akun** di sistem CS. Nasabah yang login dikenali dari **token Wondr**. Sistem CS tidak menyimpan password nasabah.
- Data verifikasi nasabah (tanggal lahir, nama ibu kandung) dan data kartu **milik core banking**. Sistem CS hanya bertanya lewat API dan menerima jawaban cocok/tidak cocok.
- Hanya staf bank (agent, admin) yang punya akun di sistem CS.

Autentikasi nasabah dan core banking dijalankan oleh **Wondr Core Service** yang memiliki schema database sendiri.

```mermaid
flowchart LR
  W[Wondr App<br/>+ modul Call CS] -->|login| A[Wondr Auth]
  W -->|token Wondr / guest token| B[Backend CS]
  D[Dashboard Agent] --> B
  B -->|verifikasi, kartu| C[Core Banking]
  B --- S1[(Schema CS_APP)]
  A --- S2[(Schema WONDR_CORE)]
  C --- S2
```

| Schema | Pemilik | Isi |
|---|---|---|
| `CS_APP` | Backend CS | Staf, nasabah (salinan minimal), panggilan, audit |
| `WONDR_CORE` | Wondr Core Service (Wondr Auth + Core Banking) | Data nasabah lengkap, login nasabah, rekening, kartu |

**Tidak ada FK antar schema.** Kedua sistem hanya terhubung lewat `cif_number` dan panggilan API. Batas ini sengaja dibuat supaya Wondr Core Service bisa diganti dengan sistem bank lain tanpa mengubah database CS.

Disarankan Wondr Core Service dibuat sebagai project Spring Boot kecil yang terpisah, dengan Flyway-nya sendiri. Jika digabung ke project backend CS, tetap pisahkan package dan schema-nya.

## 2. Daftar tabel

### Schema `CS_APP`

| Tabel | Kelompok | Fase | Isi |
|---|---|---|---|
| `STAFF_USER` | Akun | MVP | Akun staf bank: agent dan admin (root parent) |
| `AGENT` | Akun | MVP | Data agent dan status ketersediaan |
| `CUSTOMER` | Nasabah | MVP | Salinan minimal nasabah yang pernah menelepon (root parent) |
| `CALL_SESSION` | Panggilan | MVP | 1 baris = 1 panggilan |
| `CALL_EVENT` | Panggilan | MVP | Audit trail panggilan |
| `CALL_FEEDBACK` | Panggilan | Fase 2 | Rating setelah panggilan |
| `CALL_QUALITY` | Panggilan | Fase 2 | Kualitas jaringan dan kuota terpakai |
| `CALL_RECORDING` | Panggilan | Fase 2 | Metadata rekaman |

### Schema `WONDR_CORE`

| Tabel | Fase | Isi |
|---|---|---|
| `CUSTOMER` | MVP | Data nasabah, login Wondr, dan data verifikasi |
| `ACCOUNT` | MVP | Rekening nasabah |
| `CARD` | MVP | Kartu debit per rekening yang bisa diblokir |
| `TRANSACTION` | V11 | Transaksi rekening untuk pengecekan transaksi tamu. Nama tabel di skema gabungan: `CB_TRANSACTION`. |
| `REFRESH_TOKEN` | MVP | Sesi login Wondr nasabah (rotasi refresh token) |

`CUSTOMER` ada di kedua schema dengan isi berbeda. `CS_APP.CUSTOMER` hanya salinan minimal (CIF, nama, no HP), sedangkan `WONDR_CORE.CUSTOMER` adalah data nasabah lengkap. Oracle mengizinkan nama tabel dan constraint yang sama di schema berbeda. Di teks, nama schema ditulis jika bisa tertukar.

## 3. ERD

### `CS_APP`

```mermaid
erDiagram
  STAFF_USER ||--o| AGENT : agent
  CUSTOMER |o--o{ CALL_SESSION : menelepon
  AGENT |o--o{ CALL_SESSION : menangani
  CALL_SESSION ||--o{ CALL_EVENT : riwayat
  CALL_SESSION ||--o| CALL_FEEDBACK : rating
  CALL_SESSION ||--o{ CALL_QUALITY : kualitas
  CALL_SESSION ||--o| CALL_RECORDING : rekaman
```

- Ada **dua root parent**: `STAFF_USER` (sisi bank) dan `CUSTOMER` (sisi nasabah).
- Relasi `CUSTOMER` ke `CALL_SESSION` opsional, karena panggilan tamu yang belum diverifikasi belum punya `customer_id`.
- FK sekunder (`CALL_SESSION.verified_by`, `CALL_EVENT.actor_id`, `CALL_RECORDING.uploaded_by`) tidak digambar supaya diagram tetap ringkas.

### `WONDR_CORE`

```mermaid
erDiagram
  CUSTOMER ||--o{ ACCOUNT : punya
  ACCOUNT ||--o{ CARD : punya
  ACCOUNT ||--o{ TRANSACTION : punya
  CUSTOMER ||--o{ REFRESH_TOKEN : login
```

- Kartu terikat ke rekening, bukan langsung ke nasabah. Kepemilikan kartu oleh CIF dicek lewat `CARD → ACCOUNT → CUSTOMER`.
- MVP hanya mendukung kartu debit dan rekening perorangan (1 rekening = 1 nasabah, tanpa joint account).

## 4. Konvensi

| Aturan | Isi |
|---|---|
| Primary key | `id NUMBER(19)` identity. Tabel 1:1 (`AGENT`, `CALL_FEEDBACK`, `CALL_RECORDING`) memakai PK dari parent-nya. |
| ID eksternal | `cif_number` dan `wondr_user_id` disimpan sebagai `VARCHAR2`, bukan FK |
| Waktu | `TIMESTAMP` dalam UTC, default `SYS_EXTRACT_UTC(SYSTIMESTAMP)`. Dikonversi ke WIB di aplikasi. |
| `created_at` | Ada di semua tabel, sehingga tidak ditulis ulang di kamus data |
| Boolean | `NUMBER(1)` berisi 0/1 |
| Enum | `VARCHAR2` huruf besar + `CHECK`, cocok dengan `@Enumerated(EnumType.STRING)` |
| Nama constraint | `pk_`, `fk_`, `uq_`, `ck_`, `ix_` (index), `ux_` (unique index) |
| Hapus data | Tanpa delete fisik untuk akun dan panggilan (soft delete lewat `is_active`) dan tanpa `ON DELETE CASCADE` |

## 5. Kamus data: `CS_APP`

### STAFF_USER: akun staf bank (root parent)

| Kolom | Tipe | Wajib | Keterangan |
|---|---|---|---|
| id | NUMBER(19) | Ya | PK |
| full_name | VARCHAR2(100) | Ya | Nama lengkap |
| email | VARCHAR2(150) | Ya | Untuk login dashboard. Unik dan wajib huruf kecil. |
| password_hash | VARCHAR2(100) | Ya | Hash BCrypt. Di produksi biasanya diganti SSO internal bank. |
| role | VARCHAR2(20) | Ya | `AGENT`, `ADMIN` |
| is_active | NUMBER(1) | Ya | 1 = aktif, 0 = nonaktif. Default 1. |
| last_login_at | TIMESTAMP | Tidak | Waktu login terakhir |
| updated_at | TIMESTAMP | Ya | Diisi backend setiap kali update |

### AGENT: data agent (1:1 dengan STAFF_USER ber-role AGENT)

| Kolom | Tipe | Wajib | Keterangan |
|---|---|---|---|
| user_id | NUMBER(19) | Ya | PK + FK ke `STAFF_USER.id` |
| employee_code | VARCHAR2(20) | Ya | Nomor pegawai, unik. Dibuat database (V10): `AGT-000001`, `AGT-000002`, ... |
| availability | VARCHAR2(20) | Ya | `OFFLINE`, `AVAILABLE`, `BUSY`, `AWAY`. Default `OFFLINE`. |
| status_changed_at | TIMESTAMP | Ya | Dipakai untuk memilih agent yang paling lama idle |

### CUSTOMER: salinan minimal nasabah (root parent)

Baris dibuat atau diperbarui (*upsert* berdasarkan `cif_number`) dari dua jalur:

1. Nasabah login menelepon: data diambil dari klaim token Wondr.
2. Tamu berhasil diverifikasi: data diambil dari respons verifikasi core banking.

| Kolom | Tipe | Wajib | Keterangan |
|---|---|---|---|
| id | NUMBER(19) | Ya | PK |
| cif_number | VARCHAR2(20) | Ya | Nomor nasabah (CIF), unik. Kunci penghubung ke core banking. |
| wondr_user_id | VARCHAR2(64) | Tidak | ID akun Wondr (klaim `sub`), unik. NULL jika nasabah belum punya akun Wondr. |
| full_name | VARCHAR2(100) | Ya | Untuk ditampilkan di dashboard agent |
| phone | VARCHAR2(20) | Tidak | No HP terdaftar terakhir yang diketahui |
| updated_at | TIMESTAMP | Ya | Waktu sinkron terakhir dari token/core banking |

Tabel ini **tidak menyimpan** password, tanggal lahir, nama ibu kandung, atau data kartu.

### CALL_SESSION: satu panggilan

| Kolom | Tipe | Wajib | Keterangan |
|---|---|---|---|
| id | NUMBER(19) | Ya | PK |
| call_uuid | VARCHAR2(36) | Ya | ID publik yang dipakai di API/WebSocket, unik |
| caller_type | VARCHAR2(20) | Ya | `AUTHENTICATED` (token Wondr), `GUEST` (guest token). Tidak berubah setelah dibuat. |
| customer_id | NUMBER(19) | Kondisional | FK ke `CUSTOMER`. NULL untuk tamu yang belum diverifikasi. |
| device_id | VARCHAR2(64) | Ya | Untuk `AUTHENTICATED` diambil dari token Wondr. Untuk `GUEST` dikirim app dan tidak terverifikasi. |
| guest_name | VARCHAR2(100) | Tidak | Opsional. Diisi tamu, belum terverifikasi. |
| guest_phone | VARCHAR2(20) | Tidak | Untuk telepon balik jika panggilan putus |
| call_reason | VARCHAR2(30) | Ya | `GENERAL`, `LOGIN_ISSUE`, `BLOCK_CARD`, `FRAUD_REPORT`, `FAILED_TRANSACTION` |
| verification_status | VARCHAR2(20) | Ya | `LOGGED_IN`, `UNVERIFIED`, `VERIFIED`, `FAILED` |
| verified_by | NUMBER(19) | Kondisional | FK ke `AGENT`. Wajib jika `VERIFIED`. |
| verified_at | TIMESTAMP | Kondisional | Wajib jika `VERIFIED` |
| agent_id | NUMBER(19) | Kondisional | FK ke `AGENT`. NULL selama antri. |
| status | VARCHAR2(20) | Ya | Lihat bagian 7 |
| queued_at | TIMESTAMP | Ya | Waktu masuk antrian |
| answered_at | TIMESTAMP | Kondisional | Wajib untuk `ONGOING`, `ENDED`, `FAILED` |
| ended_at | TIMESTAMP | Kondisional | Wajib untuk semua status final |
| duration_sec | NUMBER(10) | Tidak | `ended_at` − `answered_at`, diisi backend |
| ended_by | VARCHAR2(20) | Kondisional | `CALLER`, `AGENT`, `SYSTEM` |
| agent_notes | VARCHAR2(1000) | Tidak | Ringkasan dari agent setelah panggilan |
| transactions_viewed_at | TIMESTAMP | Tidak | V11. Waktu daftar transaksi terakhir ditampilkan ke agent. Dikosongkan lagi jika agent memilih "tidak cocok". |
| transactions_confirmed_at | TIMESTAMP | Tidak | V11. Waktu agent mengonfirmasi penelepon lewat transaksinya. Hanya boleh terisi jika `transactions_viewed_at` terisi. |

### CALL_EVENT: audit trail

| Kolom | Tipe | Wajib | Keterangan |
|---|---|---|---|
| id | NUMBER(19) | Ya | PK |
| call_id | NUMBER(19) | Ya | FK ke `CALL_SESSION` |
| event_type | VARCHAR2(30) | Ya | `CREATED`, `RINGING`, `REJECTED`, `RING_TIMEOUT`, `ANSWERED`, `RECONNECTED`, `ENDED`, `CANCELLED`, `MISSED`, `FAILED`, `VERIFIED`, `VERIFICATION_FAILED`, `CARD_BLOCKED`, `FRAUD_REPORTED`. V11 menambah `TRANSACTIONS_VIEWED` dan `TRANSACTIONS_CONFIRMED`. |
| actor_type | VARCHAR2(20) | Ya | `SYSTEM`, `CALLER`, `AGENT`, `ADMIN` |
| actor_id | NUMBER(19) | Kondisional | FK ke `STAFF_USER`. Wajib untuk AGENT/ADMIN, NULL untuk SYSTEM/CALLER (identitas penelepon sudah ada di `CALL_SESSION`). |
| detail | VARCHAR2(500) | Tidak | Keterangan. Untuk `CARD_BLOCKED`: 4 digit terakhir kartu, alasan, dan nomor referensi dari core banking, mis. `last4=1234;reason=LOST;core_ref=BLK-20261130-0001`. Untuk `TRANSACTIONS_VIEWED`: `via=ACCOUNT` atau `via=CARD` dan jumlah transaksi, mis. `via=CARD;count=4`. Untuk `VERIFICATION_FAILED`: percobaan dan langkahnya, mis. `attempt 2 of 3;step=LOOKUP` (`IDENTITY`, `LOOKUP`, `TRANSACTIONS`). |

### CALL_FEEDBACK (Fase 2)

| Kolom | Tipe | Wajib | Keterangan |
|---|---|---|---|
| call_id | NUMBER(19) | Ya | PK + FK ke `CALL_SESSION`. Maksimal 1 feedback per panggilan. |
| rating | NUMBER(1) | Ya | 1–5 |
| feedback_text | VARCHAR2(500) | Tidak | Komentar |

### CALL_QUALITY (Fase 2): ringkasan `getStats()` per sisi

| Kolom | Tipe | Wajib | Keterangan |
|---|---|---|---|
| id | NUMBER(19) | Ya | PK |
| call_id | NUMBER(19) | Ya | FK ke `CALL_SESSION` |
| reporter_side | VARCHAR2(20) | Ya | `CALLER`, `AGENT`. Unik per call. |
| network_type | VARCHAR2(20) | Ya | `WIFI`, `CELLULAR`, `ETHERNET`, `UNKNOWN` |
| used_relay | NUMBER(1) | Ya | 1 jika audio lewat TURN |
| avg_rtt_ms | NUMBER(6) | Tidak | Rata-rata round-trip time |
| avg_jitter_ms | NUMBER(7,1) | Tidak | Rata-rata jitter |
| packet_loss_pct | NUMBER(5,2) | Tidak | 0–100 |
| bytes_sent | NUMBER(15) | Tidak | Jumlah byte terkirim, untuk menghitung kuota terpakai |
| bytes_received | NUMBER(15) | Tidak | Jumlah byte diterima, untuk menghitung kuota terpakai |

### CALL_RECORDING (Fase 2)

| Kolom | Tipe | Wajib | Keterangan |
|---|---|---|---|
| call_id | NUMBER(19) | Ya | PK + FK ke `CALL_SESSION` |
| storage_path | VARCHAR2(500) | Ya | Path file atau key object storage |
| mime_type | VARCHAR2(50) | Ya | mis. `audio/webm;codecs=opus` |
| size_bytes | NUMBER(15) | Ya | Ukuran file |
| duration_sec | NUMBER(10) | Ya | Durasi rekaman |
| uploaded_by | NUMBER(19) | Ya | FK ke `AGENT` |

## 6. Kamus data: `WONDR_CORE`

### CUSTOMER: data nasabah

| Kolom | Tipe | Wajib | Keterangan |
|---|---|---|---|
| id | NUMBER(19) | Ya | PK |
| cif_number | VARCHAR2(20) | Ya | Nomor nasabah (CIF), unik |
| wondr_user_id | VARCHAR2(64) | Tidak | ID akun Wondr, unik. NULL jika belum aktivasi Wondr. |
| full_name | VARCHAR2(100) | Ya | Nama lengkap |
| phone | VARCHAR2(20) | Ya | No HP terdaftar, unik. Dipakai untuk login Wondr dan verifikasi. |
| birth_date | DATE | Ya | Data pembanding verifikasi |
| mother_maiden_name | VARCHAR2(100) | Ya | Data pembanding verifikasi |
| password_hash | VARCHAR2(100) | Kondisional | Hash BCrypt untuk login Wondr. Wajib jika `wondr_user_id` terisi. |
| is_active | NUMBER(1) | Ya | 1 = aktif, 0 = nonaktif. Default 1. |

### ACCOUNT: rekening nasabah

| Kolom | Tipe | Wajib | Keterangan |
|---|---|---|---|
| id | NUMBER(19) | Ya | PK |
| customer_id | NUMBER(19) | Ya | FK ke `WONDR_CORE.CUSTOMER`. Pemilik rekening (tanpa joint account). |
| account_number | VARCHAR2(20) | Ya | Nomor rekening, unik. Ke sistem CS hanya dikirim dalam bentuk tersamar. |
| account_type | VARCHAR2(20) | Ya | `SAVINGS`, `CURRENT`. Default `SAVINGS`. |
| status | VARCHAR2(20) | Ya | `ACTIVE`, `DORMANT`, `CLOSED`. Default `ACTIVE`. |

### CARD: kartu debit

| Kolom | Tipe | Wajib | Keterangan |
|---|---|---|---|
| id | NUMBER(19) | Ya | PK |
| account_id | NUMBER(19) | Ya | FK ke `ACCOUNT`. Rekening yang terhubung dengan kartu. |
| card_type | VARCHAR2(20) | Ya | `DEBIT`. Default `DEBIT`. Kartu kredit di luar cakupan MVP. |
| masked_number | VARCHAR2(19) | Ya | `5264 **** **** 1234`. Nomor kartu lengkap tidak pernah disimpan. |
| last4 | CHAR(4) | Ya | 4 digit terakhir |
| status | VARCHAR2(20) | Ya | `ACTIVE`, `BLOCKED` |
| blocked_at | TIMESTAMP | Kondisional | Wajib jika `BLOCKED` |
| blocked_reason | VARCHAR2(20) | Kondisional | `LOST`, `STOLEN`, `FRAUD`, `OTHER`. Wajib jika `BLOCKED`. |
| block_ref | VARCHAR2(30) | Kondisional | Nomor referensi blokir yang dikembalikan ke sistem CS, unik. Wajib jika `BLOCKED`. |
| blocked_channel | VARCHAR2(20) | Kondisional | `CS_CALL`, `APP`. Wajib jika `BLOCKED`. |
| blocked_by_ref | VARCHAR2(50) | Tidak | Referensi pelaku dari sistem pemanggil, mis. `employee_code` agent |
| source_ref | VARCHAR2(50) | Tidak | Referensi transaksi dari sistem pemanggil, mis. `call_uuid` |

`blocked_by_ref` dan `source_ref` sengaja berupa teks, bukan FK, karena nilainya berasal dari sistem lain (CS).

### TRANSACTION: transaksi rekening (V11, tabel `CB_TRANSACTION`)

| Kolom | Tipe | Wajib | Keterangan |
|---|---|---|---|
| id | NUMBER(19) | Ya | PK |
| account_id | NUMBER(19) | Ya | FK ke `ACCOUNT` |
| occurred_at | TIMESTAMP | Ya | Waktu transaksi (UTC) |
| amount | NUMBER(15,2) | Ya | Nominal rupiah, selalu lebih dari 0 |
| direction | VARCHAR2(6) | Ya | `DEBIT` (keluar), `CREDIT` (masuk) |
| transaction_type | VARCHAR2(20) | Ya | `TRANSFER`, `QRIS`, `CARD_PAYMENT`, `CASH_WITHDRAWAL`, `BILL_PAYMENT`, `SALARY` |
| counterparty | VARCHAR2(100) | Tidak | Penerima atau pengirim. NULL untuk tarik tunai. |

Saldo sengaja tidak ada: agent tidak membutuhkannya.

### REFRESH_TOKEN: sesi login Wondr

| Kolom | Tipe | Wajib | Keterangan |
|---|---|---|---|
| id | NUMBER(19) | Ya | PK |
| customer_id | NUMBER(19) | Ya | FK ke `WONDR_CORE.CUSTOMER` |
| token_hash | VARCHAR2(64) | Ya | Hash SHA-256 (hex) dari refresh token, unik. Token aslinya tidak disimpan. |
| device_id | VARCHAR2(64) | Ya | Device tempat login |
| expires_at | TIMESTAMP | Ya | Default 30 hari setelah dibuat |
| revoked_at | TIMESTAMP | Tidak | Terisi saat logout, dirotasi, atau dicabut |
| replaced_by | NUMBER(19) | Tidak | FK ke `REFRESH_TOKEN`: token pengganti saat rotasi |

Setiap `refresh` menerbitkan token baru dan mencabut token lama (`revoked_at` + `replaced_by`). Jika token yang sudah dicabut dipakai lagi, anggap token dicuri: cabut semua token aktif milik customer tersebut. Token disimpan di HP dengan `react-native-keychain`.

## 7. Status panggilan

| Status | Arti | Bisa berubah ke |
|---|---|---|
| `QUEUED` | Menunggu agent | `RINGING`, `CANCELLED`, `MISSED` |
| `RINGING` | Berdering di 1 agent | `ONGOING`, `QUEUED` (ditolak/timeout), `CANCELLED` |
| `ONGOING` | Sedang bicara | `ENDED`, `FAILED` |
| `ENDED` | Selesai normal | Final |
| `MISSED` | Tidak ada agent dalam batas waktu | Final |
| `CANCELLED` | Penelepon menutup sebelum diangkat | Final |
| `FAILED` | Koneksi putus dan reconnect gagal | Final |

Jika agent menolak atau tidak menjawab (`RINGING` ke `QUEUED`), `agent_id` dikosongkan lagi. Jejak agent tersebut tetap tersimpan di `CALL_EVENT`.

### Status verifikasi

| `caller_type` | Awal | Bisa berubah ke |
|---|---|---|
| `AUTHENTICATED` | `LOGGED_IN` | Tidak berubah |
| `GUEST` | `UNVERIFIED` | `VERIFIED` (cocok), `FAILED` (3 kali tidak cocok) |

## 8. Alur guest call (belum login)

```mermaid
sequenceDiagram
  participant T as Tamu (Wondr)
  participant B as Backend CS
  participant A as Agent
  participant C as Core Banking
  T->>B: Minta guest token, lalu call
  B->>A: Call masuk (TAMU)
  A->>B: Jawaban verifikasi
  B->>C: Cocokkan data nasabah
  C-->>B: Cocok + CIF
  A->>B: Nomor rekening atau 4 digit kartu
  B->>C: Minta transaksi terakhir milik CIF
  C-->>B: Transaksi terakhir
  B-->>A: Daftar transaksi
  A->>B: Cocok (setelah bertanya ke penelepon)
  A->>B: Blokir kartu (diteruskan ke C)
```

1. Wondr memanggil `POST /api/guest/session` dengan `device_id` (nama dan no HP opsional); alasan dikirim di `POST /api/calls` sesuai tombol yang ditekan. Backend CS menerapkan rate limit per device dan per IP, lalu menerbitkan JWT role `GUEST` (berlaku 15 menit, khusus 1 panggilan).
2. `CALL_SESSION` dibuat dengan `caller_type = 'GUEST'`, `verification_status = 'UNVERIFIED'`, `customer_id = NULL`.
3. Agent mengetik jawaban penelepon. Backend CS meneruskannya ke core banking, yang hanya membalas cocok/tidak cocok.
4. Jika cocok: *upsert* `CUSTOMER` berdasarkan CIF, isi `customer_id`, `verified_by`, `verified_at`, ubah status ke `VERIFIED`, catat event `VERIFIED`.
5. Jika tidak cocok: catat event `VERIFICATION_FAILED`. Setelah 3 kali, status menjadi `FAILED`.
6. Sebelum blokir kartu atau lapor fraud, agent mengecek transaksi penelepon (V11):
   1. Agent memasukkan nomor rekening **atau** 4 digit terakhir kartu. Core banking memastikan rekening atau kartu itu milik CIF panggilan ini, lalu mengirim transaksi terakhir (maksimal 10, 90 hari terakhir). Backend CS mencatat `TRANSACTIONS_VIEWED`.
   2. Agent bertanya terbuka ("Bisa sebutkan salah satu transaksi terakhir Anda?") dan tidak membacakan daftarnya.
   3. Agent memilih cocok (`TRANSACTIONS_CONFIRMED`; aksi kartu dan fraud terbuka sampai panggilan selesai) atau tidak cocok (`VERIFICATION_FAILED`; ulangi dari langkah 1).

   Rekening atau kartu yang bukan milik nasabah juga dicatat sebagai `VERIFICATION_FAILED`. Semua kegagalan memakai batas 3 kali yang sama dengan langkah 5. Jika tidak ada transaksi terbaru, agent tetap boleh mengonfirmasi, dan riwayat mencatat `count=0`.
7. Agent melakukan aksi protektif (blokir kartu, lapor fraud). Backend CS memanggil core banking dan mencatat event `CARD_BLOCKED` atau `FRAUD_REPORTED`.

Tiket hanya membutuhkan langkah 3 dan 4. Nasabah yang sudah login tidak melalui langkah 3 sampai 6.

## 9. Kontrak API Wondr Core Service

Bagian ini menentukan data apa yang mengalir antar schema.

| Endpoint | Dipakai oleh | Request | Response |
|---|---|---|---|
| `POST /wondr/auth/login` | Wondr app | `phone`, `password`, `device_id` | Access token JWT RS256 (15 menit) dengan klaim `sub` (wondr_user_id), `cif`, `name`, `phone`, `device_id`, plus refresh token (30 hari) |
| `POST /wondr/auth/refresh` | Wondr app | `refresh_token`, `device_id` | Access token baru + refresh token baru (rotasi). HTTP 401 jika token kedaluwarsa, dicabut, atau `device_id` tidak cocok. |
| `POST /wondr/auth/logout` | Wondr app | `refresh_token` | Refresh token dicabut |
| `GET /wondr/.well-known/jwks.json` | Backend CS | – | Public key untuk validasi token Wondr |
| `POST /mb/customers/verify` | Backend CS | `phone`, `birth_date`, `mother_maiden_name` | `match` (true/false). Jika cocok: `cif`, `wondr_user_id`, `full_name`, `phone`. |
| `GET /mb/customers/{cif}/cards` | Backend CS | – | Daftar kartu dari semua rekening milik CIF: `id`, `card_type`, `masked_number`, `status`, `masked_account_number` (mis. `******5678`) |
| `POST /mb/customers/{cif}/transactions/lookup` | Backend CS | Tepat satu dari `account_number` atau `card_last4` | `match` (true/false). Jika cocok: `transactions` berisi `occurred_at`, `amount`, `direction`, `type`, `counterparty`; terbaru dulu, maksimal 10, dari 90 hari terakhir. |
| `POST /mb/cards/{id}/block` | Backend CS | `cif`, `reason`, `blocked_by_ref`, `source_ref` | `block_ref`, `blocked_at` |

- `POST /mb/cards/{id}/block` menolak (HTTP 403) jika kartu bukan milik `cif` yang dikirim (dicek lewat rekening kartu: `CARD → ACCOUNT → CUSTOMER`). Dengan begitu kepemilikan kartu dicek oleh pemilik datanya, bukan hanya oleh backend CS.
- `POST /mb/customers/{cif}/transactions/lookup` memakai `POST` supaya nomor rekening tidak masuk URL atau log akses. Rekening atau kartu yang bukan milik `cif` dijawab `match: false`, sama seperti nomor yang tidak ada.
- Respons verifikasi tidak pernah mengembalikan tanggal lahir atau nama ibu kandung.
- Endpoint `/mb/**` hanya boleh diakses backend CS (API key atau mTLS di produksi), bukan dari app atau dashboard.

## 10. Aturan bisnis

| No | Aturan | Ditegakkan di |
|---|---|---|
| 1 | 1 customer, 1 device, dan 1 agent masing-masing maksimal punya 1 panggilan aktif | DB (unique index) |
| 2 | Panggilan `AUTHENTICATED` wajib punya `customer_id` dan berstatus `LOGGED_IN` | DB (CHECK) |
| 3 | Tamu boleh menelepon tanpa `guest_name` dan `guest_phone`. Tamu yang `VERIFIED` wajib sudah ditautkan ke `CUSTOMER`. | DB (CHECK) |
| 4 | Status `RINGING` dan seterusnya wajib punya agent. Status final wajib punya `ended_at` dan `ended_by`. | DB (CHECK) |
| 5 | Token Wondr divalidasi (signature, `iss`, `aud`, `exp`) sebelum panggilan `AUTHENTICATED` dibuat | Backend CS (Spring Security Resource Server) |
| 6 | Maksimal 3 kali `VERIFICATION_FAILED` per panggilan (tiga pertanyaan dan pengecekan transaksi digabung), setelah itu `verification_status` menjadi `FAILED` | Backend CS (hitung `CALL_EVENT`) |
| 7 | Aksi kartu dan lapor fraud hanya boleh jika panggilan `LOGGED_IN`, atau `VERIFIED` dan transaksinya sudah dikonfirmasi agent (`transactions_confirmed_at`). Aturan ini mengikuti aksinya, bukan `call_reason`. | Backend CS |
| 8 | Kartu yang diblokir harus milik CIF panggilan tersebut (rekening kartu milik CIF itu) | Core Banking (cek `cif` lewat `ACCOUNT`) |
| 9 | Panggilan tamu `VERIFIED` hanya boleh aksi protektif: blokir kartu, lapor fraud, minta reset login. Buka blokir, ganti no HP, dan melakukan transaksi tidak tersedia. Agent hanya melihat transaksi terakhir untuk mencocokkan penelepon. | Backend CS |
| 10 | Baris `AGENT` hanya untuk `STAFF_USER` ber-role `AGENT` | Backend CS |
| 11 | `RINGING` 30 detik tanpa jawaban menjadi `RING_TIMEOUT`, lalu kembali ke `QUEUED` | Backend CS (scheduler) |
| 12 | `QUEUED` lebih dari X menit menjadi `MISSED` | Backend CS (scheduler) |
| 13 | `BLOCK_CARD`, `FRAUD_REPORT`, dan `FAILED_TRANSACTION` diprioritaskan di antrian | Backend CS (query) |
| 14 | Perubahan status dan insert `CALL_EVENT` terjadi dalam 1 transaksi | Backend CS (`@Transactional`) |
| 15 | Agent menjadi `BUSY` saat panggilan berdering di tempatnya, lalu `AVAILABLE` lagi setelah selesai | Backend CS |
| 16 | Feedback hanya untuk panggilan `ENDED`, maksimal 1 kali | DB (PK) + backend CS (status) |

Untuk aksi kartu, panggilan API ke core banking terjadi **di luar** transaksi database CS. Urutannya: panggil core banking, lalu jika berhasil catat `CARD_BLOCKED` beserta `core_ref`. Jika pencatatan gagal, blokir tetap berlaku dan bisa ditelusuri lewat `WONDR_CORE.CARD.source_ref` (`call_uuid`).

## 11. DDL Oracle: `CS_APP`

### `V1__init.sql` (MVP)

```sql
-- ===================== STAFF_USER =====================
CREATE TABLE staff_user (
  id             NUMBER(19) GENERATED BY DEFAULT AS IDENTITY,
  full_name      VARCHAR2(100) NOT NULL,
  email          VARCHAR2(150) NOT NULL,
  password_hash  VARCHAR2(100) NOT NULL,
  role           VARCHAR2(20)  NOT NULL,
  is_active      NUMBER(1) DEFAULT 1 NOT NULL,
  last_login_at  TIMESTAMP,
  created_at     TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  updated_at     TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_staff_user          PRIMARY KEY (id),
  CONSTRAINT uq_staff_user_email    UNIQUE (email),
  CONSTRAINT ck_staff_user_email_lc CHECK (email = LOWER(email)),
  CONSTRAINT ck_staff_user_role     CHECK (role IN ('AGENT','ADMIN')),
  CONSTRAINT ck_staff_user_active   CHECK (is_active IN (0,1))
);

-- ===================== AGENT =====================
CREATE TABLE agent (
  user_id            NUMBER(19)   NOT NULL,
  employee_code      VARCHAR2(20) NOT NULL,
  availability       VARCHAR2(20) DEFAULT 'OFFLINE' NOT NULL,
  status_changed_at  TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  created_at         TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_agent       PRIMARY KEY (user_id),
  CONSTRAINT fk_agent_user  FOREIGN KEY (user_id) REFERENCES staff_user(id),
  CONSTRAINT uq_agent_code  UNIQUE (employee_code),
  CONSTRAINT ck_agent_avail CHECK (availability IN ('OFFLINE','AVAILABLE','BUSY','AWAY'))
);

CREATE INDEX ix_agent_avail ON agent (availability, status_changed_at);

-- ===================== CUSTOMER =====================
CREATE TABLE customer (
  id             NUMBER(19) GENERATED BY DEFAULT AS IDENTITY,
  cif_number     VARCHAR2(20)  NOT NULL,
  wondr_user_id  VARCHAR2(64),
  full_name      VARCHAR2(100) NOT NULL,
  phone          VARCHAR2(20),
  created_at     TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  updated_at     TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_customer       PRIMARY KEY (id),
  CONSTRAINT uq_customer_cif   UNIQUE (cif_number),
  CONSTRAINT uq_customer_wondr UNIQUE (wondr_user_id)   -- NULL boleh lebih dari satu
);

-- ===================== CALL_SESSION =====================
CREATE TABLE call_session (
  id                   NUMBER(19) GENERATED BY DEFAULT AS IDENTITY,
  call_uuid            VARCHAR2(36)  NOT NULL,
  caller_type          VARCHAR2(20)  NOT NULL,
  customer_id          NUMBER(19),
  device_id            VARCHAR2(64)  NOT NULL,
  guest_name           VARCHAR2(100),
  guest_phone          VARCHAR2(20),
  call_reason          VARCHAR2(30)  DEFAULT 'GENERAL' NOT NULL,
  verification_status  VARCHAR2(20)  NOT NULL,
  verified_by          NUMBER(19),
  verified_at          TIMESTAMP,
  agent_id             NUMBER(19),
  status               VARCHAR2(20)  DEFAULT 'QUEUED' NOT NULL,
  queued_at            TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  answered_at          TIMESTAMP,
  ended_at             TIMESTAMP,
  duration_sec         NUMBER(10),
  ended_by             VARCHAR2(20),
  agent_notes          VARCHAR2(1000),
  CONSTRAINT pk_call_session     PRIMARY KEY (id),
  CONSTRAINT uq_call_uuid        UNIQUE (call_uuid),
  CONSTRAINT fk_call_customer    FOREIGN KEY (customer_id) REFERENCES customer(id),
  CONSTRAINT fk_call_agent       FOREIGN KEY (agent_id)    REFERENCES agent(user_id),
  CONSTRAINT fk_call_verified_by FOREIGN KEY (verified_by) REFERENCES agent(user_id),
  CONSTRAINT ck_call_caller_type CHECK (caller_type IN ('AUTHENTICATED','GUEST')),
  CONSTRAINT ck_call_reason      CHECK (call_reason IN ('GENERAL','LOGIN_ISSUE',
                                                        'BLOCK_CARD','FRAUD_REPORT','FAILED_TRANSACTION')),
  CONSTRAINT ck_call_verif       CHECK (verification_status IN ('LOGGED_IN','UNVERIFIED',
                                                                'VERIFIED','FAILED')),
  CONSTRAINT ck_call_status      CHECK (status IN ('QUEUED','RINGING','ONGOING','ENDED',
                                                   'MISSED','CANCELLED','FAILED')),
  CONSTRAINT ck_call_ended_by    CHECK (ended_by IN ('CALLER','AGENT','SYSTEM')),
  CONSTRAINT ck_call_auth_rule   CHECK (
    (caller_type = 'AUTHENTICATED' AND customer_id IS NOT NULL
                                   AND verification_status = 'LOGGED_IN')
    OR
    (caller_type = 'GUEST' AND verification_status IN ('UNVERIFIED','VERIFIED','FAILED'))
  ),
  CONSTRAINT ck_call_verified    CHECK (
    verification_status <> 'VERIFIED'
    OR (customer_id IS NOT NULL AND verified_by IS NOT NULL AND verified_at IS NOT NULL)
  ),
  CONSTRAINT ck_call_agent_set   CHECK (
    status NOT IN ('RINGING','ONGOING','ENDED','FAILED') OR agent_id IS NOT NULL
  ),
  CONSTRAINT ck_call_answered    CHECK (
    status NOT IN ('ONGOING','ENDED','FAILED') OR answered_at IS NOT NULL
  ),
  CONSTRAINT ck_call_closed      CHECK (
    status NOT IN ('ENDED','MISSED','CANCELLED','FAILED')
    OR (ended_at IS NOT NULL AND ended_by IS NOT NULL)
  )
);

CREATE INDEX ix_call_customer ON call_session (customer_id, queued_at);
CREATE INDEX ix_call_agent    ON call_session (agent_id, queued_at);
CREATE INDEX ix_call_status   ON call_session (status, queued_at);

-- Maksimal 1 panggilan aktif per customer / agent / device
CREATE UNIQUE INDEX ux_call_active_customer ON call_session (
  CASE WHEN status IN ('QUEUED','RINGING','ONGOING') THEN customer_id END
);
CREATE UNIQUE INDEX ux_call_active_agent ON call_session (
  CASE WHEN status IN ('RINGING','ONGOING') THEN agent_id END
);
CREATE UNIQUE INDEX ux_call_active_device ON call_session (
  CASE WHEN status IN ('QUEUED','RINGING','ONGOING') THEN device_id END
);

-- ===================== CALL_EVENT =====================
CREATE TABLE call_event (
  id          NUMBER(19) GENERATED BY DEFAULT AS IDENTITY,
  call_id     NUMBER(19)   NOT NULL,
  event_type  VARCHAR2(30) NOT NULL,
  actor_type  VARCHAR2(20) NOT NULL,
  actor_id    NUMBER(19),
  detail      VARCHAR2(500),
  created_at  TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_call_event       PRIMARY KEY (id),
  CONSTRAINT fk_event_call       FOREIGN KEY (call_id)  REFERENCES call_session(id),
  CONSTRAINT fk_event_actor      FOREIGN KEY (actor_id) REFERENCES staff_user(id),
  CONSTRAINT ck_event_type       CHECK (event_type IN (
    'CREATED','RINGING','REJECTED','RING_TIMEOUT','ANSWERED','RECONNECTED',
    'ENDED','CANCELLED','MISSED','FAILED',
    'VERIFIED','VERIFICATION_FAILED','CARD_BLOCKED','FRAUD_REPORTED')),
  CONSTRAINT ck_event_actor_type CHECK (actor_type IN ('SYSTEM','CALLER','AGENT','ADMIN')),
  CONSTRAINT ck_event_actor      CHECK (
    (actor_type IN ('AGENT','ADMIN')  AND actor_id IS NOT NULL)
    OR (actor_type IN ('SYSTEM','CALLER') AND actor_id IS NULL)
  )
);

CREATE INDEX ix_event_call ON call_event (call_id, event_type, created_at);
```

### `V2__phase2.sql`

```sql
-- ===================== CALL_FEEDBACK =====================
CREATE TABLE call_feedback (
  call_id        NUMBER(19) NOT NULL,
  rating         NUMBER(1)  NOT NULL,
  feedback_text  VARCHAR2(500),
  created_at     TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_call_feedback PRIMARY KEY (call_id),
  CONSTRAINT fk_fb_call       FOREIGN KEY (call_id) REFERENCES call_session(id),
  CONSTRAINT ck_fb_rating     CHECK (rating BETWEEN 1 AND 5)
);

-- ===================== CALL_QUALITY =====================
CREATE TABLE call_quality (
  id               NUMBER(19) GENERATED BY DEFAULT AS IDENTITY,
  call_id          NUMBER(19)   NOT NULL,
  reporter_side    VARCHAR2(20) NOT NULL,
  network_type     VARCHAR2(20) DEFAULT 'UNKNOWN' NOT NULL,
  used_relay       NUMBER(1)    NOT NULL,
  avg_rtt_ms       NUMBER(6),
  avg_jitter_ms    NUMBER(7,1),
  packet_loss_pct  NUMBER(5,2),
  bytes_sent       NUMBER(15),
  bytes_received   NUMBER(15),
  created_at       TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_call_quality PRIMARY KEY (id),
  CONSTRAINT fk_cq_call      FOREIGN KEY (call_id) REFERENCES call_session(id),
  CONSTRAINT uq_cq_call_side UNIQUE (call_id, reporter_side),
  CONSTRAINT ck_cq_side      CHECK (reporter_side IN ('CALLER','AGENT')),
  CONSTRAINT ck_cq_network   CHECK (network_type IN ('WIFI','CELLULAR','ETHERNET','UNKNOWN')),
  CONSTRAINT ck_cq_relay     CHECK (used_relay IN (0,1)),
  CONSTRAINT ck_cq_loss      CHECK (packet_loss_pct BETWEEN 0 AND 100)
);

-- ===================== CALL_RECORDING =====================
CREATE TABLE call_recording (
  call_id       NUMBER(19)    NOT NULL,
  storage_path  VARCHAR2(500) NOT NULL,
  mime_type     VARCHAR2(50)  NOT NULL,
  size_bytes    NUMBER(15)    NOT NULL,
  duration_sec  NUMBER(10)    NOT NULL,
  uploaded_by   NUMBER(19)    NOT NULL,
  created_at    TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_call_recording PRIMARY KEY (call_id),
  CONSTRAINT fk_rec_call       FOREIGN KEY (call_id)     REFERENCES call_session(id),
  CONSTRAINT fk_rec_agent      FOREIGN KEY (uploaded_by) REFERENCES agent(user_id)
);
```

## 12. DDL Oracle: `WONDR_CORE`

### `V1__wondr_core.sql` (Flyway milik Wondr Core Service)

```sql
-- ===================== CUSTOMER =====================
CREATE TABLE customer (
  id                  NUMBER(19) GENERATED BY DEFAULT AS IDENTITY,
  cif_number          VARCHAR2(20)  NOT NULL,
  wondr_user_id       VARCHAR2(64),
  full_name           VARCHAR2(100) NOT NULL,
  phone               VARCHAR2(20)  NOT NULL,
  birth_date          DATE          NOT NULL,
  mother_maiden_name  VARCHAR2(100) NOT NULL,
  password_hash       VARCHAR2(100),
  is_active           NUMBER(1) DEFAULT 1 NOT NULL,
  created_at          TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_customer       PRIMARY KEY (id),
  CONSTRAINT uq_customer_cif   UNIQUE (cif_number),
  CONSTRAINT uq_customer_wondr UNIQUE (wondr_user_id),
  CONSTRAINT uq_customer_phone UNIQUE (phone),
  CONSTRAINT ck_customer_act   CHECK (is_active IN (0,1)),
  CONSTRAINT ck_customer_login CHECK (wondr_user_id IS NULL OR password_hash IS NOT NULL)
);

-- ===================== ACCOUNT =====================
CREATE TABLE account (
  id              NUMBER(19) GENERATED BY DEFAULT AS IDENTITY,
  customer_id     NUMBER(19)   NOT NULL,
  account_number  VARCHAR2(20) NOT NULL,
  account_type    VARCHAR2(20) DEFAULT 'SAVINGS' NOT NULL,
  status          VARCHAR2(20) DEFAULT 'ACTIVE' NOT NULL,
  created_at      TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_account          PRIMARY KEY (id),
  CONSTRAINT fk_account_customer FOREIGN KEY (customer_id) REFERENCES customer(id),
  CONSTRAINT uq_account_number   UNIQUE (account_number),
  CONSTRAINT ck_account_type     CHECK (account_type IN ('SAVINGS','CURRENT')),
  CONSTRAINT ck_account_status   CHECK (status IN ('ACTIVE','DORMANT','CLOSED'))
);

CREATE INDEX ix_account_customer ON account (customer_id);

-- ===================== CARD =====================
CREATE TABLE card (
  id               NUMBER(19) GENERATED BY DEFAULT AS IDENTITY,
  account_id       NUMBER(19)   NOT NULL,
  card_type        VARCHAR2(20) DEFAULT 'DEBIT' NOT NULL,
  masked_number    VARCHAR2(19) NOT NULL,
  last4            CHAR(4)      NOT NULL,
  status           VARCHAR2(20) DEFAULT 'ACTIVE' NOT NULL,
  blocked_at       TIMESTAMP,
  blocked_reason   VARCHAR2(20),
  block_ref        VARCHAR2(30),
  blocked_channel  VARCHAR2(20),
  blocked_by_ref   VARCHAR2(50),
  source_ref       VARCHAR2(50),
  created_at       TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_card          PRIMARY KEY (id),
  CONSTRAINT fk_card_account  FOREIGN KEY (account_id) REFERENCES account(id),
  CONSTRAINT uq_card_blockref UNIQUE (block_ref),
  CONSTRAINT ck_card_type     CHECK (card_type IN ('DEBIT')),
  CONSTRAINT ck_card_status   CHECK (status IN ('ACTIVE','BLOCKED')),
  CONSTRAINT ck_card_reason   CHECK (blocked_reason IN ('LOST','STOLEN','FRAUD','OTHER')),
  CONSTRAINT ck_card_channel  CHECK (blocked_channel IN ('CS_CALL','APP')),
  CONSTRAINT ck_card_last4    CHECK (REGEXP_LIKE(last4, '^[0-9]{4}$')),
  CONSTRAINT ck_card_blocked  CHECK (
    status <> 'BLOCKED'
    OR (blocked_at IS NOT NULL AND blocked_reason IS NOT NULL
        AND block_ref IS NOT NULL AND blocked_channel IS NOT NULL)
  )
);

CREATE INDEX ix_card_account ON card (account_id);

-- ===================== REFRESH_TOKEN =====================
CREATE TABLE refresh_token (
  id           NUMBER(19) GENERATED BY DEFAULT AS IDENTITY,
  customer_id  NUMBER(19)   NOT NULL,
  token_hash   VARCHAR2(64) NOT NULL,
  device_id    VARCHAR2(64) NOT NULL,
  expires_at   TIMESTAMP    NOT NULL,
  revoked_at   TIMESTAMP,
  replaced_by  NUMBER(19),
  created_at   TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
  CONSTRAINT pk_refresh_token PRIMARY KEY (id),
  CONSTRAINT fk_rt_customer   FOREIGN KEY (customer_id) REFERENCES customer(id),
  CONSTRAINT fk_rt_replaced   FOREIGN KEY (replaced_by) REFERENCES refresh_token(id),
  CONSTRAINT uq_rt_hash       UNIQUE (token_hash),
  CONSTRAINT ck_rt_replaced   CHECK (replaced_by IS NULL OR revoked_at IS NOT NULL)
);

CREATE INDEX ix_rt_customer ON refresh_token (customer_id, revoked_at);
```

## 13. Urutan create dan drop

Create dan insert data seed mengikuti urutan parent ke child. Urutan yang salah memicu `ORA-02291` (parent key tidak ditemukan).

| Schema | Urutan create / seed |
|---|---|
| `CS_APP` | `STAFF_USER`, `AGENT`, `CUSTOMER`, `CALL_SESSION`, `CALL_EVENT`, lalu tabel Fase 2 |
| `WONDR_CORE` | `CUSTOMER`, `ACCOUNT`, `CARD`, `REFRESH_TOKEN`, `TRANSACTION` (V11) |

Kedua schema tidak saling bergantung, jadi urutan antar schema bebas.

Drop dan delete dibalik, mulai dari child. Urutan yang salah memicu `ORA-02292` (masih ada child record). Reset database development:

```sql
-- CS_APP
DROP TABLE call_recording PURGE;
DROP TABLE call_quality   PURGE;
DROP TABLE call_feedback  PURGE;
DROP TABLE call_event     PURGE;
DROP TABLE call_session   PURGE;
DROP TABLE customer       PURGE;
DROP TABLE agent          PURGE;
DROP TABLE staff_user     PURGE;

-- WONDR_CORE
DROP TABLE cb_transaction PURGE; -- V11
DROP TABLE refresh_token  PURGE;
DROP TABLE card           PURGE;
DROP TABLE account        PURGE;
DROP TABLE customer       PURGE;
```

## 14. Query inti (`CS_APP`)

**Upsert nasabah** dari klaim token Wondr atau dari respons verifikasi core banking:

```sql
MERGE INTO customer c
USING (SELECT :cif AS cif_number, :wondrUserId AS wondr_user_id,
              :fullName AS full_name, :phone AS phone
       FROM dual) s
ON (c.cif_number = s.cif_number)
WHEN MATCHED THEN UPDATE SET
  c.wondr_user_id = NVL(s.wondr_user_id, c.wondr_user_id),
  c.full_name     = s.full_name,
  c.phone         = NVL(s.phone, c.phone),
  c.updated_at    = SYS_EXTRACT_UTC(SYSTIMESTAMP)
WHEN NOT MATCHED THEN INSERT (cif_number, wondr_user_id, full_name, phone)
  VALUES (s.cif_number, s.wondr_user_id, s.full_name, s.phone);
```

Dua `MERGE` bersamaan untuk CIF baru bisa memicu `ORA-00001`. Jika terjadi, ulangi `MERGE` sekali: percobaan kedua akan masuk ke cabang `WHEN MATCHED`.

**Jumlah percobaan verifikasi yang gagal:**

```sql
SELECT COUNT(*)
FROM call_event
WHERE call_id = :callId
  AND event_type = 'VERIFICATION_FAILED';
```

**Mengambil call berikutnya dari antrian.** Call darurat didahulukan:

```sql
SELECT id, call_uuid
FROM call_session
WHERE status = 'QUEUED'
ORDER BY CASE WHEN call_reason IN ('BLOCK_CARD','FRAUD_REPORT','FAILED_TRANSACTION') THEN 0 ELSE 1 END,
         queued_at
FETCH FIRST 1 ROW ONLY;
```

**Memilih agent** yang paling lama idle:

```sql
SELECT user_id
FROM agent
WHERE availability = 'AVAILABLE'
ORDER BY status_changed_at
FETCH FIRST 1 ROW ONLY;
```

**Mengunci call dan agent.** Pakai conditional update: jika hasilnya 0 baris, berarti sudah diambil request lain, jadi ulangi dari query di atas.

```sql
UPDATE agent
SET availability = 'BUSY', status_changed_at = SYS_EXTRACT_UTC(SYSTIMESTAMP)
WHERE user_id = :agentId AND availability = 'AVAILABLE';

UPDATE call_session
SET status = 'RINGING', agent_id = :agentId
WHERE id = :callId AND status = 'QUEUED';
```

Jangan gabungkan `FETCH FIRST` dengan `FOR UPDATE`, karena Oracle menolak kombinasi itu (ORA-02014). Conditional update di atas sudah cukup aman.

**Posisi antrian penelepon** ("Anda antrian ke-3"), sesuai urutan prioritas:

```sql
SELECT COUNT(*) + 1 AS posisi
FROM call_session q
JOIN call_session me ON me.call_uuid = :callUuid
WHERE q.status = 'QUEUED'
  AND (
        (CASE WHEN q.call_reason  IN ('BLOCK_CARD','FRAUD_REPORT','FAILED_TRANSACTION') THEN 0 ELSE 1 END)
      < (CASE WHEN me.call_reason IN ('BLOCK_CARD','FRAUD_REPORT','FAILED_TRANSACTION') THEN 0 ELSE 1 END)
    OR (
        (CASE WHEN q.call_reason  IN ('BLOCK_CARD','FRAUD_REPORT','FAILED_TRANSACTION') THEN 0 ELSE 1 END)
      = (CASE WHEN me.call_reason IN ('BLOCK_CARD','FRAUD_REPORT','FAILED_TRANSACTION') THEN 0 ELSE 1 END)
      AND q.queued_at < me.queued_at
    )
  );
```

**Statistik dashboard hari ini.** Batas awal hari WIB dihitung di backend, lalu dikirim sebagai parameter UTC:

```sql
SELECT status,
       COUNT(*)                 AS jumlah,
       ROUND(AVG(duration_sec)) AS rata_durasi_detik
FROM call_session
WHERE queued_at >= :startOfDayUtc
GROUP BY status;
```

**Kuota terpakai per panggilan** (Fase 2):

```sql
SELECT call_id,
       ROUND((bytes_sent + bytes_received) / 1024 / 1024, 2) AS kuota_mb
FROM call_quality
WHERE reporter_side = 'CALLER';
```

## 15. Yang sengaja tidak disimpan di `CS_APP`

| Data | Alasan |
|---|---|
| Password dan sesi nasabah | Diurus Wondr Auth |
| Token Wondr dan guest token | JWT stateless, cukup divalidasi per request |
| Tanggal lahir, nama ibu kandung | Milik core banking. CS hanya menerima hasil cocok/tidak cocok. |
| Nomor rekening dan transaksi | Milik core banking. CS hanya mencatat waktu dilihat, waktu dikonfirmasi, dan jumlah transaksinya. |
| Data kartu | Milik core banking. CS hanya mencatat 4 digit terakhir dan `core_ref` di `CALL_EVENT.detail`. |
| Device binding | Diurus Wondr. CS hanya mencatat `device_id` per panggilan. |
| SDP offer/answer, ICE candidate | Hanya berguna beberapa detik saat koneksi dibuat, cukup lewat WebSocket |
| Kredensial TURN | Dibuat langsung oleh endpoint backend dan kedaluwarsa sendiri |
| Audio | Lewat P2P/TURN, tidak melewati backend |

## 16. Catatan untuk Spring Boot

- Schema dibuat oleh Flyway. Set `spring.jpa.hibernate.ddl-auto=validate`, jangan `update`.
- Backend CS dan Wondr Core Service masing-masing punya Flyway dan user Oracle sendiri (`CS_APP`, `WONDR_CORE`). User `CS_APP` tidak diberi akses ke tabel `WONDR_CORE`.
- Validasi token Wondr dengan `spring-boot-starter-oauth2-resource-server` (`jwk-set-uri` ke Wondr Auth). Token dashboard agent dan guest token diterbitkan backend CS dengan key yang berbeda.
- Akses core banking lewat interface (mis. `CoreBankingClient`), dengan implementasi HTTP ke Wondr Core Service. Implementasinya bisa diganti tanpa mengubah logika CS.
- `@GeneratedValue(strategy = GenerationType.IDENTITY)` untuk kolom identity.
- `@Enumerated(EnumType.STRING)` untuk semua kolom enum, supaya cocok dengan CHECK constraint.
- Pakai `Instant` untuk kolom waktu, plus `spring.jpa.properties.hibernate.jdbc.time_zone=UTC`.
- Perubahan status di `CALL_SESSION` dan insert ke `CALL_EVENT` dilakukan dalam satu `@Transactional`. Panggilan HTTP ke core banking jangan dilakukan di dalam transaksi itu.
- Pelanggaran unique index panggilan aktif muncul sebagai `ORA-00001`. Tangkap sebagai `DataIntegrityViolationException` dan kembalikan HTTP 409 ("masih ada panggilan aktif").

## 17. Catatan keamanan data

- **Data verifikasi tidak pernah keluar dari core banking.** Agent mengetik jawaban penelepon, backend CS meneruskannya, core banking membalas cocok atau tidak. Hasilnya dicatat sebagai `VERIFIED` atau `VERIFICATION_FAILED` di `CALL_EVENT`.
- **Pengecualian: transaksi terakhir boleh dilihat agent.** Hanya untuk tamu yang sudah `VERIFIED`, hanya selama panggilan berlangsung, dan tanpa saldo. Backend CS meneruskannya dengan `Cache-Control: no-store` dan tidak menyimpannya. Nomor rekening, digit kartu, dan isi transaksi tidak boleh ada di tabel CS, `CALL_EVENT.detail`, atau log. Agent bertanya terbuka dan tidak membacakan daftarnya, dan memilih transaksi yang lebih dari 24 jam karena transaksi terbaru bisa dibuat oleh penipu.
- **Agent tidak boleh menanyakan PIN, password, atau OTP.** Tampilkan pengingat ini di app sebelum panggilan.
- **Data kartu:** jangan pernah menyimpan nomor kartu lengkap, CVV, atau PIN (prinsip PCI DSS).
- **Data pribadi:** `mother_maiden_name` dan `birth_date` di `WONDR_CORE.CUSTOMER` wajib dienkripsi (misalnya Oracle TDE).
- **Rekaman:** rekaman suara termasuk data pribadi menurut UU PDP (UU 27/2022). Tampilkan pemberitahuan "panggilan ini direkam" sebelum panggilan dimulai.
- **Data tamu:** `guest_name`, `guest_phone`, dan `device_id` tamu adalah input yang belum terverifikasi. Jangan dipakai sebagai identitas sebelum statusnya `VERIFIED`.
- **Endpoint tamu** (`POST /api/guest/session`) bisa dipanggil tanpa login, jadi wajib diberi rate limit per `device_id` dan per IP. Di produksi, tambahkan Play Integrity / App Attest supaya hanya aplikasi Wondr resmi yang bisa memanggilnya.
- **Endpoint core banking** (`/mb/**`) hanya bisa diakses backend CS, tidak dari app atau dashboard.
