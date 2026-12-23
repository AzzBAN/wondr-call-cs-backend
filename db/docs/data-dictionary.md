# Data Dictionary · ERD Group

Lab 21

Group: `Kelompok 3` · Tanggal: `1 Desember 2026`

---

# Schema: CS_APP

## Tabel: `STAFF_USER`

Fungsi tabel: Menyimpan akun staf bank, yaitu agent dan admin, yang digunakan untuk autentikasi dashboard CS.

| Kolom           | Tipe Oracle     | Wajib diisi? | Constraint                       | Default                         | Contoh nilai          |
| --------------- | --------------- | ------------ | -------------------------------- | ------------------------------- | --------------------- |
| `id`            | `NUMBER(19)`    | YA           | `PK`                             | `IDENTITY`                      | `1`                   |
| `full_name`     | `VARCHAR2(100)` | YA           |                                  |                                 | `Agent SIM`           |
| `email`         | `VARCHAR2(150)` | YA           | `UQ`; `CK: email = LOWER(email)` |                                 | `agent@example.com`   |
| `password_hash` | `VARCHAR2(100)` | YA           |                                  |                                 | `$2a$10$SIMhash`      |
| `role`          | `VARCHAR2(20)`  | YA           | `CK: AGENT, ADMIN`               |                                 | `AGENT`               |
| `is_active`     | `NUMBER(1)`     | YA           | `CK: 0, 1`                       | `1`                             | `1`                   |
| `last_login_at` | `TIMESTAMP`     | TIDAK        |                                  |                                 | `2026-11-30 08:00:00` |
| `created_at`    | `TIMESTAMP`     | YA           |                                  | `SYS_EXTRACT_UTC(SYSTIMESTAMP)` | `2026-11-30 07:00:00` |
| `updated_at`    | `TIMESTAMP`     | YA           |                                  | `SYS_EXTRACT_UTC(SYSTIMESTAMP)` | `2026-11-30 08:00:00` |

Relasi dari tabel ini: `STAFF_USER 1:0..1 AGENT` lewat kolom `STAFF_USER.id` ke `AGENT.user_id`. Selain itu, `STAFF_USER 1:N CALL_EVENT` lewat kolom `STAFF_USER.id` ke `CALL_EVENT.actor_id`.

## Tabel: `AGENT`

Fungsi tabel: Menyimpan informasi agent CS, termasuk kode pegawai dan status ketersediaan untuk menerima panggilan.

| Kolom               | Tipe Oracle    | Wajib diisi? | Constraint                           | Default                         | Contoh nilai          |
| ------------------- | -------------- | ------------ | ------------------------------------ | ------------------------------- | --------------------- |
| `user_id`           | `NUMBER(19)`   | YA           | `PK`; `FK -> STAFF_USER.id`          |                                 | `1`                   |
| `employee_code`     | `VARCHAR2(20)` | YA           | `UQ`                                 | `'AGT-'` + nomor urut (V10)     | `AGT-000001`          |
| `availability`      | `VARCHAR2(20)` | YA           | `CK: OFFLINE, AVAILABLE, BUSY, AWAY` | `'OFFLINE'`                     | `AVAILABLE`           |
| `status_changed_at` | `TIMESTAMP`    | YA           |                                      | `SYS_EXTRACT_UTC(SYSTIMESTAMP)` | `2026-11-30 08:00:00` |
| `created_at`        | `TIMESTAMP`    | YA           |                                      | `SYS_EXTRACT_UTC(SYSTIMESTAMP)` | `2026-11-30 07:00:00` |

Relasi dari tabel ini: `AGENT 1:N CALL_SESSION` lewat kolom `AGENT.user_id` ke `CALL_SESSION.agent_id`; `AGENT 1:N CALL_SESSION` juga melalui `CALL_SESSION.verified_by`; dan `AGENT 1:N CALL_RECORDING` melalui `CALL_RECORDING.uploaded_by`.

## Tabel: `CUSTOMER`

