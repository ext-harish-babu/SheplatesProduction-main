-- Monthly renewal of the credits that come with a plan.
-- Each balance remembers the month (India time, YYYY-MM) its plan credits were last set.
-- When a new month starts, plan credits are set back to the plan's allowance; purchased credits are never touched.
alter table public.vendor_ai_credits
  add column if not exists cycle_month text not null default '';

-- Balances that exist today were just granted, so they belong to the current month.
update public.vendor_ai_credits
set cycle_month = to_char(now() at time zone 'Asia/Kolkata', 'YYYY-MM')
where cycle_month = '';
