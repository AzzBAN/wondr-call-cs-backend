-- 08 Transaksi contoh Core Banking (CB_TRANSACTION) untuk pengecekan transaksi tamu.
-- Jalankan sesudah 02-seed.sql dan migrasi V11: `bun run db:run db/08-transactions.sql` (db:reset menjalankannya sendiri).
-- Waktu transaksi relatif terhadap sekarang (UTC). Aman dijalankan ulang: semua isi CB_TRANSACTION dihapus lalu dibuat
-- lagi, jadi jalankan lagi sebelum demo supaya tanggalnya baru.
-- SIM-CIF-01: 5 transaksi. SIM-CIF-02: hanya 1 transaksi lama (120 hari), untuk demo "tidak ada transaksi terbaru".
-- SIM-CIF-03: alur demo normal. SIM-CIF-B%: 3 transaksi per rekening.

DELETE FROM CB_TRANSACTION;

INSERT INTO CB_TRANSACTION (account_id, occurred_at, amount, direction, transaction_type, counterparty)
SELECT a.id, SYS_EXTRACT_UTC(SYSTIMESTAMP) - NUMTODSINTERVAL(t.hours_ago, 'HOUR'), t.amount, t.direction, t.transaction_type, t.counterparty
FROM (
    SELECT 'SIM-CIF-01' AS cif_number, 30 AS hours_ago, 150000 AS amount, 'DEBIT' AS direction, 'QRIS' AS transaction_type, 'Warung Bu Tini' AS counterparty FROM dual
    UNION ALL
    SELECT 'SIM-CIF-01', 96, 1250000, 'DEBIT', 'TRANSFER', 'Dewi Lestari' FROM dual
    UNION ALL
    SELECT 'SIM-CIF-01', 200, 500000, 'DEBIT', 'CASH_WITHDRAWAL', NULL FROM dual
    UNION ALL
    SELECT 'SIM-CIF-01', 340, 387500, 'DEBIT', 'BILL_PAYMENT', 'PLN Pascabayar' FROM dual
    UNION ALL
    SELECT 'SIM-CIF-01', 600, 7200000, 'CREDIT', 'SALARY', 'PT Cahaya Nusantara' FROM dual
    UNION ALL
    SELECT 'SIM-CIF-02', 2880, 275000, 'DEBIT', 'CARD_PAYMENT', 'Toko Buku Pelita' FROM dual
    UNION ALL
    SELECT 'SIM-CIF-03', 3, 3000000, 'DEBIT', 'TRANSFER', 'Budi Santoso' FROM dual
    UNION ALL
    SELECT 'SIM-CIF-03', 48, 500000, 'DEBIT', 'TRANSFER', 'Rina Sari' FROM dual
    UNION ALL
    SELECT 'SIM-CIF-03', 72, 42000, 'DEBIT', 'QRIS', 'Kopi Senja' FROM dual
    UNION ALL
    SELECT 'SIM-CIF-03', 240, 8500000, 'CREDIT', 'SALARY', 'PT Maju Bersama' FROM dual
) t
JOIN CB_CUSTOMER c ON c.cif_number = t.cif_number
JOIN CB_ACCOUNT a ON a.customer_id = c.id;

INSERT INTO CB_TRANSACTION (account_id, occurred_at, amount, direction, transaction_type, counterparty)
SELECT a.id, SYS_EXTRACT_UTC(SYSTIMESTAMP) - NUMTODSINTERVAL(t.hours_ago + MOD(a.id, 24), 'HOUR'),
       t.amount + MOD(a.id, 50) * 1000, t.direction, t.transaction_type, t.counterparty
FROM CB_ACCOUNT a
JOIN CB_CUSTOMER c ON c.id = a.customer_id
CROSS JOIN (
    SELECT 30 AS hours_ago, 25000 AS amount, 'DEBIT' AS direction, 'QRIS' AS transaction_type, 'Kedai Simulasi' AS counterparty FROM dual
    UNION ALL
    SELECT 150, 300000, 'DEBIT', 'TRANSFER', 'Penerima Simulasi' FROM dual
    UNION ALL
    SELECT 480, 5000000, 'CREDIT', 'SALARY', 'PT Simulasi' FROM dual
) t
WHERE c.cif_number LIKE 'SIM-CIF-B%';

COMMIT;
