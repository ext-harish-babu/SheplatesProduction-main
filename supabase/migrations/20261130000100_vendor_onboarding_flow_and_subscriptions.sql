-- Migration: New Vendor Onboarding Flow (Sign-Up -> Email Verification -> Details -> Plan -> Agreement -> Razorpay)

-- 1. Vendor email verification tokens & OTP codes
create table if not exists public.vendor_email_verifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  email text not null,
  token_hash text not null,
  code_hash text not null,
  expires_at timestamptz not null,
  code_expires_at timestamptz not null,
  resend_count integer not null default 0,
  last_sent_at timestamptz not null default now(),
  verified_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_vendor_email_verifications_user on public.vendor_email_verifications (user_id, created_at desc);
create index if not exists idx_vendor_email_verifications_email on public.vendor_email_verifications (lower(email), created_at desc);

-- 2. Resumable vendor onboarding drafts & server-enforced state
create table if not exists public.vendor_onboarding_drafts (
  user_id uuid primary key,
  vendor_id uuid,
  onboarding_status text not null default 'registered'
    check (onboarding_status in (
      'registered',
      'email_verified',
      'details_complete',
      'plan_selected',
      'agreement_signed',
      'awaiting_payment',
      'paid',
      'under_review',
      'live'
    )),
  current_step integer not null default 1,
  details_json jsonb not null default '{}'::jsonb,
  selected_plan_code text check (selected_plan_code in ('taster', 'crave', 'thrive', 'crown')),
  agreement_fingerprint text,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

-- 3. Immutable auto-filled agreement records (cannot edit signed text/time/IP later)
create table if not exists public.vendor_agreement_records (
  id uuid primary key default gen_random_uuid(),
  vendor_id uuid,
  user_id uuid not null,
  agreement_version text not null,
  plan_code text not null,
  filled_text text not null,
  details_snapshot jsonb not null,
  fingerprint text not null,
  ip_address text,
  user_agent text,
  agreed_at timestamptz not null default now(),
  invalidated_at timestamptz,
  invalidated_reason text,
  created_at timestamptz not null default now()
);

create index if not exists idx_vendor_agreement_records_user on public.vendor_agreement_records (user_id, agreed_at desc);
create index if not exists idx_vendor_agreement_records_vendor on public.vendor_agreement_records (vendor_id, agreed_at desc);

-- 4. Vendor subscription & plan-change Razorpay payment records
create table if not exists public.vendor_subscription_payments (
  id uuid primary key default gen_random_uuid(),
  vendor_id uuid,
  user_id uuid not null,
  plan_code text not null,
  previous_plan_code text,
  change_type text not null default 'onboarding' check (change_type in ('onboarding', 'upgrade', 'downgrade')),
  agreement_record_id uuid references public.vendor_agreement_records(id),
  razorpay_order_id text unique not null,
  razorpay_payment_id text unique,
  amount_paise integer not null,
  base_amount_inr numeric(10, 2) not null,
  gst_percent numeric(5, 2) not null,
  gst_amount_inr numeric(10, 2) not null,
  total_amount_inr numeric(10, 2) not null,
  status text not null default 'created' check (status in ('created', 'paid', 'failed')),
  effective_from date,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_vendor_sub_payments_user on public.vendor_subscription_payments (user_id, created_at desc);
create index if not exists idx_vendor_sub_payments_vendor on public.vendor_subscription_payments (vendor_id, created_at desc);

-- 5. Plan change history
create table if not exists public.vendor_plan_changes (
  id uuid primary key default gen_random_uuid(),
  vendor_id uuid not null,
  user_id uuid not null,
  old_plan_code text,
  new_plan_code text not null,
  change_type text not null check (change_type in ('onboarding', 'upgrade', 'downgrade')),
  agreement_version text not null,
  agreement_record_id uuid references public.vendor_agreement_records(id),
  payment_id uuid references public.vendor_subscription_payments(id),
  effective_from date not null,
  status text not null default 'applied' check (status in ('applied', 'scheduled', 'cancelled')),
  created_at timestamptz not null default now()
);

-- 6. Track onboarding_status on vendors while preserving existing vendors
alter table public.vendors
  add column if not exists onboarding_status text;

update public.vendors
set onboarding_status = case
  when verification_status = 'verified' and operational_status = 'active' then 'live'
  when verification_status in ('submitted', 'under_review', 'changes_required') then 'under_review'
  else 'live'
end
where onboarding_status is null;
