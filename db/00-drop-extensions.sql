-- 00 Hapus semua tabel tambahan dari db/migrations/ (V2 dst.) sebelum database dibangun ulang
-- Dipanggil di baris pertama 00-run-all.sql. Tanpa ini DROP TABLE di 01-ddl.sql gagal dengan ORA-02449,
-- karena tabel tambahan punya foreign key ke CALL_SESSION, AGENT, CUSTOMER, STAFF_USER, CB_ACCOUNT.
-- Urutan: child dulu. Kolom, constraint, dan index tambahan pada tabel dasar ikut hilang saat tabelnya di-drop.
-- Riwayat migrasi ikut dihapus; sesudah 00-run-all.sql jalankan `bun run db:migrate` (V1 akan di-baseline lagi).
-- Aman dijalankan di database kosong.

DROP TABLE IF EXISTS CB_TRANSACTION PURGE;

DROP TABLE IF EXISTS TICKET_EVENT PURGE;

DROP TABLE IF EXISTS TICKET PURGE;

DROP TABLE IF EXISTS STAFF_REFRESH_TOKEN PURGE;

DROP TABLE IF EXISTS RECORDING_ACCESS PURGE;

DROP TABLE IF EXISTS CALL_RECORDING PURGE;

DROP TABLE IF EXISTS RECORDING_CONSENT PURGE;

DROP TABLE IF EXISTS CONSENT_TEXT PURGE;

DROP TABLE IF EXISTS CALL_QUALITY PURGE;

DROP TABLE IF EXISTS CALL_FEEDBACK PURGE;

DROP TABLE IF EXISTS AGENT_STATUS_LOG PURGE;

DROP SEQUENCE IF EXISTS SEQ_AGENT_EMPLOYEE_CODE;

DROP TABLE IF EXISTS SCHEMA_MIGRATION_LOCK PURGE;

DROP TABLE IF EXISTS SCHEMA_MIGRATION PURGE;
