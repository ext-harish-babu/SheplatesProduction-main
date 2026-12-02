-- Migration: 20261124000100_pickup_and_vendor_delivery_verification.sql
-- Verification codes for Pickup and Vendor Delivery orders.

-- 1. Add verification and override tracking columns to public.orders
alter table public.orders
  add column if not exists verification_code_hash text,
  add column if not exists verification_code_encrypted text,
  add column if not exists verification_code_expires_at timestamptz,
  add column if not exists verification_attempts integer not null default 0,
  add column if not exists verification_locked_at timestamptz,
  add column if not exists verified_at timestamptz,
  add column if not exists completed_via_override boolean not null default false,
  add column if not exists override_reason text,
  add column if not exists override_by uuid references public.profiles(id);

create index if not exists orders_verification_locked_idx
  on public.orders (verification_locked_at)
  where verification_locked_at is not null;

-- 2. Stored procedure: Verify verification code for Pickup or Vendor Delivery
create or replace function public.verify_order_verification_code(
  p_order_id uuid,
  p_code_hash text,
  p_actor_role text default 'vendor'
)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  ord public.orders;
  v_next_status public.order_status;
begin
  select * into ord from public.orders where id = p_order_id for update;
  if ord.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;

  -- Who may try a code is checked by the app server before this runs (a store only for its own orders; Operations only with Orders access).
  -- This function counts wrong tries and locks the order, so it is callable by the server only (see the grants below).

  -- Completed, cancelled, or expired orders cannot be verified
  if ord.status in ('completed', 'delivered') then
    return jsonb_build_object('ok', false, 'error', 'already_completed');
  end if;
  if ord.status = 'cancelled' then
    return jsonb_build_object('ok', false, 'error', 'cancelled');
  end if;

  -- Lockout check (5 wrong attempts)
  if ord.verification_attempts >= 5 or ord.verification_locked_at is not null then
    return jsonb_build_object('ok', false, 'error', 'attempt_limit', 'remaining_attempts', 0);
  end if;

  -- Code existence check
  if ord.verification_code_hash is null then
    return jsonb_build_object('ok', false, 'error', 'code_not_issued');
  end if;

  -- Expiry check
  if ord.verification_code_expires_at is not null and now() > ord.verification_code_expires_at then
    return jsonb_build_object('ok', false, 'error', 'expired');
  end if;

  -- Match comparison
  if ord.verification_code_hash = p_code_hash then
    -- Determine target completion status based on fulfilment mode
    if ord.fulfilment_mode in ('self_pickup') then
      v_next_status := 'completed'::public.order_status;
    else
      v_next_status := 'delivered'::public.order_status;
    end if;

    update public.orders
    set
      status = v_next_status,
      verified_at = now(),
      updated_at = now()
    where id = ord.id;

    -- Notify customer of completion
    insert into public.notifications (
      recipient_id,
      kind,
      title,
      body,
      entity_type,
      entity_id
    ) values (
      ord.customer_id,
      'order',
      case when v_next_status = 'completed' then 'Order Picked Up' else 'Order Delivered' end,
      format('Order %s has been verified and marked %s.', ord.order_number, v_next_status),
      'order',
      ord.id
    );

    return jsonb_build_object(
      'ok', true,
      'status', v_next_status,
      'verified_at', now()
    );
  else
    -- Incorrect attempt: increment failed attempts
    update public.orders
    set
      verification_attempts = ord.verification_attempts + 1,
      verification_locked_at = case when ord.verification_attempts + 1 >= 5 then now() else null end,
      updated_at = now()
    where id = ord.id;

    if ord.verification_attempts + 1 >= 5 then
      -- Notify Operations of locked verification
      insert into public.notifications (
        recipient_id,
        kind,
        title,
        body,
        entity_type,
        entity_id
      )
      select
        p.id,
        'security_alert',
        'Order Verification Locked',
        format('Order %s locked after 5 failed code attempts. Requires Operations review.', ord.order_number),
        'order',
        ord.id
      from public.profiles p
      where p.role in ('operations', 'admin');

      return jsonb_build_object('ok', false, 'error', 'attempt_limit', 'remaining_attempts', 0);
    end if;

    return jsonb_build_object(
      'ok', false,
      'error', 'invalid_code',
      'remaining_attempts', 5 - (ord.verification_attempts + 1)
    );
  end if;
end;
$$;

-- Only the server may run the verification function. Without this, any signed-in person could call it directly
-- (it is security definer) and lock other people's orders by trying wrong codes.
revoke all on function public.verify_order_verification_code(uuid, text, text) from public, anon, authenticated;
grant execute on function public.verify_order_verification_code(uuid, text, text) to service_role;

-- Operations' override without a code is done by the app server (action operations_override_order_completion), which checks the
-- role and Orders write access and writes the audit log, so there is no separate database function for it.

notify pgrst, 'reload schema';
