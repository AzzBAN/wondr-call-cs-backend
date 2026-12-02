-- 05 View laporan untuk dashboard dan backend (Lab sesi 23)
-- Nama view WAJIB persis: <awalan>_lap_ringkasan, <awalan>_lap_tanpa_pasangan, <awalan>_cek_validasi, <awalan>_query_utama.

-- 1. Laporan ringkasan untuk dashboard: JOIN minimal 2 tabel ALP group + GROUP BY (filter data UJI bila perlu)
-- CREATE OR REPLACE VIEW <awalan>_lap_ringkasan AS
-- SELECT ... FROM <awalan>_<tabel_1> a JOIN <awalan>_<tabel_2> b ON b.<fk> = a.<pk> GROUP BY ...;

-- 2. Data tanpa pasangan: LEFT JOIN ... WHERE <child>.<pk> IS NULL (atau NOT EXISTS), hasil minimal 1 baris
-- CREATE OR REPLACE VIEW <awalan>_lap_tanpa_pasangan AS SELECT ...;

-- 3. Validasi: tampilkan HANYA data yang melanggar aturan bisnis. Data sehat = 0 baris.
-- CREATE OR REPLACE VIEW <awalan>_cek_validasi AS SELECT ...;

-- 4. Query yang paling sering dipakai aplikasi, apa adanya, WHERE berisi nilai contoh (filter "=" + rentang waktu)
-- CREATE OR REPLACE VIEW <awalan>_query_utama AS
-- SELECT ... FROM <awalan>_<tabel_transaksi> t
-- WHERE t.<kolom_filter> = <nilai contoh>
--   AND t.<kolom_waktu> >= TIMESTAMP '2026-03-01 00:00:00'
--   AND t.<kolom_waktu> <  TIMESTAMP '2026-04-01 00:00:00';

-- Tampilkan hasilnya
-- SELECT * FROM <awalan>_lap_ringkasan;
-- SELECT * FROM <awalan>_lap_tanpa_pasangan;
-- SELECT COUNT(*) AS baris_bermasalah FROM <awalan>_cek_validasi;
-- SELECT * FROM <awalan>_query_utama;

-- Implementasi proyek Wondr (mengikuti 01-ddl.sql).
-- Tabel DDL tidak memakai awalan; view tetap memakai awalan CS_ sesuai ketentuan nama view.

-- 1. Ringkasan panggilan per nasabah dan status (data SIM saja)
CREATE OR REPLACE VIEW CS_LAP_RINGKASAN AS
SELECT c.cif_number, c.full_name, s.status,
       COUNT(*) AS total_panggilan,
       ROUND(AVG(s.duration_sec)) AS rata_rata_detik
FROM CUSTOMER c
JOIN CALL_SESSION s ON s.customer_id = c.id
WHERE c.cif_number LIKE 'SIM-CIF-%'
GROUP BY c.cif_number, c.full_name, s.status;

-- 2. Nasabah core banking yang belum punya rekening (expected: SIM-CIF-04)
CREATE OR REPLACE VIEW CS_LAP_TANPA_PASANGAN AS
SELECT c.cif_number, c.full_name
FROM CB_CUSTOMER c
LEFT JOIN CB_ACCOUNT a ON a.customer_id = c.id
WHERE c.cif_number LIKE 'SIM-CIF-%'
  AND a.id IS NULL;

-- 3. Pelanggaran aturan bisnis yang tidak dijaga constraint (data sehat = 0 baris)
CREATE OR REPLACE VIEW CS_CEK_VALIDASI AS
SELECT a.employee_code AS kode, 'Role staf untuk profil agent bukan AGENT' AS masalah
FROM AGENT a
JOIN STAFF_USER u ON u.id = a.user_id
WHERE u.role <> 'AGENT'
UNION ALL
SELECT s.call_uuid, 'Urutan waktu panggilan tidak valid'
FROM CALL_SESSION s
WHERE s.answered_at < s.queued_at
   OR s.ended_at < s.queued_at
   OR s.ended_at < s.answered_at
UNION ALL
SELECT s.call_uuid, 'Kartu diblokir sebelum identitas nasabah terverifikasi'
FROM CALL_SESSION s
JOIN CALL_EVENT e ON e.call_id = s.id AND e.event_type = 'CARD_BLOCKED'
WHERE s.verification_status NOT IN ('VERIFIED', 'LOGGED_IN')
UNION ALL
SELECT c.masked_number, 'Kartu ACTIVE masih menyimpan data blokir'
FROM CB_CARD c
WHERE c.status = 'ACTIVE' AND (c.blocked_at IS NOT NULL OR c.block_ref IS NOT NULL);

-- 4. Query utama aplikasi: riwayat panggilan satu nasabah dalam satu bulan
CREATE OR REPLACE VIEW CS_QUERY_UTAMA AS
SELECT s.call_uuid, s.call_reason, s.status, s.queued_at
FROM CALL_SESSION s
WHERE s.customer_id = (SELECT id FROM CUSTOMER WHERE cif_number = 'UJI-CIF-0001')
  AND s.queued_at >= TIMESTAMP '2026-03-01 00:00:00'
  AND s.queued_at <  TIMESTAMP '2026-04-01 00:00:00';

-- Tampilkan hasilnya
SELECT * FROM CS_LAP_RINGKASAN ORDER BY cif_number, status;
SELECT * FROM CS_LAP_TANPA_PASANGAN;
SELECT COUNT(*) AS baris_bermasalah FROM CS_CEK_VALIDASI;
SELECT * FROM CS_QUERY_UTAMA ORDER BY queued_at;