Fungsi tabel: Menyimpan salinan minimal data nasabah yang pernah melakukan panggilan CS.

| Kolom           | Tipe Oracle     | Wajib diisi? | Constraint | Default                         | Contoh nilai          |
| --------------- | --------------- | ------------ | ---------- | ------------------------------- | --------------------- |
| `id`            | `NUMBER(19)`    | YA           | `PK`       | `IDENTITY`                      | `1`                   |
| `cif_number`    | `VARCHAR2(20)`  | YA           | `UQ`       |                                 | `CIF-SIM-001`         |
| `wondr_user_id` | `VARCHAR2(64)`  | TIDAK        | `UQ`       |                                 | `WONDR-SIM-001`       |
| `full_name`     | `VARCHAR2(100)` | YA           |            |                                 | `Customer SIM`        |
| `phone`         | `VARCHAR2(20)`  | TIDAK        |            |                                 | `081200000001`        |
| `created_at`    | `TIMESTAMP`     | YA           |            | `SYS_EXTRACT_UTC(SYSTIMESTAMP)` | `2026-11-30 07:00:00` |
| `updated_at`    | `TIMESTAMP`     | YA           |            | `SYS_EXTRACT_UTC(SYSTIMESTAMP)` | `2026-11-30 08:00:00` |

Relasi dari tabel ini: `CUSTOMER 1:N CALL_SESSION` lewat kolom `CUSTOMER.id` ke `CALL_SESSION.customer_id`. Relasi bersifat opsional pada sisi panggilan karena tamu yang belum diverifikasi belum memiliki `customer_id`.

## Tabel: `CALL_SESSION`

Fungsi tabel: Menyimpan data utama setiap panggilan CS, mulai dari identitas penelepon, antrean, agent yang menangani, hingga status dan waktu panggilan.

| Kolom                 | Tipe Oracle      | Wajib diisi? | Constraint                                                              | Default                         | Contoh nilai                    |
| --------------------- | ---------------- | ------------ | ----------------------------------------------------------------------- | ------------------------------- | ------------------------------- |
| `id`                  | `NUMBER(19)`     | YA           | `PK`                                                                    | `IDENTITY`                      | `1`                             |
| `call_uuid`           | `VARCHAR2(36)`   | YA           | `UQ`                                                                    |                                 | `SIM-CALL-001`                  |
| `caller_type`         | `VARCHAR2(20)`   | YA           | `CK: AUTHENTICATED, GUEST`                                              |                                 | `AUTHENTICATED`                 |
| `customer_id`         | `NUMBER(19)`     | TIDAK        | `FK -> CUSTOMER.id`; `CK: AUTHENTICATED wajib memiliki customer_id`     |                                 | `1`                             |
| `device_id`           | `VARCHAR2(64)`   | YA           |                                                                         |                                 | `DEVICE-SIM-001`                |
| `guest_name`          | `VARCHAR2(100)`  | TIDAK        | Opsional sejak migrasi V5                                               |                                 | `Guest SIM`                     |
| `guest_phone`         | `VARCHAR2(20)`   | TIDAK        |                                                                         |                                 | `081200000002`                  |
| `call_reason`         | `VARCHAR2(30)`   | YA           | `CK: GENERAL, LOGIN_ISSUE, BLOCK_CARD, FRAUD_REPORT`                    | `'GENERAL'`                     | `GENERAL`                       |
| `verification_status` | `VARCHAR2(20)`   | YA           | `CK: LOGGED_IN, UNVERIFIED, VERIFIED, FAILED`                           |                                 | `LOGGED_IN`                     |
| `verified_by`         | `NUMBER(19)`     | TIDAK        | `FK -> AGENT.user_id`; `CK: wajib jika VERIFIED`                        |                                 | `1`                             |
| `verified_at`         | `TIMESTAMP`      | TIDAK        | `CK: wajib jika VERIFIED`                                               |                                 | `2026-11-30 08:05:00`           |
| `agent_id`            | `NUMBER(19)`     | TIDAK        | `FK -> AGENT.user_id`; `CK: wajib pada RINGING, ONGOING, ENDED, FAILED` |                                 | `1`                             |
| `status`              | `VARCHAR2(20)`   | YA           | `CK: QUEUED, RINGING, ONGOING, ENDED, MISSED, CANCELLED, FAILED`        | `'QUEUED'`                      | `QUEUED`                        |
| `queued_at`           | `TIMESTAMP`      | YA           |                                                                         | `SYS_EXTRACT_UTC(SYSTIMESTAMP)` | `2026-11-30 08:00:00`           |
| `answered_at`         | `TIMESTAMP`      | TIDAK        | `CK: wajib jika ONGOING, ENDED, FAILED`                                 |                                 | `2026-11-30 08:02:00`           |
| `ended_at`            | `TIMESTAMP`      | TIDAK        | `CK: wajib jika ENDED, MISSED, CANCELLED, FAILED`                       |                                 | `2026-11-30 08:10:00`           |
| `duration_sec`        | `NUMBER(10)`     | TIDAK        |                                                                         |                                 | `480`                           |
| `ended_by`            | `VARCHAR2(20)`   | TIDAK        | `CK: CALLER, AGENT, SYSTEM`; wajib untuk status final                   |                                 | `CALLER`                        |
| `agent_notes`         | `VARCHAR2(1000)` | TIDAK        |                                                                         |                                 | `SIM - Pertanyaan layanan umum` |
| `transactions_viewed_at` | `TIMESTAMP`      | TIDAK        | V11                                                                     |                                 | `2026-11-30 08:05:30`           |
| `transactions_confirmed_at` | `TIMESTAMP`      | TIDAK        | V11; `CK: hanya jika transactions_viewed_at terisi`                     |                                 | `2026-11-30 08:06:00`           |

