-- V9_31: lets the sign-up check ask "does this email already have an account?" without listing users.
-- Only the server (service role) may call it; browsers and anonymous visitors cannot.
create or replace function public.auth_email_exists(p_email text)
returns boolean
language sql stable security definer set search_path = pg_catalog, public, auth as $$
  select exists (select 1 from auth.users where lower(email) = lower(btrim(p_email)));
$$;
revoke all on function public.auth_email_exists(text) from public, anon, authenticated;
grant execute on function public.auth_email_exists(text) to service_role;
