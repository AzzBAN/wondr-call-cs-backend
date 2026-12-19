-- V8 Tahan panggilan (Hold call + hold music di sisi klien)
-- Isi: kolom CALL_SESSION.held_at (UTC, hanya terisi saat ONGOING), constraint ck_call_session_held,
-- dan perluasan ck_call_event_event_type dengan HOLD_STARTED serta HOLD_ENDED.
-- Tidak menghapus atau mengubah data. Aman dijalankan ulang karena kolom dan constraint dicek dulu di kamus data.

-- 1. Kolom held_at dan constraint pada CALL_SESSION
DECLARE
  v_count NUMBER;
BEGIN
  SELECT COUNT(*) INTO v_count FROM user_tab_columns
   WHERE table_name = 'CALL_SESSION' AND column_name = 'HELD_AT';
  IF v_count = 0 THEN
    EXECUTE IMMEDIATE 'ALTER TABLE call_session ADD (held_at TIMESTAMP)';
  END IF;

  SELECT COUNT(*) INTO v_count FROM user_constraints
   WHERE constraint_name = 'CK_CALL_SESSION_HELD';
  IF v_count = 0 THEN
    EXECUTE IMMEDIATE 'ALTER TABLE call_session ADD CONSTRAINT ck_call_session_held '
                   || 'CHECK (held_at IS NULL OR status = ''ONGOING'')';
  END IF;
END;
/

-- 2. Perluas ck_call_event_event_type dengan HOLD_STARTED dan HOLD_ENDED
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
  widen('call_event', 'ck_call_event_event_type', 'HOLD_STARTED',
        'event_type IN (''CREATED'', ''RINGING'', ''REJECTED'', ''RING_TIMEOUT'', ''ANSWERED'', ''RECONNECTED'', '
        || '''ENDED'', ''CANCELLED'', ''MISSED'', ''FAILED'', '
        || '''VERIFIED'', ''VERIFICATION_FAILED'', ''CARD_BLOCKED'', ''FRAUD_REPORTED'', '
        || '''MEDIA_CONNECTED'', ''MEDIA_DISCONNECTED'', ''MEDIA_RECONNECTED'', '
        || '''SIGNALING_DISCONNECTED'', ''SIGNALING_RECONNECTED'', '
        || '''RECORDING_CONSENT_GIVEN'', ''RECORDING_CONSENT_DECLINED'', '
        || '''RECORDING_STARTED'', ''RECORDING_STOPPED'', ''TICKET_CREATED'', '
        || '''HOLD_STARTED'', ''HOLD_ENDED'')');
END;
/