Relasi dari tabel ini: `CALL_SESSION 1:N CALL_EVENT` lewat kolom `CALL_SESSION.id` ke `CALL_EVENT.call_id`; `CALL_SESSION 1:0..1 CALL_FEEDBACK` lewat `CALL_SESSION.id` ke `CALL_FEEDBACK.call_id`; `CALL_SESSION 1:N CALL_QUALITY` lewat `CALL_SESSION.id` ke `CALL_QUALITY.call_id`; dan `CALL_SESSION 1:0..1 CALL_RECORDING` lewat `CALL_SESSION.id` ke `CALL_RECORDING.call_id`.

## Tabel: `CALL_EVENT`

Fungsi tabel: Menyimpan riwayat aktivitas dan perubahan status panggilan sebagai audit trail.

| Kolom        | Tipe Oracle     | Wajib diisi? | Constraint                                                                                                                                                           | Default                         | Contoh nilai          |
| ------------ | --------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | --------------------- |
| `id`         | `NUMBER(19)`    | YA           | `PK`                                                                                                                                                                 | `IDENTITY`                      | `1`                   |
| `call_id`    | `NUMBER(19)`    | YA           | `FK -> CALL_SESSION.id`                                                                                                                                              |                                 | `1`                   |
| `event_type` | `VARCHAR2(30)`  | YA           | `CK: CREATED, RINGING, REJECTED, RING_TIMEOUT, ANSWERED, RECONNECTED, ENDED, CANCELLED, MISSED, FAILED, VERIFIED, VERIFICATION_FAILED, CARD_BLOCKED, FRAUD_REPORTED`; V11 menambah `TRANSACTIONS_VIEWED, TRANSACTIONS_CONFIRMED` |                                 | `CREATED`             |
| `actor_type` | `VARCHAR2(20)`  | YA           | `CK: SYSTEM, CALLER, AGENT, ADMIN`                                                                                                                                   |                                 | `SYSTEM`              |
| `actor_id`   | `NUMBER(19)`    | TIDAK        | `FK -> STAFF_USER.id`; `CK: wajib untuk AGENT/ADMIN dan NULL untuk SYSTEM/CALLER`                                                                                    |                                 | `1`                   |
| `detail`     | `VARCHAR2(500)` | TIDAK        |                                                                                                                                                                      |                                 | `SIM - Call created`  |
| `created_at` | `TIMESTAMP`     | YA           |                                                                                                                                                                      | `SYS_EXTRACT_UTC(SYSTIMESTAMP)` | `2026-11-30 08:00:00` |

