#!/usr/bin/env bash
# Step 1. Reads the OLD hosted Supabase database and writes a dump to /opt/sheplates/dump/<timestamp>/.
# Read-only on the old project. Needs /opt/sheplates/migration.env (see migration.env.example).
set -euo pipefail
ENV_FILE="${MIGRATION_ENV:-/opt/sheplates/migration.env}"
[ -r "$ENV_FILE" ] || { echo "Missing $ENV_FILE (copy deploy/selfhost/migration.env.example and fill it in)"; exit 1; }
set -a; . "$ENV_FILE"; set +a
: "${OLD_DB_URL:?OLD_DB_URL is empty in $ENV_FILE}"

OUT="/opt/sheplates/dump/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"; chmod 700 "$OUT"
IMG="${PG_CLIENT_IMAGE:-postgres:17}"      # pg_dump must be the same version as, or newer than, the old server
# pg: run a command line in the client image.  pgsql: run the SQL arriving on stdin against the old database.
pg()    { docker run --rm -i --network host -e OLD_DB_URL -e PGSSLMODE=require -v "$OUT:/out" "$IMG" sh -c "$1" </dev/null; }
pgsql() { docker run --rm -i --network host -e OLD_DB_URL -e PGSSLMODE=require "$IMG" sh -c 'psql "$OLD_DB_URL" -X -At -F" "'; }

echo "Old server version: $(echo 'show server_version;' | pgsql)"

echo "1/6 extensions"
pgsql > "$OUT/00-extensions.txt" <<'SQL'
select extname || ' ' || extnamespace::regnamespace from pg_extension where extname <> 'plpgsql' order by 1;
SQL
echo "2/6 public schema (tables, functions, policies, grants)"
pg 'pg_dump "$OLD_DB_URL" --schema=public --schema-only --no-owner -f /out/01-public-schema.sql'
echo "3/6 public data"
pg 'pg_dump "$OLD_DB_URL" --schema=public --data-only --no-owner -f /out/02-public-data.sql'
echo "4/6 login users and storage bucket settings"
pg 'pg_dump "$OLD_DB_URL" --data-only --no-owner -t auth.users -t auth.identities -t storage.buckets -f /out/03-auth-and-buckets-data.sql'
echo "5/6 triggers on login/storage tables, storage policies, realtime publication"
pgsql > "$OUT/04-auth-storage-defs.sql" <<'SQL'
select 'drop trigger if exists '||quote_ident(t.tgname)||' on '||c.oid::regclass||'; '||pg_get_triggerdef(t.oid,true)||';'
from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace
join pg_proc p on p.oid=t.tgfoid
where not t.tgisinternal and n.nspname in ('auth','storage') and p.pronamespace='public'::regnamespace;
select 'drop policy if exists '||quote_ident(policyname)||' on '||quote_ident(schemaname)||'.'||quote_ident(tablename)||'; create policy '||quote_ident(policyname)||' on '||quote_ident(schemaname)||'.'||quote_ident(tablename)||' as '||lower(permissive)||' for '||lower(cmd)||' to '||array_to_string(roles,', ')||coalesce(' using ('||qual||')','')||coalesce(' with check ('||with_check||')','')||';'
from pg_policies where schemaname='storage';
select 'alter publication supabase_realtime add table '||quote_ident(schemaname)||'.'||quote_ident(tablename)||';' from pg_publication_tables where pubname='supabase_realtime';
SQL
echo "6/6 row counts (used to prove the copy is complete)"
pgsql > "$OUT/count-query.sql" <<'SQL'
select string_agg(format('select %L as t, count(*) as n from %I.%I', schemaname||'.'||tablename, schemaname, tablename), ' union all ' order by schemaname, tablename)
from pg_tables where schemaname='public' or (schemaname='auth' and tablename in ('users','identities')) or (schemaname='storage' and tablename='buckets');
SQL
pgsql < "$OUT/count-query.sql" | sort > "$OUT/counts-old.txt"
echo "select jobname || ' ' || schedule from cron.job;" | pgsql > "$OUT/cron-jobs.txt" 2>/dev/null || true

chmod 600 "$OUT"/*
echo; echo "Dump written to $OUT ($(wc -l < "$OUT/counts-old.txt") tables counted)"
[ -s "$OUT/cron-jobs.txt" ] && echo "NOTE: the old project has scheduled database jobs, see $OUT/cron-jobs.txt" || true
echo "Next: deploy/selfhost/migrate/02-restore-selfhosted.sh $OUT"
