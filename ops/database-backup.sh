#!/bin/sh
# PostgreSQL 17 tools; credentials supplied through standard PG env or a mounted secret.
set -eu
umask 077
if [ -n "${PGPASSWORD_FILE:-}" ]; then
  [ -z "${PGPASSWORD:-}" ] || { echo 'Choose a password value or file.' >&2; exit 1; }
  PGPASSWORD=$(cat -- "$PGPASSWORD_FILE")
  export PGPASSWORD
fi
: "${PGDATABASE:?PGDATABASE must name an explicit database}"
case "$PGDATABASE" in *[!a-zA-Z0-9_]*|postgres|template0|template1) echo 'System databases are not supported.' >&2; exit 1;; esac
operation=${1:-}
archive=${2:-}
[ -n "$archive" ] || { echo 'Usage: database-backup.sh backup|restore ARCHIVE' >&2; exit 1; }
case "$operation" in
  backup)
    [ ! -e "$archive" ] || { echo 'Archive already exists.' >&2; exit 1; }
    temporary=$(mktemp -- "${archive}.partial.XXXXXX")
    trap 'rm -f -- "$temporary"' EXIT HUP INT TERM
    pg_dump --format=custom --no-owner --no-privileges --file="$temporary"
    pg_restore --list -- "$temporary" >/dev/null
    # Hard link publishes atomically without overwriting a concurrent backup.
    ln -- "$temporary" "$archive"
    echo 'Backup complete.'
    ;;
  restore)
    [ "${GFL_RESTORE_CONFIRM:-}" = "$PGDATABASE" ] || { echo 'Set GFL_RESTORE_CONFIRM to the exact empty target database.' >&2; exit 1; }
    tables=$(psql -X -A -t -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND c.relkind IN ('r','p','v','m','S','f')")
    [ "$tables" = "0" ] || { echo 'Restore target must be empty; existing records are never replaced.' >&2; exit 1; }
    pg_restore --exit-on-error --single-transaction --no-owner --no-privileges --dbname="$PGDATABASE" -- "$archive"
    # Restoring business history must not resurrect signed-in sessions or workers.
    psql -X -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN
 IF to_regclass('public.gfl_sessions') IS NOT NULL THEN DELETE FROM gfl_sessions; END IF;
 IF to_regclass('public.gfl_worker_heartbeats') IS NOT NULL THEN UPDATE gfl_worker_heartbeats SET state='STOPPED'; END IF;
END $$;
SQL
    echo 'Restore complete. Reapply grants and validate schema before startup.'
    ;;
  *) echo 'Unknown backup operation.' >&2; exit 1;;
esac