Relasi dari tabel ini: `CALL_EVENT N:1 CALL_SESSION` lewat kolom `CALL_EVENT.call_id` ke `CALL_SESSION.id`; `CALL_EVENT N:0..1 STAFF_USER` lewat kolom `CALL_EVENT.actor_id` ke `STAFF_USER.id`.

# Schema: CORE_BANKING

## Tabel: `CB_CUSTOMER`

Fungsi tabel: Menyimpan data utama nasabah Wondr, termasuk identitas, informasi verifikasi, dan kredensial login.

| Kolom                | Tipe Oracle     | Wajib diisi? | Constraint                                | Default                         | Contoh nilai          |
| -------------------- | --------------- | ------------ | ----------------------------------------- | ------------------------------- | --------------------- |
| `id`                 | `NUMBER(19)`    | YA           | `PK`                                      | `IDENTITY`                      | `1`                   |
| `cif_number`         | `VARCHAR2(20)`  | YA           | `UQ`                                      |                                 | `CIF-SIM-001`         |
| `wondr_user_id`      | `VARCHAR2(64)`  | TIDAK        | `UQ`                                      |                                 | `WONDR-SIM-001`       |
| `full_name`          | `VARCHAR2(100)` | YA           |                                           |                                 | `Customer SIM`        |
| `phone`              | `VARCHAR2(20)`  | YA           | `UQ`                                      |                                 | `081200000001`        |
| `birth_date`         | `DATE`          | YA           |                                           |                                 | `2000-01-01`          |
| `mother_maiden_name` | `VARCHAR2(100)` | YA           |                                           |                                 | `SIM-MOTHER`          |
| `password_hash`      | `VARCHAR2(100)` | TIDAK        | `CK: wajib jika wondr_user_id tidak NULL` |                                 | `$2a$10$SIMhash`      |
| `is_active`          | `NUMBER(1)`     | YA           | `CK: 0, 1`                                | `1`                             | `1`                   |
| `created_at`         | `TIMESTAMP`     | YA           |                                           | `SYS_EXTRACT_UTC(SYSTIMESTAMP)` | `2026-11-30 07:00:00` |

Relasi dari tabel ini: `MB_CUSTOMER 1:N MB_CARD` lewat kolom `MB_CUSTOMER.id` ke `MB_CARD.customer_id`; `MB_CUSTOMER 1:N REFRESH_TOKEN` lewat kolom `MB_CUSTOMER.id` ke `REFRESH_TOKEN.customer_id`.

## Tabel: `CB_CARD`

Fungsi tabel: Menyimpan data kartu nasabah, termasuk jenis kartu, nomor tersamarkan, status, dan informasi pemblokiran.

