#!/usr/bin/env bash
# Step 4. Product photos, store logos, shorts and posts are saved in the database as full web addresses that still point at
# the OLD hosted project. After step 3 copied the files, this rewrites those addresses to the new site so the old project
# can be switched off later without breaking any picture. Safe to repeat; it changes nothing once no old address is left.
#   ./04-rewrite-file-links.sh                 # uses NEXT_PUBLIC_SUPABASE_URL from /opt/sheplates/app.env
#   ./04-rewrite-file-links.sh https://app.sheplates.com
set -euo pipefail
ENV_FILE="${MIGRATION_ENV:-/opt/sheplates/migration.env}"
set -a; . "$ENV_FILE"; set +a
NEW="${1:-$(grep -E '^NEXT_PUBLIC_SUPABASE_URL=' "${APP_ENV:-/opt/sheplates/app.env}" | cut -d= -f2- | tr -d '"')}"
OLD="${OLD_SUPABASE_URL%/}"; NEW="${NEW%/}"
[ -n "$OLD" ] && [ -n "$NEW" ] && [ "$OLD" != "$NEW" ] || { echo "Need two different addresses (old: '$OLD', new: '$NEW')"; exit 1; }
echo "Rewriting file links: $OLD  ->  $NEW"
docker exec -i supabase-db psql -U supabase_admin -d postgres -X -v ON_ERROR_STOP=1 -v old="$OLD" -v new="$NEW" <<'SQL'
set session_replication_role = replica;   -- plain data fix: no triggers, no "updated" stamps
select set_config('mig.old', :'old', false), set_config('mig.new', :'new', false) \gset
do $$
declare c record; n bigint; total bigint := 0; o text := current_setting('mig.old'); w text := current_setting('mig.new');
begin
  for c in
    select col.table_name t, col.column_name n, col.data_type dt
    from information_schema.columns col
    join information_schema.tables tb on tb.table_schema = col.table_schema and tb.table_name = col.table_name and tb.table_type = 'BASE TABLE'
    where col.table_schema = 'public' and col.data_type in ('text', 'character varying', 'jsonb', 'json')
      and col.is_generated = 'NEVER'
  loop
    execute format('update public.%I set %I = replace(%I::text, $1, $2)%s where %I::text like $3', c.t, c.n, c.n,
                   case c.dt when 'jsonb' then '::jsonb' when 'json' then '::json' else '' end, c.n)
      using o, w, '%' || o || '%';
    get diagnostics n = row_count;
    if n > 0 then raise notice '  %.%: % rows', c.t, c.n, n; total := total + n; end if;
  end loop;
  raise notice 'Total rows changed: %', total;
end $$;
SQL
