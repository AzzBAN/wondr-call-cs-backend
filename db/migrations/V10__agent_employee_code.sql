-- V10 Kode pegawai agent dibuat otomatis oleh database
-- Isi: AGENT.user_id bukan lagi IDENTITY (nilainya selalu STAFF_USER.id, jadi tidak boleh punya nomor urut sendiri),
-- sequence seq_agent_employee_code, AGENT.employee_code berisi 'AGT-000001', 'AGT-000002', ... lewat DEFAULT,
-- dan constraint uq_agent_employee_code (db/docs/db-spec.md §11: nomor pegawai unik).
-- Kode lama yang diketik manual diganti dengan kode baru, urut user_id. CB_CARD.blocked_by_ref tidak diubah:
-- kolom itu mencatat kode yang berlaku saat kartu diblokir.
-- Nomor bisa melompat (transaksi yang di-rollback tetap memakai nomor), tetapi tidak pernah dipakai dua kali.
-- Aman dijalankan ulang: setiap langkah dicek dulu di kamus data.

DECLARE
  v_count NUMBER;
BEGIN
  -- 1. user_id: hapus IDENTITY. INSERT tanpa user_id sekarang ditolak (ORA-01400), bukan diberi nomor yang salah.
  SELECT COUNT(*) INTO v_count FROM user_tab_identity_cols
   WHERE table_name = 'AGENT' AND column_name = 'USER_ID';
  IF v_count > 0 THEN
    EXECUTE IMMEDIATE 'ALTER TABLE agent MODIFY user_id DROP IDENTITY';
  END IF;

  -- 2. Nomor urut. NOCACHE: agent jarang dibuat, dan cache membuat nomor melompat setiap kali database restart.
  SELECT COUNT(*) INTO v_count FROM user_sequences WHERE sequence_name = 'SEQ_AGENT_EMPLOYEE_CODE';
  IF v_count = 0 THEN
    EXECUTE IMMEDIATE 'CREATE SEQUENCE seq_agent_employee_code START WITH 1 INCREMENT BY 1 NOCACHE';
  END IF;

  -- 3. Ganti semua kode lama, lalu kunci dengan UNIQUE. Constraint ini penanda bahwa langkah 3 sudah selesai.
  SELECT COUNT(*) INTO v_count FROM user_constraints WHERE constraint_name = 'UQ_AGENT_EMPLOYEE_CODE';
  IF v_count = 0 THEN
    FOR r IN (SELECT user_id FROM agent ORDER BY user_id) LOOP
      EXECUTE IMMEDIATE 'UPDATE agent SET employee_code = ''AGT-'' || LPAD(seq_agent_employee_code.NEXTVAL, 6, ''0'') WHERE user_id = :id'
        USING r.user_id;
    END LOOP;
    COMMIT;
    EXECUTE IMMEDIATE 'ALTER TABLE agent ADD CONSTRAINT uq_agent_employee_code UNIQUE (employee_code)';
  END IF;

  -- 4. Agent baru mendapat kode dari database. ON NULL: NULL eksplisit juga diganti.
  --    CAST wajib: tanpa itu Oracle menganggap hasil LPAD bisa lebih panjang dari kolom (ORA-01401).
  EXECUTE IMMEDIATE 'ALTER TABLE agent MODIFY employee_code DEFAULT ON NULL ('
                 || 'CAST(''AGT-'' || LPAD(seq_agent_employee_code.NEXTVAL, 6, ''0'') AS VARCHAR2(20)))';
END;
/