| Kolom             | Tipe Oracle    | Wajib diisi? | Constraint                                           | Default                         | Contoh nilai          |
| ----------------- | -------------- | ------------ | ---------------------------------------------------- | ------------------------------- | --------------------- |
| `id`              | `NUMBER(19)`   | YA           | `PK`                                                 | `IDENTITY`                      | `1`                   |
| `customer_id`     | `NUMBER(19)`   | YA           | `FK -> MB_CUSTOMER.id`                               |                                 | `1`                   |
| `card_type`       | `VARCHAR2(20)` | YA           | `CK: DEBIT, CREDIT`                                  | `'DEBIT'`                       | `DEBIT`               |
| `masked_number`   | `VARCHAR2(19)` | YA           |                                                      |                                 | `5264 **** **** 1234` |
| `last4`           | `CHAR(4)`      | YA           | `CK: harus 4 digit angka`                            |                                 | `1234`                |
| `status`          | `VARCHAR2(20)` | YA           | `CK: ACTIVE, BLOCKED`                                | `'ACTIVE'`                      | `ACTIVE`              |
| `blocked_at`      | `TIMESTAMP`    | TIDAK        | `CK: wajib jika status BLOCKED`                      |                                 | `2026-11-30 09:00:00` |
| `blocked_reason`  | `VARCHAR2(20)` | TIDAK        | `CK: LOST, STOLEN, FRAUD, OTHER`; wajib jika BLOCKED |                                 | `LOST`                |
| `block_ref`       | `VARCHAR2(30)` | TIDAK        | `UQ`; wajib jika BLOCKED                             |                                 | `BLK-SIM-001`         |
| `blocked_channel` | `VARCHAR2(20)` | TIDAK        | `CK: CS_CALL, APP`; wajib jika BLOCKED               |                                 | `CS_CALL`             |
| `blocked_by_ref`  | `VARCHAR2(50)` | TIDAK        |                                                      |                                 | `EMP-SIM-001`         |
| `source_ref`      | `VARCHAR2(50)` | TIDAK        |                                                      |                                 | `SIM-CALL-001`        |
| `created_at`      | `TIMESTAMP`    | YA           |                                                      | `SYS_EXTRACT_UTC(SYSTIMESTAMP)` | `2026-11-30 07:00:00` |

Relasi dari tabel ini: `MB_CARD N:1 MB_CUSTOMER` lewat kolom `MB_CARD.customer_id` ke `MB_CUSTOMER.id`.

## Tabel: `REFRESH_TOKEN`

Fungsi tabel: Menyimpan hash refresh token dan informasi sesi login nasabah Wondr, termasuk masa berlaku, pencabutan, dan rotasi token.

| Kolom         | Tipe Oracle    | Wajib diisi? | Constraint                                                           | Default                                 | Contoh nilai          |
| ------------- | -------------- | ------------ | -------------------------------------------------------------------- | --------------------------------------- | --------------------- |
| `id`          | `NUMBER(19)`   | YA           | `PK`                                                                 | `IDENTITY`                              | `1`                   |
| `customer_id` | `NUMBER(19)`   | YA           | `FK -> MB_CUSTOMER.id`                                               |                                         | `1`                   |
| `token_hash`  | `VARCHAR2(64)` | YA           | `UQ`                                                                 |                                         | `SIM-SHA256-HASH-001` |
| `device_id`   | `VARCHAR2(64)` | YA           |                                                                      |                                         | `DEVICE-SIM-001`      |
| `expires_at`  | `TIMESTAMP`    | YA           |                                                                      | 30 hari setelah dibuat (diisi aplikasi) | `2026-12-30 07:00:00` |
| `revoked_at`  | `TIMESTAMP`    | TIDAK        |                                                                      |                                         | `2026-11-30 08:00:00` |
| `replaced_by` | `NUMBER(19)`   | TIDAK        | `FK -> REFRESH_TOKEN.id`; `CK: jika terisi, revoked_at wajib terisi` |                                         | `2`                   |
| `created_at`  | `TIMESTAMP`    | YA           |                                                                      | `SYS_EXTRACT_UTC(SYSTIMESTAMP)`         | `2026-11-30 07:00:00` |

Relasi dari tabel ini: `REFRESH_TOKEN N:1 MB_CUSTOMER` lewat kolom `REFRESH_TOKEN.customer_id` ke `MB_CUSTOMER.id`; `REFRESH_TOKEN N:0..1 REFRESH_TOKEN` lewat kolom `REFRESH_TOKEN.replaced_by` ke `REFRESH_TOKEN.id` untuk mencatat token pengganti.

## Tabel: `CB_ACCOUNT`

Fungsi tabel: Menyimpan data rekening atau akun perbankan yang dimiliki oleh nasabah.

