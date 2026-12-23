-- 02 Seed simulasi Wondr In-App Call CS. Jalankan setelah 01-ddl.sql.
-- Target seed: 5.000 sesi (4.000 login, 1.000 tamu) dan 13.969 event.
-- CS: 500 nasabah, 20 profil agent, dan 22 akun staf (20 agent + 2 admin).
-- Core Banking: 550 nasabah, 650 rekening, 500 kartu, dan 600 refresh token.
-- Data UJI untuk pengukuran indeks dibuat terpisah di 04-test-data.sql.
-- Kode agent AGT-000001..AGT-000020 sama dengan yang dibuat ulang oleh migrasi V10 (urut user_id).
-- Kode SIM, email example.com, dan hash kata sandi placeholder digunakan untuk data simulasi.

-- SIM-CIF-04 sengaja tidak punya rekening untuk laporan data tanpa pasangan.
INSERT INTO CB_CUSTOMER (
    cif_number, wondr_user_id, full_name, phone, birth_date, mother_maiden_name, password_hash, is_active,
       created_at
)
SELECT 'SIM-CIF-01', 'SIM-USER-01', 'Nadia Putri', '080000000001', DATE '1993-04-12', 'Ibu Simulasi 1',
       'HASH-SIMULASI-BUKAN-PASSWORD', 1, SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT 'SIM-CIF-02', NULL, 'Andi Pratama', '080000000002', DATE '1994-04-12', 'Ibu Simulasi 2', NULL, 1,
       SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT 'SIM-CIF-03', 'SIM-USER-03', 'Maya Sari', '080000000003', DATE '1995-04-12', 'Ibu Simulasi 3',
       'HASH-SIMULASI-BUKAN-PASSWORD', 1, SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT 'SIM-CIF-04', 'SIM-USER-04', 'Dimas Saputra', '080000000004', DATE '1996-04-12', 'Ibu Simulasi 4',
       'HASH-SIMULASI-BUKAN-PASSWORD', 1, SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT 'SIM-CIF-B' || LPAD(n, 4, '0'), 'SIM-USER-B' || LPAD(n, 4, '0'),
       'Nasabah Simulasi ' || n, '08990000' || LPAD(n, 4, '0'),
       DATE '1975-01-01' + MOD(n * 137, 10958), 'Ibu Simulasi ' || n,
       'HASH-SIMULASI-BUKAN-PASSWORD', 1, TIMESTAMP '2025-10-01 00:00:00'
FROM (SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 546);

INSERT INTO CB_ACCOUNT (
    customer_id, account_number, account_type, status, created_at
)
SELECT (SELECT id FROM CB_CUSTOMER WHERE cif_number = 'SIM-CIF-01'), TO_CHAR(TRUNC(DBMS_RANDOM.VALUE(1000000000, 10000000000))), 'SAVINGS', 'ACTIVE',
       SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT (SELECT id FROM CB_CUSTOMER WHERE cif_number = 'SIM-CIF-02'), TO_CHAR(TRUNC(DBMS_RANDOM.VALUE(1000000000, 10000000000))), 'SAVINGS', 'ACTIVE',
       SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT (SELECT id FROM CB_CUSTOMER WHERE cif_number = 'SIM-CIF-03'), TO_CHAR(TRUNC(DBMS_RANDOM.VALUE(1000000000, 10000000000))), 'SAVINGS', 'ACTIVE',
       SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT id, TO_CHAR(TRUNC(DBMS_RANDOM.VALUE(1000000000, 10000000000))), 'SAVINGS', 'ACTIVE',
       TIMESTAMP '2025-10-02 00:00:00'
FROM CB_CUSTOMER WHERE cif_number LIKE 'SIM-CIF-B%'
UNION ALL
SELECT id, TO_CHAR(TRUNC(DBMS_RANDOM.VALUE(1000000000, 10000000000))), 'SAVINGS', 'ACTIVE',
       TIMESTAMP '2025-11-01 00:00:00'
FROM CB_CUSTOMER WHERE cif_number BETWEEN 'SIM-CIF-B0001' AND 'SIM-CIF-B0101';

INSERT INTO CB_CARD (
    account_id, card_type, masked_number, last4, status, blocked_at, blocked_reason, block_ref, blocked_channel,
       created_at, blocked_by_ref, source_ref
)
SELECT (SELECT a.id FROM CB_ACCOUNT a JOIN CB_CUSTOMER c ON c.id = a.customer_id WHERE c.cif_number = 'SIM-CIF-01'), 'DEBIT', '9999 **** **** 0001', '0001',
       'ACTIVE', NULL, NULL, NULL, NULL, SYS_EXTRACT_UTC(SYSTIMESTAMP), NULL, NULL
FROM dual
UNION ALL
SELECT (SELECT a.id FROM CB_ACCOUNT a JOIN CB_CUSTOMER c ON c.id = a.customer_id WHERE c.cif_number = 'SIM-CIF-02'), 'DEBIT', '9999 **** **** 0002', '0002',
       'BLOCKED', SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '26' MINUTE, 'LOST', 'SIM-BLOCK-02', 'CS_CALL',
       SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '30' DAY, 'AGT-000001', 'SIM-CALL-02'
FROM dual
UNION ALL
SELECT (SELECT a.id FROM CB_ACCOUNT a JOIN CB_CUSTOMER c ON c.id = a.customer_id WHERE c.cif_number = 'SIM-CIF-03'), 'CREDIT', '9999 **** **** 0003', '0003',
       'ACTIVE', NULL, NULL, NULL, NULL, SYS_EXTRACT_UTC(SYSTIMESTAMP), NULL, NULL
