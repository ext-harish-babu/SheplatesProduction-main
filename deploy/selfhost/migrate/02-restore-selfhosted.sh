#!/usr/bin/env bash
# Step 2. Loads a dump from step 1 into the self-hosted Supabase database (container supabase-db).
# Usage: 02-restore-selfhosted.sh /opt/sheplates/dump/<timestamp> [--reset]
#   --reset  erases the app data in the self-hosted database first (use it to repeat a rehearsal; never after go-live).
set -euo pipefail
D="${1:?usage: 02-restore-selfhosted.sh <dump-dir> [--reset]}"; RESET="${2:-}"
for f in 00-extensions.txt 01-public-schema.sql 02-public-data.sql 03-auth-and-buckets-data.sql 04-auth-storage-defs.sql counts-old.txt count-query.sql; do [ -s "$D/$f" ] || [ "$f" = 04-auth-storage-defs.sql ] || { echo "Missing $D/$f"; exit 1; }; done
docker inspect -f '{{.State.Running}}' supabase-db 2>/dev/null | grep -q true || { echo "supabase-db is not running"; exit 1; }
SQL() { docker exec -i supabase-db psql -U supabase_admin -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }
clean() { sed -E -e '/^\\(un)?restrict /d' -e '/^CREATE SCHEMA public;$/d' -e '/^COMMENT ON SCHEMA public/d' -e '/^ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin /d' "$1"; }

existing=$(SQL -Atc "select count(*) from pg_tables where schemaname='public'" </dev/null)
if [ "$existing" != "0" ] && [ "$RESET" != "--reset" ]; then echo "The self-hosted database already has $existing tables in public. Re-run with --reset to erase and reload (rehearsal only)."; exit 1; fi
if [ "$RESET" = "--reset" ]; then
  read -r -p "This ERASES the app data and login users in the self-hosted database. Type ERASE to continue: " a; [ "$a" = ERASE ] || exit 1
  SQL <<'SQL'
drop schema public cascade;
create schema public authorization postgres;
grant usage on schema public to postgres, anon, authenticated, service_role;
grant all on schema public to postgres;
alter default privileges for role postgres in schema public grant all on tables to postgres, anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to postgres, anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to postgres, anon, authenticated, service_role;
truncate auth.users cascade;
truncate storage.buckets cascade;
SQL
fi

echo "1/6 extensions"
while read -r ext schema; do
  [ -n "$ext" ] || continue
  SQL -c "create schema if not exists \"$schema\"; create extension if not exists \"$ext\" with schema \"$schema\";" </dev/null 2>/dev/null && echo "  $ext" || echo "  skipped $ext (already provided by Supabase or not available)"
done < "$D/00-extensions.txt"

echo "2/6 schema"
{ echo "set role postgres;"; clean "$D/01-public-schema.sql"; } | SQL

echo "3/6 login users and bucket settings"
{ echo "set session_replication_role = replica;"; clean "$D/03-auth-and-buckets-data.sql"; } | SQL

# "date must be after today" style rules cannot accept rows that were valid when written; pause them for the load only.
TC="$(mktemp -d)"
SQL -At > "$TC/drop.sql" <<'SQL'
select 'alter table '||conrelid::regclass||' drop constraint '||quote_ident(conname)||';' from pg_constraint
where contype='c' and connamespace='public'::regnamespace and pg_get_constraintdef(oid) ~* '(current_date|now\(\)|current_timestamp|clock_timestamp|statement_timestamp|transaction_timestamp|timezone\()';
SQL
SQL -At > "$TC/readd.sql" <<'SQL'
select 'alter table '||conrelid::regclass||' add constraint '||quote_ident(conname)||' '||pg_get_constraintdef(oid)||' not valid;' from pg_constraint
where contype='c' and connamespace='public'::regnamespace and pg_get_constraintdef(oid) ~* '(current_date|now\(\)|current_timestamp|clock_timestamp|statement_timestamp|transaction_timestamp|timezone\()';
SQL
SQL -q < "$TC/drop.sql"
echo "4/6 app data (triggers are switched off during the load so no mail or audit rows are re-created)"
{ echo "set session_replication_role = replica;"; clean "$D/02-public-data.sql"; } | SQL
SQL -q < "$TC/readd.sql"; rm -rf "$TC"

echo "5/6 triggers, storage policies, realtime"
if [ -s "$D/04-auth-storage-defs.sql" ]; then
  SQL < "$D/04-auth-storage-defs.sql" || echo "  some definitions already existed or were skipped; review the message above"
fi
SQL -c "notify pgrst, 'reload schema';" </dev/null

echo "6/6 row-count check"
docker exec -i supabase-db psql -U supabase_admin -d postgres -X -At -F" " < "$D/count-query.sql" | sort > "$D/counts-new.txt"
if diff -u "$D/counts-old.txt" "$D/counts-new.txt"; then echo "OK: every table has the same number of rows as the old project."; else echo "MISMATCH above (- old, + new). Do not go live until this is explained."; exit 1; fi
echo "Next: deploy/selfhost/migrate/03-copy-storage.sh"
