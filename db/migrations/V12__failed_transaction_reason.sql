-- V12 Alasan panggilan FAILED_TRANSACTION ("Gagal Transaksi")
-- Isi: perluasan ck_call_session_call_reason pada CALL_SESSION.
-- Tidak menghapus atau mengubah data. Aman dijalankan ulang karena constraint dicek dulu di kamus data.

DECLARE
  PROCEDURE widen(p_table VARCHAR2, p_name VARCHAR2, p_marker VARCHAR2, p_check VARCHAR2) IS
    v_count NUMBER;
  BEGIN
    SELECT COUNT(*) INTO v_count FROM user_constraints
     WHERE constraint_name = UPPER(p_name) AND search_condition_vc LIKE '%' || p_marker || '%';
    IF v_count = 0 THEN
      BEGIN
        EXECUTE IMMEDIATE 'ALTER TABLE ' || p_table || ' DROP CONSTRAINT ' || p_name;
      EXCEPTION
        WHEN OTHERS THEN
          IF SQLCODE <> -2443 THEN RAISE; END IF;
      END;
      EXECUTE IMMEDIATE 'ALTER TABLE ' || p_table || ' ADD CONSTRAINT ' || p_name || ' CHECK (' || p_check || ')';
    END IF;
  END;
BEGIN
  widen('call_session', 'ck_call_session_call_reason', 'FAILED_TRANSACTION',
        'call_reason IN (''GENERAL'', ''LOGIN_ISSUE'', ''BLOCK_CARD'', ''FRAUD_REPORT'', ''FAILED_TRANSACTION'')');
END;
/
