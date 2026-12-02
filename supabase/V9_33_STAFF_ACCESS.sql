-- V9_33: staff teams, levels and per-module access (Access Levels & Permissions, Ops Dashboard, 9 Nov 2026).
--
-- Teams: vendor_growth, customer_experience, finance. Levels: executive, manager. The Super Admin is role 'admin'.
-- Every Operations user who has NOT been given a team yet keeps today's full access ("unscoped"), so nothing breaks the day this runs;
-- the Super Admin then assigns each person a team. Once a team is set, the table below decides what that person can read and change,
-- and the rules are enforced here in the database (not only by hiding buttons), so direct API calls are limited the same way.
--
-- Run once. Safe to run again. A rollback function at the end restores the previous policies.

-- 1. Who is staff, in which team ---------------------------------------------------------------------------------------------------
alter table public.profiles add column if not exists staff_team text check (staff_team in ('vendor_growth', 'customer_experience', 'finance'));
alter table public.profiles add column if not exists staff_level text check (staff_level in ('executive', 'manager'));
alter table public.profiles add column if not exists staff_active boolean not null default true;
alter table public.profiles add column if not exists employee_id text;

-- A person must not be able to give themselves a team, a level or switch their own access back on.
create or replace function public.guard_profile_privileges() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if auth.uid() is not null and new.vendor_id is distinct from old.vendor_id
     and new.vendor_id is not null
     and exists (select 1 from public.vendors vendor where vendor.id = new.vendor_id and vendor.vendor_kind = 'p0_connect') then
    raise exception 'P0 ownership must be established through the authorized upgrade flow';
  end if;
  if auth.uid() is not null and public.current_app_role() <> 'admin' then
    new.role := old.role;
    new.staff_team := old.staff_team;
    new.staff_level := old.staff_level;
    new.staff_active := old.staff_active;
    new.employee_id := old.employee_id;
    if not (
      old.role = 'vendor' and old.vendor_id is null and new.vendor_id is not null
      and exists (select 1 from public.vendors vendor where vendor.id = new.vendor_id and vendor.vendor_kind = 'subscription' and vendor.owner_id = auth.uid())
    ) then
      new.vendor_id := old.vendor_id;
    end if;
  end if;
  return new;
end
$$;

-- A staff member whose access has been switched off is treated as an ordinary customer everywhere, at once.
create or replace function public.current_app_role() returns public.app_role
language sql stable security definer set search_path = public as $$
  select case when p.role in ('operations', 'admin') and not coalesce(p.staff_active, true) then 'customer'::public.app_role else p.role end
  from public.profiles p where p.id = auth.uid()
$$;

-- 2. The permission table -----------------------------------------------------------------------------------------------------------
create table if not exists public.staff_access_matrix (
  team text not null check (team in ('vendor_growth', 'customer_experience', 'finance')),
  module text not null,
  access text not null check (access in ('none', 'read', 'limited', 'custom', 'full')),
  note text,
  primary key (team, module)
);
alter table public.staff_access_matrix enable row level security;
drop policy if exists staff_matrix_read on public.staff_access_matrix;
create policy staff_matrix_read on public.staff_access_matrix for select using (auth.uid() is not null);
drop policy if exists staff_matrix_admin_write on public.staff_access_matrix;
create policy staff_matrix_admin_write on public.staff_access_matrix for all using (public.current_app_role() = 'admin') with check (public.current_app_role() = 'admin');

