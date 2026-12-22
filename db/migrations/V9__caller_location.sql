-- V9 Lokasi penelepon (dibagikan sebelum atau selama panggilan)
-- Isi: kolom lokasi pada CALL_SESSION (hanya posisi terakhir, UTC), constraint ck_call_session_location,
-- indeks ix_call_location_shared untuk pembersihan, dan perluasan ck_call_event_event_type dengan LOCATION_SHARED.
-- Tidak menghapus atau mengubah data. Aman dijalankan ulang karena kolom, constraint, dan indeks dicek dulu
-- di kamus data.

-- 1. Kolom lokasi, constraint, dan indeks pada CALL_SESSION
DECLARE
  v_count NUMBER;
  PROCEDURE add_column(p_column VARCHAR2, p_type VARCHAR2) IS
    v_found NUMBER;
  BEGIN
    SELECT COUNT(*) INTO v_found FROM user_tab_columns
     WHERE table_name = 'CALL_SESSION' AND column_name = UPPER(p_column);
    IF v_found = 0 THEN
      EXECUTE IMMEDIATE 'ALTER TABLE call_session ADD (' || p_column || ' ' || p_type || ')';
    END IF;
  END;
BEGIN
  add_column('location_latitude', 'NUMBER(8,6)');
  add_column('location_longitude', 'NUMBER(9,6)');
  add_column('location_accuracy', 'NUMBER(8,1)');
  add_column('location_captured_at', 'TIMESTAMP');
  add_column('location_shared_at', 'TIMESTAMP');

  -- Semua kosong, atau posisi lengkap (accuracy boleh kosong).
  SELECT COUNT(*) INTO v_count FROM user_constraints
   WHERE constraint_name = 'CK_CALL_SESSION_LOCATION';
  IF v_count = 0 THEN
    EXECUTE IMMEDIATE 'ALTER TABLE call_session ADD CONSTRAINT ck_call_session_location CHECK ('
                   || '(location_latitude IS NULL AND location_longitude IS NULL AND location_accuracy IS NULL '
                   || 'AND location_captured_at IS NULL AND location_shared_at IS NULL) OR '
                   || '(location_latitude IS NOT NULL AND location_longitude IS NOT NULL '
                   || 'AND location_captured_at IS NOT NULL AND location_shared_at IS NOT NULL '
                   || 'AND location_latitude BETWEEN -90 AND 90 AND location_longitude BETWEEN -180 AND 180 '
                   || 'AND (location_accuracy IS NULL OR location_accuracy >= 0)))';
  END IF;

  -- Oracle tidak mengindeks NULL: indeks ini hanya berisi panggilan yang masih menyimpan lokasi.
  SELECT COUNT(*) INTO v_count FROM user_indexes
   WHERE index_name = 'IX_CALL_LOCATION_SHARED';
  IF v_count = 0 THEN
    EXECUTE IMMEDIATE 'CREATE INDEX ix_call_location_shared ON call_session (location_shared_at)';
  END IF;
END;
/

-- 2. Perluas ck_call_event_event_type dengan LOCATION_SHARED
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
  widen('call_event', 'ck_call_event_event_type', 'LOCATION_SHARED',
        'event_type IN (''CREATED'', ''RINGING'', ''REJECTED'', ''RING_TIMEOUT'', ''ANSWERED'', ''RECONNECTED'', '
        || '''ENDED'', ''CANCELLED'', ''MISSED'', ''FAILED'', '
        || '''VERIFIED'', ''VERIFICATION_FAILED'', ''CARD_BLOCKED'', ''FRAUD_REPORTED'', '
        || '''MEDIA_CONNECTED'', ''MEDIA_DISCONNECTED'', ''MEDIA_RECONNECTED'', '
        || '''SIGNALING_DISCONNECTED'', ''SIGNALING_RECONNECTED'', '
        || '''RECORDING_CONSENT_GIVEN'', ''RECORDING_CONSENT_DECLINED'', '
        || '''RECORDING_STARTED'', ''RECORDING_STOPPED'', ''TICKET_CREATED'', '
        || '''HOLD_STARTED'', ''HOLD_ENDED'', ''LOCATION_SHARED'')');
END;
/
