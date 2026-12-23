# Database · In-App Call CS

Schema `CS_APP` di Oracle `FREEPDB1`. Dua jalur yang hidup berdampingan:

- **Skrip lab** (`00-run-all.sql` dan `01`..`07`): membangun ulang skema dasar plus data simulasi. File ini tidak diubah demi penilaian lab.
- **Data contoh tambahan** (`08-transactions.sql`): transaksi Core Banking untuk pengecekan transaksi tamu. Butuh V11, jadi dijalankan sesudah migrasi (lihat bawah).
- **Migrasi** (`migrations/V<n>__<nama>.sql`): semua tambahan di atas skema dasar (tabel Phase 2, consent, mini-ticket, index panggilan aktif). Dijalankan sekali, berurutan, oleh `bun run db:migrate`.

| Perintah | Fungsi |
| --- | --- |
| `bun run db:migrate` | Menjalankan migrasi yang belum dipakai |
| `bun run db:status` | Daftar versi dan statusnya (`APPLIED`, `BASELINE`, `FAILED`, `PENDING`); tidak mengubah apa pun |
| `bun run db:run <file.sql>` | Menjalankan satu file SQL (mendukung `@@include`, blok PL/SQL, `-v` untuk daftar statement) |
| `bun run db:seed-dev-staff` | Membuat akun staf dev yang bisa login (lihat bawah) |

Semua perintah memakai `DB_USER`, `DB_PASSWORD`, `DB_CONNECT_STRING` dari `.env` dan **mencetak `user@connectString` di baris pertama**. Periksa baris itu sebelum lanjut.

## Database baru (kosong)

```sh
bun run db:migrate    # V1 membuat skema dasar, V2 dan seterusnya menambah sisanya
```

Skema dasar dibuat tanpa data simulasi. Untuk data simulasi, jalankan `00-run-all.sql` dulu (database existing di bawah).

## Database yang sudah ada (dibangun lewat `00-run-all.sql`)

```sh
bun run db:migrate
```

Tabel dasar sudah ada, jadi V1 dicatat sebagai `BASELINE` (tidak dijalankan); V2 dan seterusnya dijalankan. Data tidak diubah, kecuali V4 menutup panggilan aktif ganda yang usang bila ada (sebelum unique index dibuat; seed bawaan tidak punya).

## Bangun ulang

```sh
bun run db:run db/00-run-all.sql
bun run db:migrate
bun run db:run db/08-transactions.sql
```

Baris pertama `00-run-all.sql` memanggil `00-drop-extensions.sql`, yang membuang tabel tambahan (dan riwayat migrasi) lebih dulu. Tanpa itu `DROP TABLE` di `01-ddl.sql` gagal dengan ORA-02449. **Sesudah rebuild wajib `bun run db:migrate`**; backend menolak start bila skema belum mencapai versi yang dibutuhkan (`REQUIRED_SCHEMA_VERSION` di `src/schema-version.ts`).

Atau sekaligus dengan akun staf dev (khusus development, meminta konfirmasi nama database):

```sh
DEV_STAFF_PASSWORD='minimal-8-karakter' bun run db:reset               # semua data dihapus, id mulai dari 1 lagi
DEV_STAFF_PASSWORD='minimal-8-karakter' bun run db:reset --keep-calls  # panggilan dari aplikasi dipertahankan
```

Panggilan contoh yang masih antre (`SIM-`/`UJI-`) dibatalkan supaya tidak berdering ke agent pertama yang online, dan agent contoh yang `AVAILABLE` dibuat `OFFLINE` supaya panggilan asli tidak berdering ke agent tanpa browser; `db:run db/00-run-all.sql` tetap membiarkannya antre untuk latihan `06-transaksi.sql`. Kode pegawai staf yang dipertahankan `--keep-calls` dibuat ulang, jadi bisa berbeda dari sebelum reset.

Hentikan backend dan core-sim dulu. `--keep-calls` menyimpan panggilan yang bukan data `SIM-`/`UJI-` (beserta event, consent, rekaman, tiket, serta staf dan nasabah yang dirujuk) ke tabel `KEEP_*`, lalu memasukkannya lagi dengan id baru. Bila berhenti di tengah, jalankan lagi dengan `--keep-calls`; tabel `KEEP_*` baru dihapus setelah semuanya kembali.

## Transaksi contoh (`08-transactions.sql`)

```sh
bun run db:run db/08-transactions.sql
```

Mengisi `CB_TRANSACTION` dengan waktu relatif terhadap sekarang. **Jalankan lagi sebelum demo** supaya tanggalnya baru: transaksi yang lebih dari 90 hari tidak ditampilkan ke agent. Skrip ini menghapus semua isi `CB_TRANSACTION` lalu membuatnya lagi; data panggilan tidak disentuh. `db:reset` menjalankannya sendiri.

- `SIM-CIF-03` (kartu `0003`): alur normal, termasuk satu transaksi yang belum 24 jam.
- `SIM-CIF-02` (kartu `0002`): hanya transaksi lama, jadi daftarnya kosong.

## Menambah migrasi

1. Buat `migrations/V<n+1>__<nama_snake_case>.sql`. Nomor harus berurutan tanpa celah.
2. Tulis aman diulang: Oracle meng-commit setiap DDL, jadi migrasi yang gagal di tengah harus bisa dilanjutkan. Pakai `CREATE TABLE/INDEX IF NOT EXISTS`, atau blok PL/SQL yang mengecek `user_constraints` / `user_tab_columns` dulu. Jangan `DROP` atau menulis ulang data.
3. Header komentar berbahasa Indonesia seperti file lain.
4. Jangan ubah file yang sudah dipakai: checksum dicek, dan perubahan membuat `db:migrate` berhenti. Perbaikan = versi baru. (Pengecualian: versi berstatus `FAILED` boleh diperbaiki, lalu `db:migrate` mencobanya lagi.)
5. Naikkan `REQUIRED_SCHEMA_VERSION` di `src/schema-version.ts` bila kode membutuhkan migrasi itu, dan tambahkan drop tabel barunya ke `00-drop-extensions.sql`.

Gagal? `db:migrate` berhenti pada error pertama dengan `file:baris: ORA-xxxxx` dan exit code 1. Perbaiki penyebabnya, jalankan lagi. Dua `db:migrate` bersamaan aman: yang kedua menunggu (maksimal `MIGRATE_LOCK_WAIT_SEC`, bawaan 120 detik) lalu menemukan semuanya sudah terpasang.

## Akun staf dev

Staf di `02-seed.sql` memakai hash palsu dan tidak bisa login. Untuk uji login:

```sh
DEV_STAFF_PASSWORD='minimal-8-karakter' bun run db:seed-dev-staff
```

Membuat/memperbarui `agent1@dev.local`, `agent2@dev.local` (kode pegawai dibuat database), `supervisor@dev.local`, `admin@dev.local`. Aman diulang: password direset, id tetap. Menolak berjalan bila `NODE_ENV=production`.