FROM dual
UNION ALL
SELECT id, CASE WHEN MOD(n, 5) = 0 THEN 'CREDIT' ELSE 'DEBIT' END,
       '9998 **** **** ' || LPAD(n, 4, '0'), LPAD(n, 4, '0'),
       CASE WHEN MOD(n, 10) = 0 THEN 'BLOCKED' ELSE 'ACTIVE' END,
       CASE WHEN MOD(n, 10) = 0 THEN TIMESTAMP '2026-02-01 00:00:00' END,
       CASE WHEN MOD(n, 10) = 0 THEN 'LOST' END,
       CASE WHEN MOD(n, 10) = 0 THEN 'SIM-BLOCK-B' || LPAD(n, 4, '0') END,
       CASE WHEN MOD(n, 10) = 0 THEN 'APP' END,
       TIMESTAMP '2025-10-03 00:00:00', NULL, NULL
FROM CB_ACCOUNT a
JOIN (SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 497) s
  ON a.customer_id = (SELECT c.id FROM CB_CUSTOMER c WHERE c.cif_number = 'SIM-CIF-B' || LPAD(s.n, 4, '0'))
  AND a.created_at = TIMESTAMP '2025-10-02 00:00:00';

-- Token aktif, kedaluwarsa, dan dicabut.
INSERT INTO CB_REFRESH_TOKEN (
    customer_id, token_hash, device_id, expires_at, revoked_at, created_at
)
SELECT (SELECT id FROM CB_CUSTOMER WHERE cif_number = 'SIM-CIF-01'),
       LOWER(RAWTOHEX(STANDARD_HASH('SIM-TOKEN-01B', 'SHA256'))), 'SIM-DEVICE-01',
       SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '30' DAY, NULL, SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT (SELECT id FROM CB_CUSTOMER WHERE cif_number = 'SIM-CIF-03'),
       LOWER(RAWTOHEX(STANDARD_HASH('SIM-TOKEN-03', 'SHA256'))), 'SIM-DEVICE-03',
       SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '30' DAY, NULL, SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT (SELECT id FROM CB_CUSTOMER WHERE cif_number = 'SIM-CIF-04'),
       LOWER(RAWTOHEX(STANDARD_HASH('SIM-TOKEN-04', 'SHA256'))), 'SIM-DEVICE-04',
       SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '30' DAY, SYS_EXTRACT_UTC(SYSTIMESTAMP),
       SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '2' DAY
FROM dual
UNION ALL
SELECT c.id, LOWER(RAWTOHEX(STANDARD_HASH('SIM-TOKEN-B' || n, 'SHA256'))),
       'SIM-TOKEN-DEVICE-' || n,
       SYS_EXTRACT_UTC(SYSTIMESTAMP) + NUMTODSINTERVAL(
           CASE WHEN MOD(n, 5) = 0 THEN -1 ELSE 30 END, 'DAY'),
       CASE WHEN MOD(n, 5) = 1 THEN SYS_EXTRACT_UTC(SYSTIMESTAMP) END,
       SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '2' DAY
FROM (SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 596) s
JOIN CB_CUSTOMER c ON c.cif_number = 'SIM-CIF-B' || LPAD(MOD(n - 1, 450) + 1, 4, '0');

-- Token lama perlu merujuk ke token pengganti yang sudah tersimpan.
INSERT INTO CB_REFRESH_TOKEN (customer_id, token_hash, device_id, expires_at, revoked_at, replaced_by, created_at)
VALUES ((SELECT id FROM CB_CUSTOMER WHERE cif_number = 'SIM-CIF-01'), LOWER(RAWTOHEX(STANDARD_HASH('SIM-TOKEN-01A', 'SHA256'))), 'SIM-DEVICE-01',
        SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '29' DAY, SYS_EXTRACT_UTC(SYSTIMESTAMP),
        (SELECT id FROM CB_REFRESH_TOKEN WHERE token_hash = LOWER(RAWTOHEX(STANDARD_HASH('SIM-TOKEN-01B', 'SHA256')))),
        SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '1' DAY);

INSERT INTO STAFF_USER (
    full_name, email, password_hash, role, created_at, updated_at
)
SELECT 'Staf Simulasi 1', 'sim-staff-01@example.com', 'HASH-SIMULASI-BUKAN-PASSWORD', 'AGENT',
       SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT 'Staf Simulasi 2', 'sim-staff-02@example.com', 'HASH-SIMULASI-BUKAN-PASSWORD', 'AGENT',
       SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT 'Staf Simulasi 3', 'sim-staff-03@example.com', 'HASH-SIMULASI-BUKAN-PASSWORD', 'AGENT',
       SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT 'Staf Simulasi 4', 'sim-staff-04@example.com', 'HASH-SIMULASI-BUKAN-PASSWORD', 'ADMIN',
       SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT 'Staf Simulasi ' || n, 'sim-staff-b' || LPAD(n, 2, '0') || '@example.com',
       'HASH-SIMULASI-BUKAN-PASSWORD', CASE WHEN n = 18 THEN 'ADMIN' ELSE 'AGENT' END,
       TIMESTAMP '2025-10-01 00:00:00', SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM (SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 18);

INSERT INTO AGENT (
    user_id, employee_code, availability, status_changed_at, created_at
)
SELECT (SELECT id FROM STAFF_USER WHERE email = 'sim-staff-01@example.com'), 'AGT-000001', 'AVAILABLE',
       SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT (SELECT id FROM STAFF_USER WHERE email = 'sim-staff-02@example.com'), 'AGT-000002', 'AVAILABLE',
       SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT (SELECT id FROM STAFF_USER WHERE email = 'sim-staff-03@example.com'), 'AGT-000003', 'OFFLINE',
       SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT u.id, 'AGT-' || LPAD(n + 3, 6, '0'),
       CASE WHEN n <= 5 THEN 'BUSY' WHEN n = 6 THEN 'AWAY'
            WHEN n = 7 THEN 'OFFLINE' ELSE 'AVAILABLE' END,
       SYS_EXTRACT_UTC(SYSTIMESTAMP), u.created_at
