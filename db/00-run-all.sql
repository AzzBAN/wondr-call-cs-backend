-- 00 Bangun ulang database group dari nol
-- Buka file ini di VS Code, pasang koneksi ALP_DEV @ FREEPDB1, tekan F5 (Run Script).
-- Harus aman dijalankan berkali-kali: 01-ddl.sql menghapus objek lama dulu.
-- 03-test-invalid.sql dan 06-transaksi.sql tidak dipanggil di sini (sengaja memicu error); jalankan terpisah.
-- 00-drop-extensions.sql membuang tabel tambahan dari db/migrations/ dulu (kalau ada); sesudah file ini jalankan `bun run db:migrate`.
-- File yang belum diisi (hanya komentar) tetap aman dipanggil.

@@00-drop-extensions.sql
@@01-ddl.sql
@@02-seed.sql
@@04-test-data.sql
@@05-laporan.sql
@@07-index.sql

-- TODO sesi 22: ringkasan jumlah baris tiap tabel ALP group, mis.
-- SELECT '<AWALAN>_<TABEL_1>' AS tabel, COUNT(*) AS jumlah FROM <awalan>_<tabel_1>
-- UNION ALL SELECT '<AWALAN>_<TABEL_2>', COUNT(*) FROM <awalan>_<tabel_2>;
