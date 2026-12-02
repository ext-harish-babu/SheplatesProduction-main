-- AI features no longer use credits. Every vendor can use She Agent and the other AI tools, with a daily fair-use limit instead.
--
-- This only adds a small log that the limit is counted from. The old credit tables (vendor_ai_credits, vendor_ai_credit_ledger) are left
-- exactly as they are, so past balances and history are kept. Safe to run more than once.

create table if not exists public.vendor_ai_usage (
  id uuid primary key default gen_random_uuid(),
  vendor_id uuid not null references public.vendors(id) on delete cascade,
  action text not null,
  created_at timestamptz not null default now()
);

create index if not exists vendor_ai_usage_vendor_day_idx on public.vendor_ai_usage (vendor_id, created_at desc);

alter table public.vendor_ai_usage enable row level security;

-- Only the server (service role) writes and reads this log. No policy is added for signed-in users on purpose.
revoke all on public.vendor_ai_usage from anon, authenticated;
grant select, insert, delete on public.vendor_ai_usage to service_role;

notify pgrst, 'reload schema';
