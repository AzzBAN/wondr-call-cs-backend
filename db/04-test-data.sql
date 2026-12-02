-- 04 Test data untuk optimasi (Lab sesi 23)
-- Tabel transaksi utama group minimal 5.000 baris (disarankan 50.000) dengan penanda UJI.
-- PENTING: sebar ke banyak parent test (±500 akun/pembeli/kurir untuk test). Hasil test contoh: 6.000 baris di 10 parent
-- membuat optimizer tetap memilih full scan sehingga index tidak terpakai; 50.000 baris di 500 parent -> INDEX RANGE SCAN.
-- Pakai parent test terpisah (kode UJI) supaya laporan data SIM tidak berubah. Semua constraint tetap berlaku.

-- 1. Parent test
-- INSERT INTO <awalan>_<tabel_parent> (<kode>, ...)
-- SELECT '<KODE>-UJI-' || LPAD(LEVEL, 4, '0'), ...
-- FROM dual CONNECT BY LEVEL <= 500;

-- 2. Baris test di tabel transaksi utama
-- INSERT INTO <awalan>_<tabel_transaksi> (<kolom>, ...)
-- SELECT 'UJI-' || LPAD(n.lvl, 6, '0'),
--        i.<parent>_id,
--        TIMESTAMP '2025-01-01 08:00:00' + NUMTODSINTERVAL(MOD(n.lvl * 37, 455), 'DAY'),
--        ...
-- FROM (SELECT LEVEL AS lvl FROM dual CONNECT BY LEVEL <= 50000) n
-- JOIN <awalan>_<tabel_parent> i ON i.<kode> = '<KODE>-UJI-' || LPAD(MOD(n.lvl, 500) + 1, 4, '0');
-- COMMIT;

-- 3. Statistik
-- BEGIN DBMS_STATS.GATHER_TABLE_STATS(USER, '<AWALAN>_<TABEL_TRANSAKSI>'); END;
-- /

-- Implementasi proyek Wondr (mengikuti 01-ddl.sql).
-- Data UJI untuk membandingkan execution plan: 500 nasabah UJI x 100 panggilan = 50.000 baris CALL_SESSION.

-- 1. Parent test
INSERT INTO CUSTOMER (cif_number, full_name, created_at, updated_at)
SELECT 'UJI-CIF-' || LPAD(LEVEL, 4, '0'), 'Nasabah Uji ' || LEVEL, SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual CONNECT BY LEVEL <= 500;

-- 2. Baris test di tabel transaksi utama (status MISSED: wajib ended_at + ended_by, tidak butuh agent)
INSERT INTO CALL_SESSION (call_uuid, caller_type, customer_id, device_id, call_reason, verification_status, status, queued_at, ended_at, ended_by)
SELECT 'UJI-' || LPAD(n.lvl, 6, '0'), 'AUTHENTICATED', c.id, 'UJI-DEVICE-' || n.lvl, 'GENERAL', 'LOGGED_IN', 'MISSED',
       TIMESTAMP '2025-01-01 08:00:00' + NUMTODSINTERVAL(MOD(n.lvl * 37, 455), 'DAY'),
       TIMESTAMP '2025-01-01 08:05:00' + NUMTODSINTERVAL(MOD(n.lvl * 37, 455), 'DAY'),
       'SYSTEM'
FROM (SELECT LEVEL AS lvl FROM dual CONNECT BY LEVEL <= 50000) n
JOIN CUSTOMER c ON c.cif_number = 'UJI-CIF-' || LPAD(MOD(n.lvl - 1, 500) + 1, 4, '0');
COMMIT;

-- 3. Statistik
BEGIN
  DBMS_STATS.GATHER_TABLE_STATS(USER, 'CALL_SESSION');
  DBMS_STATS.GATHER_TABLE_STATS(USER, 'CUSTOMER');
END;
/
