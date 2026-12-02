-- V9_35: second sign-in step (MFA) and automatic session expiry for staff ("Data Restrictions", Access Levels & Permissions).
--
-- Both are OFF until the Super Admin switches them on (Users > Team access > Security), so running this changes nothing by itself.
--   mfa_enforced  : the Super Admin and the Finance team must have signed in with their authenticator app (assurance level aal2).
--   session_hours : a staff sign-in older than this many hours stops working (0 = no limit).
--   idle_minutes  : the screens sign a staff member out after this long without activity.
-- When a staff member does not meet them, the database treats them as an ordinary customer: no staff data, no staff actions.
--
-- To switch both off from the database if anyone is locked out:
--   update public.platform_settings set config = config || '{"mfa_enforced": false, "session_hours": 0}' where setting_key = 'staff_security';

insert into public.platform_settings (setting_key, config)
values ('staff_security', '{"mfa_enforced": false, "session_hours": 0, "idle_minutes": 30}')
on conflict (setting_key) do nothing;

create or replace function public.staff_security_ok() returns boolean
language plpgsql stable security definer set search_path = public, auth as $$
declare
  r public.app_role; t text; cfg jsonb; hours int; started timestamptz;
begin
  select p.role, p.staff_team into r, t from public.profiles p where p.id = auth.uid();
  if r is null or r not in ('operations', 'admin') then return true; end if;
  select s.config into cfg from public.platform_settings s where s.setting_key = 'staff_security';
  if cfg is null then return true; end if;
  if coalesce((cfg ->> 'mfa_enforced')::boolean, false) and (r = 'admin' or t = 'finance')
     and coalesce(auth.jwt() ->> 'aal', 'aal1') <> 'aal2' then
    return false;
  end if;
  hours := coalesce((cfg ->> 'session_hours')::int, 0);
  if hours > 0 then
    select s.created_at into started from auth.sessions s where s.id = nullif(auth.jwt() ->> 'session_id', '')::uuid;
    if started is not null and started < now() - make_interval(hours => hours) then return false; end if;
  end if;
  return true;
end $$;
grant execute on function public.staff_security_ok() to authenticated, service_role;

-- Everything the access rules ask goes through staff_ctx, so folding the check in here applies it to every table and route at once.
create or replace function public.staff_ctx() returns table (role public.app_role, team text, lvl text, active boolean)
language sql stable security definer set search_path = public as $$
  select p.role, p.staff_team, p.staff_level, coalesce(p.staff_active, true) and public.staff_security_ok() from public.profiles p where p.id = auth.uid()
$$;

create or replace function public.current_app_role() returns public.app_role
language sql stable security definer set search_path = public as $$
  select case when p.role in ('operations', 'admin') and not (coalesce(p.staff_active, true) and public.staff_security_ok()) then 'customer'::public.app_role else p.role end
  from public.profiles p where p.id = auth.uid()
$$;

-- What the screens need, including whether the second step or a fresh sign-in is the reason access is closed.
create or replace function public.my_staff_access() returns jsonb
language sql stable security definer set search_path = public as $$
  select case when c.role is null or c.role not in ('operations', 'admin') then null else jsonb_build_object(
    'role', c.role, 'team', c.team, 'level', c.lvl, 'active', coalesce(p.staff_active, true),
    'security_ok', public.staff_security_ok(),
    'unscoped', public.staff_unscoped(),
    'can_download', c.active and (c.role = 'admin' or (c.role = 'operations' and (c.team is null or c.lvl = 'manager'))),
    'mfa_required', coalesce(p.staff_active, true) and (c.role = 'admin' or (c.role = 'operations' and c.team = 'finance')),
    'mfa_enforced', coalesce((s.config ->> 'mfa_enforced')::boolean, false),
    'session_hours', coalesce((s.config ->> 'session_hours')::int, 0),
    'idle_minutes', coalesce((s.config ->> 'idle_minutes')::int, 30),
    'modules', (select coalesce(jsonb_object_agg(m.module, public.staff_access(m.module)), '{}'::jsonb)
                from (select distinct module from public.staff_access_matrix) m)
  ) end
  from public.staff_ctx() c
  left join public.profiles p on p.id = auth.uid()
  left join public.platform_settings s on s.setting_key = 'staff_security'
$$;
grant execute on function public.my_staff_access() to authenticated, service_role;