FROM (SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 17) s
JOIN STAFF_USER u ON u.email = 'sim-staff-b' || LPAD(n, 2, '0') || '@example.com';

INSERT INTO CUSTOMER (
    cif_number, wondr_user_id, full_name, phone, created_at, updated_at
)
SELECT 'SIM-CIF-01', 'SIM-USER-01', 'Nadia Putri', '080000000001', SYS_EXTRACT_UTC(SYSTIMESTAMP),
       SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT 'SIM-CIF-02', NULL, 'Andi Pratama', '080000000002', SYS_EXTRACT_UTC(SYSTIMESTAMP),
       SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT 'SIM-CIF-03', 'SIM-USER-03', 'Maya Sari', '080000000003', SYS_EXTRACT_UTC(SYSTIMESTAMP),
       SYS_EXTRACT_UTC(SYSTIMESTAMP)
FROM dual
UNION ALL
SELECT cif_number, wondr_user_id, full_name, phone, created_at, created_at
FROM CB_CUSTOMER WHERE cif_number BETWEEN 'SIM-CIF-B0001' AND 'SIM-CIF-B0497';

-- SIM-CALL-01 dan SIM-CALL-03 dipakai untuk uji transaksi.
-- SIM-CALL-02 adalah contoh tamu terverifikasi dengan kartu diblokir.
INSERT INTO CALL_SESSION (
    call_uuid, caller_type, customer_id, device_id, guest_name, call_reason, verification_status, agent_id, status,
       queued_at, answered_at, ended_at, duration_sec, ended_by, guest_phone, verified_by, verified_at, agent_notes
)
WITH simulasi AS (
    SELECT LEVEL AS nomor,
           CASE WHEN MOD(LEVEL, 5) = 0 AND LEVEL <= 4990 THEN 1 ELSE 0 END AS tamu,
           CASE WHEN LEVEL > 4977 THEN SYS_EXTRACT_UTC(SYSTIMESTAMP)
                    - NUMTODSINTERVAL(4998 - LEVEL, 'MINUTE')
                ELSE TIMESTAMP '2026-01-01 00:00:00'
                    + NUMTODSINTERVAL(LEVEL * 26, 'MINUTE') END AS waktu_antre,
           CASE WHEN LEVEL > 4992 THEN 'ONGOING'
                WHEN LEVEL > 4977 THEN 'QUEUED'
                WHEN MOD(LEVEL, 10) = 0 THEN 'CANCELLED'
                WHEN MOD(LEVEL, 10) = 1 THEN 'MISSED'
                ELSE 'ENDED' END AS status
    FROM dual
    CONNECT BY LEVEL <= 4997
)
SELECT 'SIM-CALL-01', 'AUTHENTICATED', (SELECT id FROM CUSTOMER WHERE cif_number = 'SIM-CIF-01'), 'SIM-DEVICE-01',
       NULL, 'FRAUD_REPORT', 'LOGGED_IN', NULL, 'QUEUED', SYS_EXTRACT_UTC(SYSTIMESTAMP), NULL, NULL, NULL, NULL,
       NULL, NULL, NULL, NULL
FROM dual
UNION ALL
SELECT 'SIM-CALL-02', 'GUEST', (SELECT id FROM CUSTOMER WHERE cif_number = 'SIM-CIF-02'), 'SIM-DEVICE-02',
       'Andi Pratama', 'BLOCK_CARD', 'VERIFIED', (SELECT user_id FROM AGENT WHERE employee_code = 'AGT-000001'),
       'ENDED', SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '31' MINUTE,
       SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '30' MINUTE, SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '25' MINUTE,
       300, 'AGENT', '080000000002', (SELECT user_id FROM AGENT WHERE employee_code = 'AGT-000001'),
       SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '27' MINUTE, 'SIM - Kartu debit hilang, sudah diblokir'
FROM dual
UNION ALL
SELECT 'SIM-CALL-03', 'GUEST', NULL, 'SIM-DEVICE-03', 'Tamu Simulasi', 'GENERAL', 'UNVERIFIED', NULL, 'QUEUED',
       SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '10' SECOND, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
FROM dual
UNION ALL
SELECT 'SIM-BULK-' || LPAD(s.nomor, 4, '0'),
       CASE WHEN s.tamu = 1 THEN 'GUEST' ELSE 'AUTHENTICATED' END,
       c.id,
       'SIM-DEVICE-BULK-' || LPAD(s.nomor, 4, '0'),
       CASE WHEN s.tamu = 1 THEN 'Tamu Simulasi ' || s.nomor END,
       CASE MOD(s.nomor, 4)
           WHEN 0 THEN 'GENERAL'
           WHEN 1 THEN 'LOGIN_ISSUE'
           WHEN 2 THEN 'BLOCK_CARD'
           ELSE 'FRAUD_REPORT'
       END,
       CASE WHEN s.tamu = 1 THEN 'UNVERIFIED' ELSE 'LOGGED_IN' END,
       CASE WHEN s.status IN ('ENDED', 'ONGOING') THEN a.user_id END,
       s.status,
       s.waktu_antre,
       CASE WHEN s.status IN ('ENDED', 'ONGOING') THEN s.waktu_antre + INTERVAL '30' SECOND END,
       CASE WHEN s.status = 'ENDED' THEN s.waktu_antre + INTERVAL '330' SECOND
            WHEN s.status IN ('CANCELLED', 'MISSED') THEN s.waktu_antre + INTERVAL '1' MINUTE END,
       CASE WHEN s.status = 'ENDED' THEN 300 END,
       CASE s.status
           WHEN 'CANCELLED' THEN 'CALLER'
           WHEN 'MISSED' THEN 'SYSTEM'
           WHEN 'ENDED' THEN 'AGENT'
       END, NULL, NULL, NULL, NULL
