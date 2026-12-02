-- V9_41: the vendor sign-up flow tables are used only by the server (service role). They hold email-verification codes, agreements and payment records,
-- so nobody on the browser's public key may read or write them. Row-level security with no policy means "no access" for everyone but the server.
-- Run after supabase/migrations/20261130000100_vendor_onboarding_flow_and_subscriptions.sql. Safe to run more than once.
do $$
declare t text;
begin
  foreach t in array array['vendor_email_verifications','vendor_onboarding_drafts','vendor_agreement_records','vendor_subscription_payments','vendor_plan_changes']
  loop
    if to_regclass('public.' || t) is not null then
      execute format('alter table public.%I enable row level security', t);
      execute format('revoke all on public.%I from anon, authenticated', t);
    end if;
  end loop;
end $$;