insert into public.staff_access_matrix (team, module, access, note) values
  ('vendor_growth', 'command_centre', 'custom', 'Vendor KPIs: active vendors, pending verifications, vendors activated this month, open tickets'),
  ('vendor_growth', 'ai_insights', 'limited', 'Vendor acquisition and activation insights'),
  ('vendor_growth', 'p0_connect', 'full', 'Create, view, update and invite vendors'),
  ('vendor_growth', 'vendor_onboarding', 'full', 'Add and manage vendor profiles except bank info'),
  ('vendor_growth', 'vendor_verification', 'full', 'Review documents, approve, reject, request corrections. No bank documents'),
  ('vendor_growth', 'store_radius', 'full', 'Manage store locations and service radius'),
  ('vendor_growth', 'item_pricing', 'full', 'Add, edit and update item prices (logged). No commission markups'),
  ('vendor_growth', 'rfq_desk', 'full', 'Create, manage and follow up on RFQs'),
  ('vendor_growth', 'orders', 'read', 'Orders to be delivered today and tomorrow. No customer information, no transaction ids'),
  ('vendor_growth', 'cancellations', 'read', 'Cancellation status'),
  ('vendor_growth', 'vendor_payments', 'none', 'No financial information'),
  ('vendor_growth', 'reports', 'limited', 'Vendors onboarded, vendors verified and support tickets only'),
  ('vendor_growth', 'stories_monitor', 'full', 'Monitor and manage vendor stories'),
  ('vendor_growth', 'ticket_centre', 'limited', 'Vendor-related tickets only'),
  ('customer_experience', 'command_centre', 'custom', 'Orders, customer tickets, cancellations, order delays'),
  ('customer_experience', 'ai_insights', 'limited', 'Customer experience and order insights'),
  ('customer_experience', 'p0_connect', 'none', null),
  ('customer_experience', 'vendor_onboarding', 'none', null),
  ('customer_experience', 'vendor_verification', 'none', null),
  ('customer_experience', 'store_radius', 'read', 'View vendor location and delivery radius'),
  ('customer_experience', 'item_pricing', 'read', 'View item pricing'),
  ('customer_experience', 'rfq_desk', 'read', 'Only whether vendors have responded; no actual quote'),
  ('customer_experience', 'orders', 'full', 'View orders and customer info for tickets, update permitted statuses, cancel orders for users'),
  ('customer_experience', 'cancellations', 'full', 'Process cancellation requests within policy'),
  ('customer_experience', 'vendor_payments', 'none', null),
  ('customer_experience', 'reports', 'limited', 'Support tickets, cancellations, order values and statuses; commission and revenue masked'),
  ('customer_experience', 'stories_monitor', 'none', null),
  ('customer_experience', 'ticket_centre', 'full', 'Create, assign, respond to and resolve customer tickets'),
  ('finance', 'command_centre', 'custom', 'Financial overview, settlements, pending payouts'),
  ('finance', 'ai_insights', 'full', 'Financial and business performance insights'),
  ('finance', 'p0_connect', 'read', 'View vendor records'),
  ('finance', 'vendor_onboarding', 'read', 'View vendor information'),
  ('finance', 'vendor_verification', 'read', 'Verify bank and compliance documents; approve bank detail changes'),
  ('finance', 'store_radius', 'none', null),
  ('finance', 'item_pricing', 'read', 'View prices for reconciliation'),
  ('finance', 'rfq_desk', 'none', null),
  ('finance', 'orders', 'read', 'Order values and transaction records'),
  ('finance', 'cancellations', 'read', 'View cancellations and refund records'),
  ('finance', 'vendor_payments', 'full', 'Manage payouts, settlements and payment status'),
  ('finance', 'reports', 'full', 'Financial, payment, commission and reconciliation reports'),
  ('finance', 'stories_monitor', 'none', null),
  ('finance', 'ticket_centre', 'limited', 'Finance-related tickets only')
on conflict (team, module) do update set access = excluded.access, note = excluded.note;

-- 3. Questions the rules ask --------------------------------------------------------------------------------------------------------
create or replace function public.staff_ctx() returns table (role public.app_role, team text, lvl text, active boolean)
language sql stable security definer set search_path = public as $$
  select p.role, p.staff_team, p.staff_level, coalesce(p.staff_active, true) from public.profiles p where p.id = auth.uid()
$$;

-- 'none' | 'read' | 'limited' | 'custom' | 'full' for the signed-in person and one module.
create or replace function public.staff_access(p_module text) returns text
language sql stable security definer set search_path = public as $$
  select case
    when c.role is null or not c.active then 'none'
    when c.role = 'admin' then 'full'
    when c.role = 'operations' and c.team is null then 'full'
    when c.role = 'operations' then coalesce((select m.access from public.staff_access_matrix m where m.team = c.team and m.module = p_module), 'none')
    else 'none'
  end
  from public.staff_ctx() c
$$;

-- p_need 'read' = may see the module; 'write' = may change things in it (full access only).
create or replace function public.staff_gate(p_module text, p_need text default 'read') returns boolean
language sql stable security definer set search_path = public as $$
  select case when p_need = 'write' then public.staff_access(p_module) = 'full' else public.staff_access(p_module) <> 'none' end
$$;

-- The Super Admin, or an Operations user who has not been given a team yet (today's behaviour).
create or replace function public.staff_unscoped() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select c.active and (c.role = 'admin' or (c.role = 'operations' and c.team is null)) from public.staff_ctx() c), false)
$$;

-- Any active staff member (any team).
create or replace function public.staff_any() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select c.active and c.role in ('operations', 'admin') from public.staff_ctx() c), false)
$$;

create or replace function public.staff_sees_customers() returns boolean
language sql stable security definer set search_path = public as $$
  select public.staff_unscoped() or coalesce((select c.active and c.role = 'operations' and c.team = 'customer_experience' from public.staff_ctx() c), false)
$$;

create or replace function public.staff_bank_access() returns boolean
language sql stable security definer set search_path = public as $$
  select public.staff_unscoped() or coalesce((select c.active and c.role = 'operations' and c.team = 'finance' from public.staff_ctx() c), false)