| Kolom            | Tipe Oracle    | Wajib diisi? | Constraint          | Default      | Contoh nilai           |
| ---------------- | -------------- | ------------ | ------------------- | ------------ | ---------------------- |
| `id`             | `NUMBER(19)`   | YA           | `PK`                | `IDENTITY`\* | `1`                    |
| `customer_id`    | `NUMBER(19)`   | YA           | `FK -> CUSTOMER.id` |              | `1`                    |
| `account_number` | `VARCHAR2(20)` | YA           | `UQ`                |              | `12345678901234567890` |
| `account_type`   | `VARCHAR2(20)` | YA           |                     |              | `SAVINGS`              |
| `status`         | `VARCHAR2(20)` | YA           |                     |              | `ACTIVE`               |
| `created_at`     | `TIMESTAMP`    | YA           |                     |              | `2026-11-30 07:00:00`  |

## Relasi dari tabel ini: `ACCOUNT N:1 CUSTOMER` lewat kolom `ACCOUNT.customer_id` ke `CUSTOMER.id`; `ACCOUNT 1:N CARD` lewat kolom `CARD.account_id` ke `ACCOUNT.id`.

## Tabel: `CB_TRANSACTION`

Fungsi tabel (V11): Menyimpan transaksi rekening. Agent melihat transaksi terakhir untuk mencocokkan penelepon tamu sebelum blokir kartu atau lapor fraud. Saldo tidak disimpan di sini.

| Kolom              | Tipe Oracle     | Wajib diisi? | Constraint                                                                | Default    | Contoh nilai          |
| ------------------ | --------------- | ------------ | ------------------------------------------------------------------------- | ---------- | --------------------- |
| `id`               | `NUMBER(19)`    | YA           | `PK`                                                                      | `IDENTITY` | `1`                   |
| `account_id`       | `NUMBER(19)`    | YA           | `FK -> CB_ACCOUNT.id`                                                     |            | `1`                   |
| `occurred_at`      | `TIMESTAMP`     | YA           |                                                                           |            | `2026-11-29 06:30:00` |
| `amount`           | `NUMBER(15,2)`  | YA           | `CK: lebih dari 0`                                                        |            | `42000`               |
| `direction`        | `VARCHAR2(6)`   | YA           | `CK: DEBIT, CREDIT`                                                       |            | `DEBIT`               |
| `transaction_type` | `VARCHAR2(20)`  | YA           | `CK: TRANSFER, QRIS, CARD_PAYMENT, CASH_WITHDRAWAL, BILL_PAYMENT, SALARY` |            | `QRIS`                |
| `counterparty`     | `VARCHAR2(100)` | TIDAK        |                                                                           |            | `Kopi Senja`          |

Relasi dari tabel ini: `CB_TRANSACTION N:1 CB_ACCOUNT` lewat kolom `CB_TRANSACTION.account_id` ke `CB_ACCOUNT.id`.

## Pemeriksaan sebelum sesi 22

- [x] Setiap tabel pada daftar tabel di spesifikasi memiliki satu bagian di data dictionary ini.
- [x] Setiap tabel memiliki tepat satu `PK`.
- [x] Setiap `FK` menyebut tabel dan kolom yang ditunjuk.
- [x] Kolom uang menggunakan `NUMBER(15,2)` jika ada.
- [x] Kolom yang nilainya dibatasi memiliki `CK` sesuai DDL sumber.
- [x] Setiap kolom memiliki satu contoh nilai simulasi.

**Catatan:** Spesifikasi database ini tidak memiliki kolom uang. Karena itu, tidak ada kolom yang perlu menggunakan `NUMBER(15,2)`. `NUMBER(15)` pada `bytes_sent` dan `bytes_received` adalah jumlah byte, bukan nilai uang.

**Catatan implementasi:** `IDENTITY` dan default timestamp ditulis mengikuti DDL Oracle sumber. `created_at` dicantumkan agar data dictionary mencakup semua kolom aktual dalam DDL. Tidak ada FK antara schema `CS_APP` dan `WONDR_CORE`; hubungan keduanya menggunakan `cif_number` dan API.