FROM simulasi s
LEFT JOIN CUSTOMER c ON s.tamu = 0 AND c.cif_number = 'SIM-CIF-B' || LPAD(
    CASE WHEN MOD(s.nomor, 100) = 99 THEN 451 + MOD(TRUNC(s.nomor / 100), 20)
         ELSE 1 + MOD(s.nomor + TRUNC(s.nomor / 450), 450) END, 4, '0')
JOIN AGENT a ON a.employee_code = 'AGT-' || LPAD(
    CASE WHEN s.status = 'ONGOING' THEN s.nomor - 4989
         ELSE 1 + MOD(s.nomor + TRUNC(s.nomor / 20), 20) END, 6, '0');

-- Audit sesi contoh dan sesi tambahan.
INSERT INTO CALL_EVENT (
    call_id, event_type, actor_type, actor_id, created_at, detail
)
SELECT (SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-01'), 'CREATED', 'CALLER', NULL,
       SYS_EXTRACT_UTC(SYSTIMESTAMP), NULL
FROM dual
UNION ALL
SELECT (SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-02'), 'CREATED', 'CALLER', NULL,
       SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '31' MINUTE, NULL
FROM dual
UNION ALL
SELECT (SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-02'), 'RINGING', 'SYSTEM', NULL,
       SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '30' MINUTE - INTERVAL '10' SECOND, NULL
FROM dual
UNION ALL
SELECT (SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-02'), 'ANSWERED', 'AGENT',
       (SELECT user_id FROM AGENT WHERE employee_code = 'AGT-000001'),
       SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '30' MINUTE, NULL
FROM dual
UNION ALL
SELECT (SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-02'), 'VERIFIED', 'AGENT',
       (SELECT user_id FROM AGENT WHERE employee_code = 'AGT-000001'),
       SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '27' MINUTE, NULL
FROM dual
UNION ALL
SELECT (SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-02'), 'CARD_BLOCKED', 'AGENT',
       (SELECT user_id FROM AGENT WHERE employee_code = 'AGT-000001'),
       SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '26' MINUTE, 'last4=0002;reason=LOST;core_ref=SIM-BLOCK-02'
FROM dual
UNION ALL
SELECT (SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-02'), 'ENDED', 'AGENT',
       (SELECT user_id FROM AGENT WHERE employee_code = 'AGT-000001'),
       SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '25' MINUTE, NULL
FROM dual
UNION ALL
SELECT (SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-03'), 'CREATED', 'CALLER', NULL,
       SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '10' SECOND, NULL
FROM dual
UNION ALL
SELECT id, 'CREATED', 'CALLER', NULL, queued_at, NULL
FROM CALL_SESSION WHERE call_uuid LIKE 'SIM-BULK-%'
UNION ALL
SELECT id, 'ANSWERED', 'AGENT', agent_id, answered_at, NULL
FROM CALL_SESSION WHERE call_uuid LIKE 'SIM-BULK-%' AND status IN ('ENDED', 'ONGOING')
UNION ALL
SELECT id, status, ended_by, agent_id, ended_at, NULL
FROM CALL_SESSION
WHERE call_uuid LIKE 'SIM-BULK-%' AND status IN ('ENDED', 'CANCELLED', 'MISSED');

COMMIT;

-- ===== ARSIP VERSI SEBELUM PENGGABUNGAN INSERT =====
-- -- 02 Seed simulasi Wondr In-App Call CS. Jalankan setelah 01-ddl.sql.
-- -- Target seed: 5.000 sesi (4.000 login, 1.000 tamu) dan 13.969 event.
-- -- CS: 500 nasabah, 20 profil agent, dan 22 akun staf (20 agent + 2 admin).
-- -- Core Banking: 550 nasabah, 650 rekening, 500 kartu, dan 600 refresh token.
-- -- Data UJI untuk pengukuran indeks dibuat terpisah di 04-test-data.sql.
-- -- Kode SIM, email example.com, dan hash kata sandi placeholder digunakan untuk data simulasi.
--
-- -- ===== CONTOH TETAP: CORE BANKING =====
-- -- SIM-CIF-04 sengaja tidak punya rekening untuk laporan data tanpa pasangan.
-- INSERT INTO CB_CUSTOMER (cif_number, wondr_user_id, full_name, phone, birth_date, mother_maiden_name, password_hash, is_active, created_at)
-- VALUES ('SIM-CIF-01', 'SIM-USER-01', 'Nadia Putri', '080000000001', DATE '1993-04-12', 'Ibu Simulasi 1', 'HASH-SIMULASI-BUKAN-PASSWORD', 1, SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO CB_CUSTOMER (cif_number, wondr_user_id, full_name, phone, birth_date, mother_maiden_name, password_hash, is_active, created_at)
-- VALUES ('SIM-CIF-02', NULL, 'Andi Pratama', '080000000002', DATE '1994-04-12', 'Ibu Simulasi 2', NULL, 1, SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO CB_CUSTOMER (cif_number, wondr_user_id, full_name, phone, birth_date, mother_maiden_name, password_hash, is_active, created_at)
-- VALUES ('SIM-CIF-03', 'SIM-USER-03', 'Maya Sari', '080000000003', DATE '1995-04-12', 'Ibu Simulasi 3', 'HASH-SIMULASI-BUKAN-PASSWORD', 1, SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO CB_CUSTOMER (cif_number, wondr_user_id, full_name, phone, birth_date, mother_maiden_name, password_hash, is_active, created_at)
-- VALUES ('SIM-CIF-04', 'SIM-USER-04', 'Dimas Saputra', '080000000004', DATE '1996-04-12', 'Ibu Simulasi 4', 'HASH-SIMULASI-BUKAN-PASSWORD', 1, SYS_EXTRACT_UTC(SYSTIMESTAMP));
--
-- INSERT INTO CB_ACCOUNT (customer_id, account_number, account_type, status, created_at)
-- VALUES ((SELECT id FROM CB_CUSTOMER WHERE cif_number = 'SIM-CIF-01'), TO_CHAR(TRUNC(DBMS_RANDOM.VALUE(1000000000, 10000000000))), 'SAVINGS', 'ACTIVE', SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO CB_ACCOUNT (customer_id, account_number, account_type, status, created_at)
-- VALUES ((SELECT id FROM CB_CUSTOMER WHERE cif_number = 'SIM-CIF-02'), TO_CHAR(TRUNC(DBMS_RANDOM.VALUE(1000000000, 10000000000))), 'SAVINGS', 'ACTIVE', SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO CB_ACCOUNT (customer_id, account_number, account_type, status, created_at)
-- VALUES ((SELECT id FROM CB_CUSTOMER WHERE cif_number = 'SIM-CIF-03'), TO_CHAR(TRUNC(DBMS_RANDOM.VALUE(1000000000, 10000000000))), 'SAVINGS', 'ACTIVE', SYS_EXTRACT_UTC(SYSTIMESTAMP));
--
-- INSERT INTO CB_CARD (account_id, card_type, masked_number, last4, status, created_at)
-- VALUES ((SELECT a.id FROM CB_ACCOUNT a JOIN CB_CUSTOMER c ON c.id = a.customer_id WHERE c.cif_number = 'SIM-CIF-01'), 'DEBIT', '9999 **** **** 0001', '0001', 'ACTIVE', SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO CB_CARD (account_id, card_type, masked_number, last4, status, blocked_at, blocked_reason, block_ref, blocked_channel, blocked_by_ref, source_ref, created_at)
-- VALUES ((SELECT a.id FROM CB_ACCOUNT a JOIN CB_CUSTOMER c ON c.id = a.customer_id WHERE c.cif_number = 'SIM-CIF-02'), 'DEBIT', '9999 **** **** 0002', '0002', 'BLOCKED',
--         SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '26' MINUTE, 'LOST', 'SIM-BLOCK-02', 'CS_CALL', 'AGT-000001', 'SIM-CALL-02', SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '30' DAY);
-- INSERT INTO CB_CARD (account_id, card_type, masked_number, last4, status, created_at)
-- VALUES ((SELECT a.id FROM CB_ACCOUNT a JOIN CB_CUSTOMER c ON c.id = a.customer_id WHERE c.cif_number = 'SIM-CIF-03'), 'CREDIT', '9999 **** **** 0003', '0003', 'ACTIVE', SYS_EXTRACT_UTC(SYSTIMESTAMP));
--
-- -- Token lama SIM-CIF-01 dirotasi (revoked + replaced_by), token baru masih aktif.
-- INSERT INTO CB_REFRESH_TOKEN (customer_id, token_hash, device_id, expires_at, revoked_at, created_at)
-- VALUES ((SELECT id FROM CB_CUSTOMER WHERE cif_number = 'SIM-CIF-01'), LOWER(RAWTOHEX(STANDARD_HASH('SIM-TOKEN-01B', 'SHA256'))), 'SIM-DEVICE-01',
--         SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '30' DAY, NULL, SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO CB_REFRESH_TOKEN (customer_id, token_hash, device_id, expires_at, revoked_at, replaced_by, created_at)
-- VALUES ((SELECT id FROM CB_CUSTOMER WHERE cif_number = 'SIM-CIF-01'), LOWER(RAWTOHEX(STANDARD_HASH('SIM-TOKEN-01A', 'SHA256'))), 'SIM-DEVICE-01',
--         SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '29' DAY, SYS_EXTRACT_UTC(SYSTIMESTAMP),
--         (SELECT id FROM CB_REFRESH_TOKEN WHERE token_hash = LOWER(RAWTOHEX(STANDARD_HASH('SIM-TOKEN-01B', 'SHA256')))),
--         SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '1' DAY);
-- INSERT INTO CB_REFRESH_TOKEN (customer_id, token_hash, device_id, expires_at, revoked_at, created_at)
-- VALUES ((SELECT id FROM CB_CUSTOMER WHERE cif_number = 'SIM-CIF-03'), LOWER(RAWTOHEX(STANDARD_HASH('SIM-TOKEN-03', 'SHA256'))), 'SIM-DEVICE-03',
--         SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '30' DAY, NULL, SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO CB_REFRESH_TOKEN (customer_id, token_hash, device_id, expires_at, revoked_at, created_at)
-- VALUES ((SELECT id FROM CB_CUSTOMER WHERE cif_number = 'SIM-CIF-04'), LOWER(RAWTOHEX(STANDARD_HASH('SIM-TOKEN-04', 'SHA256'))), 'SIM-DEVICE-04',
--         SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '30' DAY, SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '2' DAY);
--
-- -- ===== CONTOH TETAP: CS APP =====
-- INSERT INTO STAFF_USER (full_name, email, password_hash, role, created_at, updated_at)
-- VALUES ('Staf Simulasi 1', 'sim-staff-01@example.com', 'HASH-SIMULASI-BUKAN-PASSWORD', 'AGENT', SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO STAFF_USER (full_name, email, password_hash, role, created_at, updated_at)
-- VALUES ('Staf Simulasi 2', 'sim-staff-02@example.com', 'HASH-SIMULASI-BUKAN-PASSWORD', 'AGENT', SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO STAFF_USER (full_name, email, password_hash, role, created_at, updated_at)
-- VALUES ('Staf Simulasi 3', 'sim-staff-03@example.com', 'HASH-SIMULASI-BUKAN-PASSWORD', 'AGENT', SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO STAFF_USER (full_name, email, password_hash, role, created_at, updated_at)
-- VALUES ('Staf Simulasi 4', 'sim-staff-04@example.com', 'HASH-SIMULASI-BUKAN-PASSWORD', 'ADMIN', SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP));
--
-- -- AGENT.user_id = STAFF_USER.id (relasi 1:0..1)
-- INSERT INTO AGENT (user_id, employee_code, availability, status_changed_at, created_at)
-- VALUES ((SELECT id FROM STAFF_USER WHERE email = 'sim-staff-01@example.com'), 'AGT-000001', 'AVAILABLE', SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO AGENT (user_id, employee_code, availability, status_changed_at, created_at)
-- VALUES ((SELECT id FROM STAFF_USER WHERE email = 'sim-staff-02@example.com'), 'AGT-000002', 'AVAILABLE', SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO AGENT (user_id, employee_code, availability, status_changed_at, created_at)
-- VALUES ((SELECT id FROM STAFF_USER WHERE email = 'sim-staff-03@example.com'), 'AGT-000003', 'OFFLINE', SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP));
--
-- INSERT INTO CUSTOMER (cif_number, wondr_user_id, full_name, phone, created_at, updated_at)
-- VALUES ('SIM-CIF-01', 'SIM-USER-01', 'Nadia Putri', '080000000001', SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO CUSTOMER (cif_number, wondr_user_id, full_name, phone, created_at, updated_at)
-- VALUES ('SIM-CIF-02', NULL, 'Andi Pratama', '080000000002', SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO CUSTOMER (cif_number, wondr_user_id, full_name, phone, created_at, updated_at)
-- VALUES ('SIM-CIF-03', 'SIM-USER-03', 'Maya Sari', '080000000003', SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP));
--
-- -- call_uuid maks 26 karakter (VARCHAR2(26) di DDL).
-- -- SIM-CALL-01: nasabah login, masih antre.
-- INSERT INTO CALL_SESSION (call_uuid, caller_type, customer_id, device_id, call_reason, verification_status, status, queued_at)
-- VALUES ('SIM-CALL-01', 'AUTHENTICATED', (SELECT id FROM CUSTOMER WHERE cif_number = 'SIM-CIF-01'), 'SIM-DEVICE-01', 'FRAUD_REPORT', 'LOGGED_IN', 'QUEUED', SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- -- SIM-CALL-02: tamu diverifikasi agent, kartu diblokir, panggilan selesai.
-- INSERT INTO CALL_SESSION (call_uuid, caller_type, customer_id, device_id, guest_name, guest_phone, call_reason, verification_status, verified_by, verified_at,
--                           agent_id, status, queued_at, answered_at, ended_at, duration_sec, ended_by, agent_notes)
-- VALUES ('SIM-CALL-02', 'GUEST', (SELECT id FROM CUSTOMER WHERE cif_number = 'SIM-CIF-02'), 'SIM-DEVICE-02', 'Andi Pratama', '080000000002', 'BLOCK_CARD', 'VERIFIED',
--         (SELECT user_id FROM AGENT WHERE employee_code = 'AGT-000001'), SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '27' MINUTE,
--         (SELECT user_id FROM AGENT WHERE employee_code = 'AGT-000001'), 'ENDED',
--         SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '31' MINUTE, SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '30' MINUTE,
--         SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '25' MINUTE, 300, 'AGENT', 'SIM - Kartu debit hilang, sudah diblokir');
-- -- SIM-CALL-03: tamu belum terverifikasi, masih antre (dipakai skenario A di 06-transaksi.sql).
-- INSERT INTO CALL_SESSION (call_uuid, caller_type, customer_id, device_id, guest_name, call_reason, verification_status, status, queued_at)
-- VALUES ('SIM-CALL-03', 'GUEST', NULL, 'SIM-DEVICE-03', 'Tamu Simulasi', 'GENERAL', 'UNVERIFIED', 'QUEUED', SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '10' SECOND);
--
-- INSERT INTO CALL_EVENT (call_id, event_type, actor_type, actor_id, detail, created_at)
-- VALUES ((SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-01'), 'CREATED', 'CALLER', NULL, NULL, SYS_EXTRACT_UTC(SYSTIMESTAMP));
-- INSERT INTO CALL_EVENT (call_id, event_type, actor_type, actor_id, detail, created_at)
-- VALUES ((SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-02'), 'CREATED', 'CALLER', NULL, NULL, SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '31' MINUTE);
-- INSERT INTO CALL_EVENT (call_id, event_type, actor_type, actor_id, detail, created_at)
-- VALUES ((SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-02'), 'RINGING', 'SYSTEM', NULL, NULL, SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '30' MINUTE - INTERVAL '10' SECOND);
-- INSERT INTO CALL_EVENT (call_id, event_type, actor_type, actor_id, detail, created_at)
-- VALUES ((SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-02'), 'ANSWERED', 'AGENT', (SELECT user_id FROM AGENT WHERE employee_code = 'AGT-000001'), NULL, SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '30' MINUTE);
-- INSERT INTO CALL_EVENT (call_id, event_type, actor_type, actor_id, detail, created_at)
-- VALUES ((SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-02'), 'VERIFIED', 'AGENT', (SELECT user_id FROM AGENT WHERE employee_code = 'AGT-000001'), NULL, SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '27' MINUTE);
-- INSERT INTO CALL_EVENT (call_id, event_type, actor_type, actor_id, detail, created_at)
-- VALUES ((SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-02'), 'CARD_BLOCKED', 'AGENT', (SELECT user_id FROM AGENT WHERE employee_code = 'AGT-000001'), 'last4=0002;reason=LOST;core_ref=SIM-BLOCK-02', SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '26' MINUTE);
-- INSERT INTO CALL_EVENT (call_id, event_type, actor_type, actor_id, detail, created_at)
-- VALUES ((SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-02'), 'ENDED', 'AGENT', (SELECT user_id FROM AGENT WHERE employee_code = 'AGT-000001'), NULL, SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '25' MINUTE);
-- INSERT INTO CALL_EVENT (call_id, event_type, actor_type, actor_id, detail, created_at)
-- VALUES ((SELECT id FROM CALL_SESSION WHERE call_uuid = 'SIM-CALL-03'), 'CREATED', 'CALLER', NULL, NULL, SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '10' SECOND);
-- -- ===== DATA SIMULASI TAMBAHAN =====
-- -- Semua nasabah Core Banking baru punya rekening,
-- -- agar SIM-CIF-04 tetap menjadi contoh tunggal tanpa rekening.
-- INSERT INTO CB_CUSTOMER (
--     cif_number, wondr_user_id, full_name, phone, birth_date, mother_maiden_name,
--     password_hash, is_active, created_at
-- )
-- SELECT 'SIM-CIF-B' || LPAD(n, 4, '0'), 'SIM-USER-B' || LPAD(n, 4, '0'),
--        'Nasabah Simulasi ' || n, '08990000' || LPAD(n, 4, '0'),
--        DATE '1975-01-01' + MOD(n * 137, 10958), 'Ibu Simulasi ' || n,
--        'HASH-SIMULASI-BUKAN-PASSWORD', 1, TIMESTAMP '2025-10-01 00:00:00'
-- FROM (SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 546);
--
-- INSERT INTO CB_ACCOUNT (customer_id, account_number, account_type, status, created_at)
-- SELECT id, TO_CHAR(TRUNC(DBMS_RANDOM.VALUE(1000000000, 10000000000))), 'SAVINGS', 'ACTIVE',
--        TIMESTAMP '2025-10-02 00:00:00'
-- FROM CB_CUSTOMER WHERE cif_number LIKE 'SIM-CIF-B%'
-- UNION ALL
-- SELECT id, TO_CHAR(TRUNC(DBMS_RANDOM.VALUE(1000000000, 10000000000))), 'SAVINGS', 'ACTIVE',
--        TIMESTAMP '2025-11-01 00:00:00'
-- FROM CB_CUSTOMER WHERE cif_number BETWEEN 'SIM-CIF-B0001' AND 'SIM-CIF-B0101';
--
-- INSERT INTO CB_CARD (
--     account_id, card_type, masked_number, last4, status,
--     blocked_at, blocked_reason, block_ref, blocked_channel, created_at
-- )
-- SELECT id, CASE WHEN MOD(n, 5) = 0 THEN 'CREDIT' ELSE 'DEBIT' END,
--        '9998 **** **** ' || LPAD(n, 4, '0'), LPAD(n, 4, '0'),
--        CASE WHEN MOD(n, 10) = 0 THEN 'BLOCKED' ELSE 'ACTIVE' END,
--        CASE WHEN MOD(n, 10) = 0 THEN TIMESTAMP '2026-02-01 00:00:00' END,
--        CASE WHEN MOD(n, 10) = 0 THEN 'LOST' END,
--        CASE WHEN MOD(n, 10) = 0 THEN 'SIM-BLOCK-B' || LPAD(n, 4, '0') END,
--        CASE WHEN MOD(n, 10) = 0 THEN 'APP' END,
--        TIMESTAMP '2025-10-03 00:00:00'
-- FROM CB_ACCOUNT a
-- JOIN (SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 497) s
--   ON a.customer_id = (SELECT c.id FROM CB_CUSTOMER c WHERE c.cif_number = 'SIM-CIF-B' || LPAD(s.n, 4, '0'))
--   AND a.created_at = TIMESTAMP '2025-10-02 00:00:00';
--
-- INSERT INTO CB_REFRESH_TOKEN (customer_id, token_hash, device_id, expires_at, revoked_at, created_at)
-- SELECT c.id, LOWER(RAWTOHEX(STANDARD_HASH('SIM-TOKEN-B' || n, 'SHA256'))),
--        'SIM-TOKEN-DEVICE-' || n,
--        SYS_EXTRACT_UTC(SYSTIMESTAMP) + NUMTODSINTERVAL(
--            CASE WHEN MOD(n, 5) = 0 THEN -1 ELSE 30 END, 'DAY'),
--        CASE WHEN MOD(n, 5) = 1 THEN SYS_EXTRACT_UTC(SYSTIMESTAMP) END,
--        SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '2' DAY
-- FROM (SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 596) s
-- JOIN CB_CUSTOMER c ON c.cif_number = 'SIM-CIF-B' || LPAD(MOD(n - 1, 450) + 1, 4, '0');
--
-- -- 497 nasabah tambahan di CS juga tercatat di Core Banking.
-- INSERT INTO CUSTOMER (cif_number, wondr_user_id, full_name, phone, created_at, updated_at)
-- SELECT cif_number, wondr_user_id, full_name, phone, created_at, created_at
-- FROM CB_CUSTOMER WHERE cif_number BETWEEN 'SIM-CIF-B0001' AND 'SIM-CIF-B0497';
--
-- INSERT INTO STAFF_USER (full_name, email, password_hash, role, created_at, updated_at)
-- SELECT 'Staf Simulasi ' || n, 'sim-staff-b' || LPAD(n, 2, '0') || '@example.com',
--        'HASH-SIMULASI-BUKAN-PASSWORD', CASE WHEN n = 18 THEN 'ADMIN' ELSE 'AGENT' END,
--        TIMESTAMP '2025-10-01 00:00:00', SYS_EXTRACT_UTC(SYSTIMESTAMP)
-- FROM (SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 18);
--
-- INSERT INTO AGENT (user_id, employee_code, availability, status_changed_at, created_at)
-- SELECT u.id, 'AGT-' || LPAD(n + 3, 6, '0'),
--        CASE WHEN n <= 5 THEN 'BUSY' WHEN n = 6 THEN 'AWAY'
--             WHEN n = 7 THEN 'OFFLINE' ELSE 'AVAILABLE' END,
--        SYS_EXTRACT_UTC(SYSTIMESTAMP), u.created_at
-- FROM (SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 17) s
-- JOIN STAFF_USER u ON u.email = 'sim-staff-b' || LPAD(n, 2, '0') || '@example.com';
--
-- -- 4.997 sesi tambahan: 3.999 login dan 998 tamu.
-- INSERT INTO CALL_SESSION (
--     call_uuid, caller_type, customer_id, device_id, guest_name, call_reason,
--     verification_status, agent_id, status, queued_at, answered_at, ended_at,
--     duration_sec, ended_by
-- )
-- WITH simulasi AS (
--     SELECT LEVEL AS nomor,
--            CASE WHEN MOD(LEVEL, 5) = 0 AND LEVEL <= 4990 THEN 1 ELSE 0 END AS tamu,
--            CASE WHEN LEVEL > 4977 THEN SYS_EXTRACT_UTC(SYSTIMESTAMP)
--                     - NUMTODSINTERVAL(4998 - LEVEL, 'MINUTE')
--                 ELSE TIMESTAMP '2026-01-01 00:00:00'
--                     + NUMTODSINTERVAL(LEVEL * 26, 'MINUTE') END AS waktu_antre,
--            CASE WHEN LEVEL > 4992 THEN 'ONGOING'
--                 WHEN LEVEL > 4977 THEN 'QUEUED'
--                 WHEN MOD(LEVEL, 10) = 0 THEN 'CANCELLED'
--                 WHEN MOD(LEVEL, 10) = 1 THEN 'MISSED'
--                 ELSE 'ENDED' END AS status
--     FROM dual
--     CONNECT BY LEVEL <= 4997
-- )
-- SELECT 'SIM-BULK-' || LPAD(s.nomor, 4, '0'),
--        CASE WHEN s.tamu = 1 THEN 'GUEST' ELSE 'AUTHENTICATED' END,
--        c.id,
--        'SIM-DEVICE-BULK-' || LPAD(s.nomor, 4, '0'),
--        CASE WHEN s.tamu = 1 THEN 'Tamu Simulasi ' || s.nomor END,
--        CASE MOD(s.nomor, 4)
--            WHEN 0 THEN 'GENERAL'
--            WHEN 1 THEN 'LOGIN_ISSUE'
--            WHEN 2 THEN 'BLOCK_CARD'
--            ELSE 'FRAUD_REPORT'
--        END,
--        CASE WHEN s.tamu = 1 THEN 'UNVERIFIED' ELSE 'LOGGED_IN' END,
--        CASE WHEN s.status IN ('ENDED', 'ONGOING') THEN a.user_id END,
--        s.status,
--        s.waktu_antre,
--        CASE WHEN s.status IN ('ENDED', 'ONGOING') THEN s.waktu_antre + INTERVAL '30' SECOND END,
--        CASE WHEN s.status = 'ENDED' THEN s.waktu_antre + INTERVAL '330' SECOND
--             WHEN s.status IN ('CANCELLED', 'MISSED') THEN s.waktu_antre + INTERVAL '1' MINUTE END,
--        CASE WHEN s.status = 'ENDED' THEN 300 END,
--        CASE s.status
--            WHEN 'CANCELLED' THEN 'CALLER'
--            WHEN 'MISSED' THEN 'SYSTEM'
--            WHEN 'ENDED' THEN 'AGENT'
--        END
-- FROM simulasi s
-- LEFT JOIN CUSTOMER c ON s.tamu = 0 AND c.cif_number = 'SIM-CIF-B' || LPAD(
--     CASE WHEN MOD(s.nomor, 100) = 99 THEN 451 + MOD(TRUNC(s.nomor / 100), 20)
--          ELSE 1 + MOD(s.nomor + TRUNC(s.nomor / 450), 450) END, 4, '0')
-- JOIN AGENT a ON a.employee_code = 'AGT-' || LPAD(
--     CASE WHEN s.status = 'ONGOING' THEN s.nomor - 4989
--          ELSE 1 + MOD(s.nomor + TRUNC(s.nomor / 20), 20) END, 6, '0');
--
-- INSERT INTO CALL_EVENT (call_id, event_type, actor_type, actor_id, created_at)
-- SELECT id, 'CREATED', 'CALLER', NULL, queued_at
-- FROM CALL_SESSION WHERE call_uuid LIKE 'SIM-BULK-%'
-- UNION ALL
-- SELECT id, 'ANSWERED', 'AGENT', agent_id, answered_at
-- FROM CALL_SESSION WHERE call_uuid LIKE 'SIM-BULK-%' AND status IN ('ENDED', 'ONGOING')
-- UNION ALL
-- SELECT id, status, ended_by, agent_id, ended_at
-- FROM CALL_SESSION
-- WHERE call_uuid LIKE 'SIM-BULK-%' AND status IN ('ENDED', 'CANCELLED', 'MISSED');
--
-- COMMIT;
