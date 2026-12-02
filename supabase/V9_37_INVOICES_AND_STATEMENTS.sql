-- V9_37: customer invoices (numbered, kept as issued) and the weekly settlement statements sent to vendors.
-- Safe to run again.

-- 1. Running numbers per financial year: INV / 2026-27 / 000001, SS / 2026-27 / 000001 ... (service role only)
create table if not exists public.document_counters (
  prefix text not null,
  fy text not null,
  last_no bigint not null default 0,
  primary key (prefix, fy)
);
alter table public.document_counters enable row level security;

create or replace function public.next_document_no(p_prefix text, p_fy text) returns text
language plpgsql security definer set search_path = public as $$
declare n bigint;
begin
  insert into public.document_counters (prefix, fy, last_no) values (p_prefix, p_fy, 1)
  on conflict (prefix, fy) do update set last_no = public.document_counters.last_no + 1
  returning last_no into n;
  return p_prefix || '/' || p_fy || '/' || lpad(n::text, 6, '0');
end $$;
revoke all on function public.next_document_no(text, text) from public, anon, authenticated;
grant execute on function public.next_document_no(text, text) to service_role;

-- 2. One invoice per order, kept exactly as issued (so a later change to a vendor's details never rewrites an old invoice)
create table if not exists public.order_invoices (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references public.orders(id) on delete cascade,
  invoice_no text not null unique,
  kind text not null check (kind in ('tax_invoice', 'bill_of_supply')),
  issued_on date not null,
  snapshot jsonb not null,
  created_at timestamptz not null default now()
);
alter table public.order_invoices enable row level security; -- read only through the invoice route, which checks who is asking

-- 3. Weekly settlement statements
create table if not exists public.vendor_settlement_statements (
  id uuid primary key default gen_random_uuid(),
  vendor_id uuid not null references public.vendors(id) on delete cascade,
  week_start date not null,
  week_end date not null,
  payout_date date not null,
  statement_no text not null unique,
  net_payable numeric(12, 2) not null default 0,
  snapshot jsonb not null,
  pdf_path text,
  emailed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (vendor_id, week_start)
);
create index if not exists idx_vendor_settlement_statements_vendor on public.vendor_settlement_statements (vendor_id, week_start desc);
alter table public.vendor_settlement_statements enable row level security;
drop policy if exists settlement_statements_own on public.vendor_settlement_statements;
create policy settlement_statements_own on public.vendor_settlement_statements for select using (
  exists (select 1 from public.vendors v where v.id = vendor_settlement_statements.vendor_id and v.owner_id = auth.uid())
  or exists (select 1 from public.profiles p where p.id = auth.uid() and p.vendor_id = vendor_settlement_statements.vendor_id)
);
drop policy if exists settlement_statements_staff on public.vendor_settlement_statements;
create policy settlement_statements_staff on public.vendor_settlement_statements for select using (public.staff_gate('vendor_payments', 'read'));
grant select on public.vendor_settlement_statements to authenticated;

insert into storage.buckets (id, name, public) values ('vendor-statements', 'vendor-statements', false) on conflict (id) do nothing;

-- 4. Which orders each statement paid, so an order is never paid twice and a late completion lands in the next statement
create table if not exists public.vendor_statement_orders (
  order_id uuid primary key references public.orders(id) on delete cascade,
  statement_id uuid not null references public.vendor_settlement_statements(id) on delete cascade,
  vendor_id uuid not null references public.vendors(id) on delete cascade
);
create index if not exists idx_vendor_statement_orders_statement on public.vendor_statement_orders (statement_id);
alter table public.vendor_statement_orders enable row level security; -- written and read only by the weekly job
