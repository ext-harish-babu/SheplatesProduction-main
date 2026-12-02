-- V9_36: the Terms & Conditions are accepted by customers when they sign up, not by vendors when they onboard.
--
-- 1. A vendor application no longer needs terms_accepted: the database stops refusing submitted / under review / verified vendors
--    that have not accepted the vendor terms. (Vendors that already accepted keep their record.)
-- 2. A record of each customer's acceptance: which version, when.
-- Safe to run again.

create or replace function public.enforce_vendor_terms_acceptance() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.vendor_kind = 'subscription' and new.terms_accepted is true then
    if new.terms_accepted_at is null then new.terms_accepted_at := now(); end if;
    if new.terms_version is null or trim(new.terms_version) = '' then new.terms_version := '1.0'; end if;
    if new.terms_document_reference is null or trim(new.terms_document_reference) = '' then
      new.terms_document_reference := '/docs/sheplates-vendor-terms-v1.0.pdf';
    end if;
  end if;
  return new;
end $$;

create table if not exists public.customer_terms_acceptances (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.profiles(id) on delete cascade,
  terms_version text not null default '1.0',
  terms_document_reference text not null default '/docs/sheplates-vendor-terms-v1.0.pdf',
  accepted_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists idx_customer_terms_acceptances_customer on public.customer_terms_acceptances (customer_id);
alter table public.customer_terms_acceptances enable row level security;
drop policy if exists customer_terms_insert_own on public.customer_terms_acceptances;
create policy customer_terms_insert_own on public.customer_terms_acceptances for insert with check (customer_id = auth.uid());
drop policy if exists customer_terms_read on public.customer_terms_acceptances;
create policy customer_terms_read on public.customer_terms_acceptances for select using (customer_id = auth.uid() or public.staff_unscoped() or public.staff_sees_customers());
grant select, insert on public.customer_terms_acceptances to authenticated;
