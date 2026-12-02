-- 07 Index untuk query utama + bukti plan (Lab sesi 23)
-- Index composite: kolom filter "=" dulu, kolom rentang (waktu) sesudahnya.

-- DROP INDEX IF EXISTS <awalan>_idx_<nama>;

-- Sebelum index
-- EXPLAIN PLAN SET STATEMENT_ID = '<AWALAN>_SEBELUM' FOR SELECT * FROM <awalan>_query_utama;
-- SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY(NULL, '<AWALAN>_SEBELUM', 'BASIC +COST +ROWS'));

-- CREATE INDEX <awalan>_idx_<nama> ON <awalan>_<tabel_transaksi> (<kolom_filter>, <kolom_waktu>);

-- Sesudah index
-- EXPLAIN PLAN SET STATEMENT_ID = '<AWALAN>_SESUDAH' FOR SELECT * FROM <awalan>_query_utama;
-- SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY(NULL, '<AWALAN>_SESUDAH', 'BASIC +COST +ROWS'));

-- DELETE FROM plan_table WHERE statement_id IN ('<AWALAN>_SEBELUM', '<AWALAN>_SESUDAH');
-- COMMIT;

-- Implementasi proyek Wondr (mengikuti 01-ddl.sql).
-- Bandingkan execution plan CS_QUERY_UTAMA sebelum dan sesudah index (customer_id "=", lalu queued_at rentang).
DROP INDEX IF EXISTS cs_idx_call_customer_queued;
DELETE FROM plan_table WHERE statement_id IN ('CS_SEBELUM', 'CS_SESUDAH');

-- Sebelum index
EXPLAIN PLAN SET STATEMENT_ID = 'CS_SEBELUM' FOR SELECT * FROM CS_QUERY_UTAMA;
SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY(NULL, 'CS_SEBELUM', 'BASIC +COST +ROWS +PREDICATE'));

CREATE INDEX cs_idx_call_customer_queued ON CALL_SESSION (customer_id, queued_at);

-- Sesudah index
EXPLAIN PLAN SET STATEMENT_ID = 'CS_SESUDAH' FOR SELECT * FROM CS_QUERY_UTAMA;
SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY(NULL, 'CS_SESUDAH', 'BASIC +COST +ROWS +PREDICATE'));

DELETE FROM plan_table WHERE statement_id IN ('CS_SEBELUM', 'CS_SESUDAH');
COMMIT;