$$;

-- Direct reads of the orders tables: Customer Experience (needs customer info) and unscoped staff. Vendor Growth and Finance get
-- their order views, with customer details removed, from the server instead.
create or replace function public.staff_direct_orders() returns boolean
language sql stable security definer set search_path = public as $$
  select public.staff_unscoped() or (public.staff_gate('orders', 'read') and coalesce((select c.team = 'customer_experience' from public.staff_ctx() c), false))
$$;

create or replace function public.staff_sees_ticket(p_creator_role text, p_category text, p_vendor_id uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.staff_unscoped() or (
    public.staff_gate('ticket_centre', 'read') and coalesce((
      select case c.team
        when 'customer_experience' then coalesce(p_creator_role, '') = 'customer'
        when 'vendor_growth' then coalesce(p_creator_role, '') = 'vendor' or p_vendor_id is not null
        when 'finance' then lower(coalesce(p_category, '')) in ('payment', 'settlement', 'payout', 'refund', 'finance')
        else false end
      from public.staff_ctx() c), false))
$$;

-- What the screens need: the person's team, level and what they may do in each module.
create or replace function public.my_staff_access() returns jsonb
language sql stable security definer set search_path = public as $$
  select case when c.role is null or c.role not in ('operations', 'admin') then null else jsonb_build_object(
    'role', c.role, 'team', c.team, 'level', c.lvl, 'active', c.active,
    'unscoped', public.staff_unscoped(),
    'can_download', c.active and (c.role = 'admin' or (c.role = 'operations' and (c.team is null or c.lvl = 'manager'))),
    'mfa_required', c.active and (c.role = 'admin' or (c.role = 'operations' and c.team = 'finance')),
    'modules', (select coalesce(jsonb_object_agg(m.module, public.staff_access(m.module)), '{}'::jsonb)
                from (select distinct module from public.staff_access_matrix) m)
  ) end
  from public.staff_ctx() c
$$;

grant execute on function public.staff_access(text), public.staff_gate(text, text), public.staff_unscoped(), public.staff_any(),
  public.staff_sees_customers(), public.staff_bank_access(), public.staff_direct_orders(), public.staff_sees_ticket(text, text, uuid), public.my_staff_access()
  to authenticated, service_role;
revoke all on function public.staff_ctx() from public, anon, authenticated;
grant execute on function public.staff_ctx() to service_role;

-- 4. Remember today's policies so this can be undone ------------------------------------------------------------------------------
create table if not exists public.staff_policy_backup (
  id bigserial primary key,
  saved_at timestamptz not null default now(),
  table_name text not null,
  policy_name text not null,
  cmd text not null,
  roles text[] not null,
  using_expr text,
  check_expr text
);
alter table public.staff_policy_backup enable row level security;

create or replace function public.staff_save_policy(p_table text, p_policy text) returns void
language plpgsql security definer set search_path = public as $$
begin
  insert into public.staff_policy_backup (table_name, policy_name, cmd, roles, using_expr, check_expr)
  select tablename, policyname, cmd, roles::text[], qual, with_check from pg_policies
  where schemaname = 'public' and tablename = p_table and policyname = p_policy
    and not exists (select 1 from public.staff_policy_backup b where b.table_name = p_table and b.policy_name = p_policy);
end $$;
revoke all on function public.staff_save_policy(text, text) from public, anon, authenticated;

-- 5. Money, commission and bank information (Finance and unscoped staff only) --------------------------------------------------------
select public.staff_save_policy('payments', 'payments_customer_ops_read');
drop policy if exists payments_customer_ops_read on public.payments;
create policy payments_customer_ops_read on public.payments for select using (customer_id = auth.uid() or public.staff_gate('vendor_payments', 'read'));

select public.staff_save_policy('payment_reversals', 'reversals_ops_admin');
drop policy if exists reversals_ops_admin on public.payment_reversals;
drop policy if exists reversals_staff_read on public.payment_reversals;
create policy reversals_staff_read on public.payment_reversals for select using (public.staff_gate('vendor_payments', 'read') or public.staff_gate('cancellations', 'read'));
drop policy if exists reversals_staff_write on public.payment_reversals;
create policy reversals_staff_write on public.payment_reversals for insert with check (public.staff_gate('vendor_payments', 'write'));
drop policy if exists reversals_staff_update on public.payment_reversals;
create policy reversals_staff_update on public.payment_reversals for update using (public.staff_gate('vendor_payments', 'write')) with check (public.staff_gate('vendor_payments', 'write'));
drop policy if exists reversals_staff_delete on public.payment_reversals;
create policy reversals_staff_delete on public.payment_reversals for delete using (public.staff_gate('vendor_payments', 'write'));

select public.staff_save_policy('vendor_payouts', 'vendor_payouts_all_staff');
drop policy if exists vendor_payouts_all_staff on public.vendor_payouts;
drop policy if exists vendor_payouts_staff_read on public.vendor_payouts;
create policy vendor_payouts_staff_read on public.vendor_payouts for select using (public.staff_gate('vendor_payments', 'read'));
drop policy if exists vendor_payouts_staff_insert on public.vendor_payouts;
create policy vendor_payouts_staff_insert on public.vendor_payouts for insert with check (public.staff_gate('vendor_payments', 'write'));
drop policy if exists vendor_payouts_staff_update on public.vendor_payouts;
create policy vendor_payouts_staff_update on public.vendor_payouts for update using (public.staff_gate('vendor_payments', 'write')) with check (public.staff_gate('vendor_payments', 'write'));
drop policy if exists vendor_payouts_staff_delete on public.vendor_payouts;
create policy vendor_payouts_staff_delete on public.vendor_payouts for delete using (public.staff_gate('vendor_payments', 'write'));

-- Commission rates: Finance may read them (to verify deductions); only the Super Admin or unscoped staff may change them.
select public.staff_save_policy('vendor_commercial_terms', 'vendor_commercial_terms_staff_all');
drop policy if exists vendor_commercial_terms_staff_all on public.vendor_commercial_terms;
drop policy if exists vendor_commercial_terms_staff_read on public.vendor_commercial_terms;
create policy vendor_commercial_terms_staff_read on public.vendor_commercial_terms for select using (public.staff_gate('vendor_payments', 'read'));
drop policy if exists vendor_commercial_terms_staff_insert on public.vendor_commercial_terms;
create policy vendor_commercial_terms_staff_insert on public.vendor_commercial_terms for insert with check (public.staff_unscoped());
drop policy if exists vendor_commercial_terms_staff_update on public.vendor_commercial_terms;
create policy vendor_commercial_terms_staff_update on public.vendor_commercial_terms for update using (public.staff_unscoped()) with check (public.staff_unscoped());
drop policy if exists vendor_commercial_terms_staff_delete on public.vendor_commercial_terms;
create policy vendor_commercial_terms_staff_delete on public.vendor_commercial_terms for delete using (public.staff_unscoped());

-- Item commission markups: anyone with item pricing access may read them; only the Super Admin or unscoped staff may change them.
select public.staff_save_policy('vendor_item_markups', 'markup_ops_admin');
drop policy if exists markup_ops_admin on public.vendor_item_markups;
drop policy if exists markup_staff_read on public.vendor_item_markups;
create policy markup_staff_read on public.vendor_item_markups for select using (public.staff_gate('item_pricing', 'read'));
drop policy if exists markup_staff_insert on public.vendor_item_markups;
create policy markup_staff_insert on public.vendor_item_markups for insert with check (public.staff_unscoped());
drop policy if exists markup_staff_update on public.vendor_item_markups;
create policy markup_staff_update on public.vendor_item_markups for update using (public.staff_unscoped()) with check (public.staff_unscoped());
drop policy if exists markup_staff_delete on public.vendor_item_markups;
create policy markup_staff_delete on public.vendor_item_markups for delete using (public.staff_unscoped());

-- 6. Item prices: Vendor Growth may change them, every change is logged ------------------------------------------------------------
select public.staff_save_policy('vendor_menu_items', 'menu_ops_admin_read');
drop policy if exists menu_ops_admin_read on public.vendor_menu_items;
create policy menu_ops_admin_read on public.vendor_menu_items for select using (public.staff_any());
drop policy if exists menu_staff_price_update on public.vendor_menu_items;
create policy menu_staff_price_update on public.vendor_menu_items for update using (public.staff_gate('item_pricing', 'write')) with check (public.staff_gate('item_pricing', 'write'));

-- 7. Audit trail ------------------------------------------------------------------------------------------------------------------
alter table public.audit_logs add column if not exists actor_name text;
alter table public.audit_logs add column if not exists employee_id text;
alter table public.audit_logs add column if not exists approval_status text;

create or replace function public.audit_stamp() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.actor_id is not null then
    select p.full_name, p.employee_id into new.actor_name, new.employee_id from public.profiles p where p.id = new.actor_id;
  end if;
  return new;
end $$;
drop trigger if exists audit_logs_stamp on public.audit_logs;
create trigger audit_logs_stamp before insert on public.audit_logs for each row execute function public.audit_stamp();

-- Staff may only write audit lines in their own name; only the Super Admin and unscoped staff read them.
select public.staff_save_policy('audit_logs', 'audit_actor_insert');
select public.staff_save_policy('audit_logs', 'audit_ops_admin');
drop policy if exists audit_actor_insert on public.audit_logs;
create policy audit_actor_insert on public.audit_logs for insert with check (actor_id = auth.uid());
drop policy if exists audit_ops_admin on public.audit_logs;
create policy audit_ops_admin on public.audit_logs for select using (public.staff_unscoped());

-- Every item price change: old price, new price, who, when. Staff may change nothing else on an item.
create or replace function public.vendor_item_price_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_role public.app_role := public.current_app_role();
begin
  if auth.uid() is not null and v_role = 'operations' then
    if (to_jsonb(new) - 'vendor_base_price' - 'updated_at') is distinct from (to_jsonb(old) - 'vendor_base_price' - 'updated_at') then
      raise exception 'Operations can change an item''s price only; other item details belong to the vendor';
    end if;
  end if;
  if new.vendor_base_price is distinct from old.vendor_base_price then
    insert into public.audit_logs (actor_id, actor_role, action, entity_type, entity_id, before_data, after_data)
    values (auth.uid(), v_role, 'item_price_changed', 'vendor_menu_item', new.id::text,
            jsonb_build_object('price', old.vendor_base_price, 'name', old.name, 'vendor_id', old.vendor_id),
            jsonb_build_object('price', new.vendor_base_price, 'name', new.name, 'vendor_id', new.vendor_id));
  end if;
  return new;
end $$;
drop trigger if exists vendor_menu_items_price_guard on public.vendor_menu_items;
create trigger vendor_menu_items_price_guard before update on public.vendor_menu_items for each row execute function public.vendor_item_price_guard();

-- Every change of a person's team, level, active state or role.
create or replace function public.profile_staff_audit() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if (new.staff_team, new.staff_level, new.staff_active, new.employee_id, new.role) is distinct from (old.staff_team, old.staff_level, old.staff_active, old.employee_id, old.role) then
    insert into public.audit_logs (actor_id, actor_role, action, entity_type, entity_id, before_data, after_data)
    values (auth.uid(), public.current_app_role(), 'staff_access_changed', 'profile', new.id::text,
            jsonb_build_object('team', old.staff_team, 'level', old.staff_level, 'active', old.staff_active, 'employee_id', old.employee_id, 'role', old.role),
            jsonb_build_object('team', new.staff_team, 'level', new.staff_level, 'active', new.staff_active, 'employee_id', new.employee_id, 'role', new.role));
  end if;
  return new;
end $$;
drop trigger if exists profiles_staff_audit on public.profiles;
create trigger profiles_staff_audit after update on public.profiles for each row execute function public.profile_staff_audit();

-- 8. Customer information (Customer Experience, unscoped staff and the Super Admin) ----------------------------------------------
select public.staff_save_policy('profiles', 'profiles_read');
drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles for select using (
  id = auth.uid() or public.staff_unscoped()
  or (public.staff_any() and (role <> 'customer' or public.staff_sees_customers()))
);

select public.staff_save_policy('customer_addresses', 'customer_addresses_self');
drop policy if exists customer_addresses_self on public.customer_addresses;
create policy customer_addresses_self on public.customer_addresses for all
  using (customer_id = auth.uid() or public.staff_sees_customers()) with check (customer_id = auth.uid() or public.staff_sees_customers());

select public.staff_save_policy('customer_preferences', 'customer_preferences_access');
drop policy if exists customer_preferences_access on public.customer_preferences;
create policy customer_preferences_access on public.customer_preferences for all
  using (customer_id = auth.uid() or public.staff_sees_customers()) with check (customer_id = auth.uid() or public.current_app_role() = 'admin');

-- Orders: direct reads only for Customer Experience and unscoped staff; Vendor Growth and Finance use the server's masked view.
select public.staff_save_policy('orders', 'orders_party_read');
select public.staff_save_policy('orders', 'orders_vendor_ops_update');
drop policy if exists orders_party_read on public.orders;
create policy orders_party_read on public.orders for select using (
  customer_id = auth.uid() or public.staff_direct_orders() or (public.owns_vendor(vendor_id) and public.order_is_paid_or_food_drop(id))
);
drop policy if exists orders_vendor_ops_update on public.orders;
create policy orders_vendor_ops_update on public.orders for update using (
  (public.staff_direct_orders() and public.staff_gate('orders', 'write')) or (public.owns_vendor(vendor_id) and public.order_is_paid_or_food_drop(id))
);
select public.staff_save_policy('order_items', 'order_items_party_read');
drop policy if exists order_items_party_read on public.order_items;
create policy order_items_party_read on public.order_items for select using (exists (
  select 1 from public.orders o where o.id = order_items.order_id
    and (o.customer_id = auth.uid() or public.owns_vendor(o.vendor_id) or public.staff_direct_orders())));

-- 9. Cancellations and support tickets ---------------------------------------------------------------------------------------------
select public.staff_save_policy('cancellation_requests', 'cancellations_party_read');
select public.staff_save_policy('cancellation_requests', 'cancellations_ops_update');
drop policy if exists cancellations_party_read on public.cancellation_requests;
create policy cancellations_party_read on public.cancellation_requests for select using (
  customer_id = auth.uid() or public.staff_gate('cancellations', 'read')
  or exists (select 1 from public.orders o where o.id = cancellation_requests.order_id and public.owns_vendor(o.vendor_id)));
drop policy if exists cancellations_ops_update on public.cancellation_requests;
create policy cancellations_ops_update on public.cancellation_requests for update using (public.staff_gate('cancellations', 'write'));

select public.staff_save_policy('support_tickets', 'tickets_scoped_read');
select public.staff_save_policy('support_tickets', 'tickets_ops_update');
drop policy if exists tickets_scoped_read on public.support_tickets;
create policy tickets_scoped_read on public.support_tickets for select using (
  created_by = auth.uid() or (vendor_id is not null and public.owns_vendor(vendor_id)) or public.staff_sees_ticket(creator_role::text, category, vendor_id));
drop policy if exists tickets_ops_update on public.support_tickets;
create policy tickets_ops_update on public.support_tickets for update using (public.staff_sees_ticket(creator_role::text, category, vendor_id));

select public.staff_save_policy('support_ticket_messages', 'ticket_messages_scoped_read');
select public.staff_save_policy('support_ticket_messages', 'ticket_messages_scoped_insert');
drop policy if exists ticket_messages_scoped_read on public.support_ticket_messages;
create policy ticket_messages_scoped_read on public.support_ticket_messages for select using (exists (
  select 1 from public.support_tickets t where t.id = support_ticket_messages.ticket_id
    and (t.created_by = auth.uid() or public.staff_sees_ticket(t.creator_role::text, t.category, t.vendor_id) or (t.vendor_id is not null and public.owns_vendor(t.vendor_id)))));
drop policy if exists ticket_messages_scoped_insert on public.support_ticket_messages;
create policy ticket_messages_scoped_insert on public.support_ticket_messages for insert with check (author_id = auth.uid() and exists (
  select 1 from public.support_tickets t where t.id = support_ticket_messages.ticket_id
    and (t.created_by = auth.uid() or public.staff_sees_ticket(t.creator_role::text, t.category, t.vendor_id) or (t.vendor_id is not null and public.owns_vendor(t.vendor_id)))));

-- 10. Vendor records and documents ----------------------------------------------------------------------------------------------
-- Vendors: any staff member can read vendor records (Finance and Customer Experience need them); changing them needs onboarding,
-- verification or store-and-radius access.
select public.staff_save_policy('vendors', 'vendors_customer_read');
select public.staff_save_policy('vendors', 'vendors_operations_insert');
select public.staff_save_policy('vendors', 'vendors_owner_draft_update');
drop policy if exists vendors_customer_read on public.vendors;
create policy vendors_customer_read on public.vendors for select using (
  (vendor_kind = 'subscription' and (
     (verification_status = 'verified' and operational_status = 'active' and marketplace_visible)
     or owner_id = auth.uid() or public.staff_any()))
  or (vendor_kind = 'p0_connect' and (
     public.current_app_role() = 'admin'
     or (public.current_app_role() = 'operations' and (public.p0_current_actor_can('create') or public.p0_current_actor_can('review') or public.p0_current_actor_can('cancel')
         or public.p0_current_actor_can('reactivate') or public.p0_current_actor_can('upgrade') or public.p0_current_actor_can('upload')))))
);
drop policy if exists vendors_operations_insert on public.vendors;
create policy vendors_operations_insert on public.vendors for insert with check (
  vendor_kind = 'subscription' and owner_id is not null and public.staff_gate('vendor_onboarding', 'write'));
drop policy if exists vendors_owner_draft_update on public.vendors;
create policy vendors_owner_draft_update on public.vendors for update
  using (vendor_kind = 'subscription' and (owner_id = auth.uid() or public.staff_gate('vendor_onboarding', 'write') or public.staff_gate('vendor_verification', 'write') or public.staff_gate('store_radius', 'write')))
  with check (vendor_kind = 'subscription' and (owner_id = auth.uid() or public.staff_gate('vendor_onboarding', 'write') or public.staff_gate('vendor_verification', 'write') or public.staff_gate('store_radius', 'write')));

-- Documents: bank documents are for Finance (and unscoped staff and the Super Admin) only; other documents need verification access.
select public.staff_save_policy('vendor_documents', 'documents_vendor_ops_read');
select public.staff_save_policy('vendor_documents', 'documents_ops_update');
drop policy if exists documents_vendor_ops_read on public.vendor_documents;
create policy documents_vendor_ops_read on public.vendor_documents for select using (
  public.owns_vendor(vendor_id)
  or (
    public.staff_gate('vendor_verification', 'read')
    and (document_type !~* '(bank|cheque|ifsc)' or public.staff_bank_access())
    and (
      exists (select 1 from public.vendors v where v.id = vendor_documents.vendor_id and v.vendor_kind = 'subscription')
      or public.current_app_role() = 'admin'
      or (public.current_app_role() = 'operations' and (public.p0_current_actor_can('review') or public.p0_current_actor_can('upload')))
    )
  )
);
drop policy if exists documents_ops_update on public.vendor_documents;
create policy documents_ops_update on public.vendor_documents for update
  using (exists (select 1 from public.vendors v where v.id = vendor_documents.vendor_id and (
    (v.vendor_kind = 'subscription' and (
        (document_type !~* '(bank|cheque|ifsc)' and public.staff_gate('vendor_verification', 'write'))
        or (document_type ~* '(bank|cheque|ifsc)' and public.staff_bank_access() and public.staff_any())))
    or (v.vendor_kind = 'p0_connect' and (public.current_app_role() = 'admin' or (public.current_app_role() = 'operations' and public.p0_current_actor_can('review')))))))
  with check (exists (select 1 from public.vendors v where v.id = vendor_documents.vendor_id and (
    (v.vendor_kind = 'subscription' and (
        (document_type !~* '(bank|cheque|ifsc)' and public.staff_gate('vendor_verification', 'write'))
        or (document_type ~* '(bank|cheque|ifsc)' and public.staff_bank_access() and public.staff_any())))
    or (v.vendor_kind = 'p0_connect' and (public.current_app_role() = 'admin' or (public.current_app_role() = 'operations' and public.p0_current_actor_can('review')))))));

-- 11. Every other table that lets 'operations' in: rewrite the rule to the module it belongs to; anything not listed is for the
--     Super Admin and unscoped staff only. ------------------------------------------------------------------------------------
create or replace function public.staff_module_of(p_table text) returns text language sql immutable as $$
  select case p_table
    when 'customer_requirements' then 'rfq_desk' when 'vendor_quotes' then 'rfq_desk' when 'vendor_quote_items' then 'rfq_desk'
    when 'rfq_vendor_invitations' then 'rfq_desk' when 'requirement_items' then 'rfq_desk' when 'requirement_pins' then 'rfq_desk'
    when 'customer_requirement_files' then 'rfq_desk'
    when 'posts' then 'stories_monitor' when 'post_comments' then 'stories_monitor' when 'post_reports' then 'stories_monitor'
    when 'customer_statuses' then 'stories_monitor' when 'food_shorts' then 'stories_monitor' when 'food_drops' then 'stories_monitor'
    when 'vendor_delivery_slots' then 'store_radius' when 'vendor_daily_service_settings' then 'store_radius' when 'vendor_outlets' then 'store_radius'
    when 'vendor_delivery_staff' then 'store_radius'
    when 'vendor_terms_acceptances' then 'vendor_verification' when 'vendor_signatures' then 'vendor_verification'
    when 'vendor_signature_uploads' then 'vendor_verification' when 'vendor_ai_credits' then 'vendor_onboarding'
    when 'vendor_ai_credit_ledger' then 'vendor_onboarding' when 'food_item_attributes' then 'item_pricing' when 'home_menu_days' then 'item_pricing'
    when 'delivery_assignments' then 'orders' when 'delivery_tracking_events' then 'orders' when 'third_party_delivery_requests' then 'orders'
    when 'product_schedules' then 'orders' when 'product_schedule_history' then 'orders' when 'food_drop_claims' then 'orders'
    else null end
$$;

do $$
declare r record; v_module text; v_pattern text := '(current_app_role\(\) = ANY \(ARRAY\[''operations''::app_role, ''admin''::app_role\]\))';
        v_read text; v_write text; v_name text;
begin
  for r in select * from pg_policies where schemaname = 'public'
             and tablename not in ('payments','payment_reversals','vendor_payouts','vendor_commercial_terms','vendor_item_markups','vendor_menu_items','audit_logs',
                                   'profiles','customer_addresses','customer_preferences','orders','order_items','cancellation_requests','support_tickets',
                                   'support_ticket_messages','vendors','vendor_documents','staff_access_matrix','staff_policy_backup')
             and (coalesce(qual, '') ~ 'current_app_role\(\) = ANY \(ARRAY\[''operations''::app_role, ''admin''::app_role\]\)'
                  or coalesce(with_check, '') ~ 'current_app_role\(\) = ANY \(ARRAY\[''operations''::app_role, ''admin''::app_role\]\)')
  loop
    v_module := public.staff_module_of(r.tablename);
    if v_module is null then v_read := 'public.staff_unscoped()'; v_write := 'public.staff_unscoped()';
    else v_read := format('public.staff_gate(%L, ''read'')', v_module); v_write := format('public.staff_gate(%L, ''write'')', v_module); end if;
    perform public.staff_save_policy(r.tablename, r.policyname);
    if r.cmd = 'SELECT' then
      execute format('alter policy %I on public.%I using (%s)', r.policyname, r.tablename, regexp_replace(r.qual, v_pattern, v_read, 'g'));
    elsif r.cmd = 'ALL' then
      -- split one "all" rule into read and write rules, so a read-only team cannot change anything
      execute format('drop policy %I on public.%I', r.policyname, r.tablename);
      execute format('create policy %I on public.%I for select using (%s)', r.policyname || '_read', r.tablename, regexp_replace(coalesce(r.qual, 'true'), v_pattern, v_read, 'g'));
      execute format('create policy %I on public.%I for insert with check (%s)', r.policyname || '_ins', r.tablename, regexp_replace(coalesce(r.with_check, r.qual, 'true'), v_pattern, v_write, 'g'));
      execute format('create policy %I on public.%I for update using (%s) with check (%s)', r.policyname || '_upd', r.tablename, regexp_replace(coalesce(r.qual, 'true'), v_pattern, v_write, 'g'), regexp_replace(coalesce(r.with_check, r.qual, 'true'), v_pattern, v_write, 'g'));
      execute format('create policy %I on public.%I for delete using (%s)', r.policyname || '_del', r.tablename, regexp_replace(coalesce(r.qual, 'true'), v_pattern, v_write, 'g'));
    elsif r.cmd = 'INSERT' then
      execute format('alter policy %I on public.%I with check (%s)', r.policyname, r.tablename, regexp_replace(r.with_check, v_pattern, v_write, 'g'));
    else -- UPDATE, DELETE
      if r.with_check is not null then
        execute format('alter policy %I on public.%I using (%s) with check (%s)', r.policyname, r.tablename, regexp_replace(coalesce(r.qual, 'true'), v_pattern, v_write, 'g'), regexp_replace(r.with_check, v_pattern, v_write, 'g'));
      else
        execute format('alter policy %I on public.%I using (%s)', r.policyname, r.tablename, regexp_replace(coalesce(r.qual, 'true'), v_pattern, v_write, 'g'));
      end if;
    end if;
  end loop;
end $$;

-- 12. Undo ---------------------------------------------------------------------------------------------------------------------------
-- select public.staff_access_rollback();   -- puts every policy this file changed back as it was (the new columns and functions stay).
create or replace function public.staff_access_rollback() returns integer
language plpgsql security definer set search_path = public as $$
declare r record; n integer := 0;
begin
  drop policy if exists reversals_staff_read on public.payment_reversals; drop policy if exists reversals_staff_write on public.payment_reversals;
  drop policy if exists reversals_staff_update on public.payment_reversals; drop policy if exists reversals_staff_delete on public.payment_reversals;
  drop policy if exists vendor_payouts_staff_read on public.vendor_payouts; drop policy if exists vendor_payouts_staff_insert on public.vendor_payouts;
  drop policy if exists vendor_payouts_staff_update on public.vendor_payouts; drop policy if exists vendor_payouts_staff_delete on public.vendor_payouts;
  drop policy if exists vendor_commercial_terms_staff_read on public.vendor_commercial_terms; drop policy if exists vendor_commercial_terms_staff_insert on public.vendor_commercial_terms;
  drop policy if exists vendor_commercial_terms_staff_update on public.vendor_commercial_terms; drop policy if exists vendor_commercial_terms_staff_delete on public.vendor_commercial_terms;
  drop policy if exists markup_staff_read on public.vendor_item_markups; drop policy if exists markup_staff_insert on public.vendor_item_markups;
  drop policy if exists markup_staff_update on public.vendor_item_markups; drop policy if exists markup_staff_delete on public.vendor_item_markups;
  drop policy if exists menu_staff_price_update on public.vendor_menu_items;
  for r in select * from public.staff_policy_backup order by id loop
    execute format('drop policy if exists %I on public.%I', r.policy_name, r.table_name);
    execute format('drop policy if exists %I on public.%I', r.policy_name || '_read', r.table_name);
    execute format('drop policy if exists %I on public.%I', r.policy_name || '_ins', r.table_name);
    execute format('drop policy if exists %I on public.%I', r.policy_name || '_upd', r.table_name);
    execute format('drop policy if exists %I on public.%I', r.policy_name || '_del', r.table_name);
    execute format('create policy %I on public.%I as permissive for %s to %s %s %s', r.policy_name, r.table_name, r.cmd, array_to_string(r.roles, ','),
      case when r.using_expr is not null then 'using (' || r.using_expr || ')' else '' end,
      case when r.check_expr is not null then 'with check (' || r.check_expr || ')' else '' end);
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.staff_access_rollback() from public, anon, authenticated;
