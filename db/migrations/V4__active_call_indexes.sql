-- V4 Satu panggilan aktif per nasabah / agent / device, plus index untuk antrean dan hitungan event
-- Aturan ini ada di db/docs/db-spec.md §11 (ux_call_active_*) dan PRD §9.3, tetapi tidak ada di 01-ddl.sql.
-- Unique index berbasis fungsi: baris dihitung hanya selagi statusnya aktif, NULL tidak masuk index.
-- Aman diulang: CREATE INDEX IF NOT EXISTS; langkah 1 tidak melakukan apa-apa bila tidak ada duplikat.

-- 1. Sebelum unique index dibuat, tutup panggilan aktif yang usang (duplikat). Yang tertua per nasabah/device/agent
--    ditutup, yang terbaru dipertahankan: QUEUED/RINGING -> MISSED, ONGOING -> FAILED (ended_by SYSTEM)
--    beserta satu CALL_EVENT. Seed 02-seed.sql tidak melanggar aturan ini; ini hanya jaring pengaman untuk database
--    yang sudah dipakai aplikasi. Tidak ada data yang dihapus.
DECLARE
  v_status VARCHAR2(20);
  v_ended  TIMESTAMP;
BEGIN
  FOR r IN (
    SELECT o.id, o.status, o.queued_at, o.answered_at
      FROM call_session o
     WHERE (o.status IN ('QUEUED', 'RINGING', 'ONGOING') AND o.customer_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM call_session n
                         WHERE n.customer_id = o.customer_id AND n.id > o.id
                           AND n.status IN ('QUEUED', 'RINGING', 'ONGOING')))
        OR (o.status IN ('QUEUED', 'RINGING', 'ONGOING')
            AND EXISTS (SELECT 1 FROM call_session n
                         WHERE n.device_id = o.device_id AND n.id > o.id
                           AND n.status IN ('QUEUED', 'RINGING', 'ONGOING')))
        OR (o.status IN ('RINGING', 'ONGOING') AND o.agent_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM call_session n
                         WHERE n.agent_id = o.agent_id AND n.id > o.id
                           AND n.status IN ('RINGING', 'ONGOING')))
  ) LOOP
    v_status := CASE r.status WHEN 'ONGOING' THEN 'FAILED' ELSE 'MISSED' END;
    v_ended  := GREATEST(SYS_EXTRACT_UTC(SYSTIMESTAMP), r.queued_at, NVL(r.answered_at, r.queued_at));
    UPDATE call_session
       SET status = v_status, ended_at = v_ended, ended_by = 'SYSTEM'
     WHERE id = r.id;
    INSERT INTO call_event (call_id, event_type, actor_type, actor_id, detail, created_at)
    VALUES (r.id, v_status, 'SYSTEM', NULL, 'Ditutup migrasi V4: panggilan aktif ganda', v_ended);
  END LOOP;
  COMMIT;
END;
/

-- 2. Maksimal satu panggilan aktif
CREATE UNIQUE INDEX IF NOT EXISTS ux_call_active_customer ON CALL_SESSION (
    CASE WHEN status IN ('QUEUED', 'RINGING', 'ONGOING') THEN customer_id END
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_call_active_agent ON CALL_SESSION (
    CASE WHEN status IN ('RINGING', 'ONGOING') THEN agent_id END
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_call_active_device ON CALL_SESSION (
    CASE WHEN status IN ('QUEUED', 'RINGING', 'ONGOING') THEN device_id END
);

-- 3. Dispatch, dashboard (antrean per status) dan hitungan verifikasi gagal per panggilan
CREATE INDEX IF NOT EXISTS ix_call_status ON CALL_SESSION (status, queued_at);
CREATE INDEX IF NOT EXISTS ix_call_event_call ON CALL_EVENT (call_id, event_type);
