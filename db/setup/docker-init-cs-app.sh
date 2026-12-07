#!/bin/bash
# Non-interactive Oracle Free 23ai/26ai startup hook for Docker Compose.
# Mounted at /opt/oracle/scripts/startup/01-init-cs-app.sh and SOURCED by runUserScripts.sh
# (do NOT use `exit` or `set -e` at top level, as this file is sourced into runOracle_lite.sh).

_init_cs_app() {
  rm -f /tmp/.cs_app_ready

  local app_user="${APP_DB_USER:-CS_APP}"
  local app_pwd="${APP_DB_PASSWORD:-}"

  if [[ -z "$app_pwd" ]]; then
    echo "01-init-cs-app: ERROR: APP_DB_PASSWORD (DB_PASSWORD in .env) is empty." >&2
    return 1
  fi

  if [[ ! "$app_user" =~ ^[A-Za-z][A-Za-z0-9_\$#]*$ ]]; then
    echo "01-init-cs-app: ERROR: Invalid APP_DB_USER '$app_user'." >&2
    return 1
  fi

  if [[ "$app_pwd" == *'"'* ]]; then
    echo "01-init-cs-app: ERROR: APP_DB_PASSWORD must not contain double quotes." >&2
    return 1
  fi

  echo "01-init-cs-app: Ensuring USERS tablespace and schema ${app_user} in FREEPDB1..."

  "$ORACLE_HOME"/bin/sqlplus -s / as sysdba <<SQL
WHENEVER SQLERROR EXIT FAILURE
ALTER SESSION SET CONTAINER = FREEPDB1;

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
  END IF;
END;
/

CREATE USER IF NOT EXISTS ${app_user} IDENTIFIED BY "${app_pwd}"
  DEFAULT TABLESPACE users QUOTA UNLIMITED ON users;
ALTER USER ${app_user} IDENTIFIED BY "${app_pwd}" ACCOUNT UNLOCK;
GRANT DB_DEVELOPER_ROLE TO ${app_user};
EXIT
SQL

  local rc=$?
  if [[ $rc -ne 0 ]]; then
    echo "01-init-cs-app: ERROR: Failed to provision ${app_user} (exit $rc)." >&2
    return $rc
  fi

  touch /tmp/.cs_app_ready
  echo "01-init-cs-app: Schema ${app_user}@FREEPDB1 is ready."
  return 0
}

_init_cs_app
