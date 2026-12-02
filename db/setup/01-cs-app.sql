-- Setup schema CS_APP (In-App Call Customer Service) di FREEPDB1
-- Jalankan sebagai SYSDBA di dalam container:
--   docker cp setup/01-cs-app.sql oracle-alp:/tmp/01-cs-app.sql
--   docker exec -it oracle-alp sqlplus / as sysdba "@/tmp/01-cs-app.sql"
-- Aman dijalankan ulang: tablespace dan user hanya dibuat kalau belum ada,
-- password di-reset ke nilai yang diketik.
SET VERIFY OFF FEEDBACK OFF
WHENEVER SQLERROR EXIT FAILURE
-- Berhenti kalau dijalankan dari SQL Developer / VS Code, bukan SYSDBA di terminal
BEGIN
  IF SYS_CONTEXT('USERENV', 'SESSION_USER') <> 'SYS' THEN
    RAISE_APPLICATION_ERROR(-20001, 'Script admin: jalankan lewat terminal dengan docker exec ... as sysdba, bukan dari SQL Developer.');
  END IF;
END;
/
ALTER SESSION SET CONTAINER = FREEPDB1;
SET SERVEROUTPUT ON

ACCEPT cs_pwd CHAR PROMPT 'Password baru untuk CS_APP: ' HIDE

-- Pastikan tablespace USERS ada (image -lite kadang tidak menyediakannya)
DECLARE
  v_dir   VARCHAR2(400);
  v_count NUMBER;
BEGIN
  SELECT COUNT(*) INTO v_count FROM dba_tablespaces WHERE tablespace_name = 'USERS';
  IF v_count = 0 THEN
    SELECT REGEXP_SUBSTR(file_name, '^.*/') INTO v_dir
      FROM dba_data_files WHERE tablespace_name = 'SYSTEM' FETCH FIRST 1 ROW ONLY;
    EXECUTE IMMEDIATE 'CREATE TABLESPACE users DATAFILE ''' || v_dir || 'users01.dbf'''
                   || ' SIZE 100M AUTOEXTEND ON NEXT 50M MAXSIZE 2G';
    DBMS_OUTPUT.PUT_LINE('Tablespace USERS dibuat.');
  ELSE
    DBMS_OUTPUT.PUT_LINE('Tablespace USERS sudah ada.');
  END IF;
END;
/

-- Schema CS_APP = pemilik semua tabel In-App Call CS (STAFF_USER, AGENT, CUSTOMER, CALL_SESSION, ...)
CREATE USER IF NOT EXISTS cs_app IDENTIFIED BY "&cs_pwd"
  DEFAULT TABLESPACE users QUOTA UNLIMITED ON users;
ALTER USER cs_app IDENTIFIED BY "&cs_pwd";
GRANT DB_DEVELOPER_ROLE TO cs_app;

SET FEEDBACK ON
COLUMN username FORMAT A12
COLUMN default_tablespace FORMAT A20
COLUMN account_status FORMAT A16
SELECT username, default_tablespace, account_status FROM dba_users WHERE username = 'CS_APP';
PROMPT Setup CS_APP selesai. Login di SQL Developer / VS Code: user CS_APP, service FREEPDB1, port 1521.
EXIT
