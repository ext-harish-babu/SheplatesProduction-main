-- V9_30_GUEST_VENDOR_STORE_ACCESS.sql
-- Guest Vendor Store Access through QR Code.
-- A signed-out visitor who scans a vendor's QR code can see that one verified, active store and its active products and
-- Food Drops. Everything goes through one security definer function that returns only public-safe fields.
-- Anonymous visitors get NO direct access to the vendors, vendor_menu_items, vendor_item_markups, food_drops or
-- vendor_plans tables (a table-wide grant would let anyone read every column, including phone numbers and licence numbers).

-- Undo any earlier direct grants and policies for anonymous visitors.
revoke select on public.vendors from anon;
revoke select on public.vendor_menu_items from anon;
revoke select on public.vendor_item_markups from anon;
revoke select on public.food_drops from anon;
revoke select on public.vendor_plans from anon;
drop policy if exists vendors_guest_public_read on public.vendors;
drop policy if exists menu_items_guest_public_read on public.vendor_menu_items;
drop policy if exists markups_guest_public_read on public.vendor_item_markups;
drop policy if exists food_drops_guest_public_read on public.food_drops;
drop policy if exists plans_guest_public_read on public.vendor_plans;

-- Public-safe guest view of one store. Never returned: owner id, owner name, phone or WhatsApp numbers, bank details,
-- FSSAI number and expiry, plan id, GST mode, delivery fee overrides.
create or replace function public.get_guest_vendor_store(p_vendor_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  v_vendor record;
  v_items jsonb;
  v_drops jsonb;
begin
  select id, name, category, description, logo_url, banner_url, locality, address,
         latitude, longitude, service_radius_km, delivery_enabled, pickup_enabled,
         store_open_today, verification_status, operational_status
  into v_vendor
  from public.vendors
  where id = p_vendor_id
    and vendor_kind = 'subscription'
    and verification_status = 'verified'
    and operational_status = 'active'
    and marketplace_visible = true;

  if not found then
    return null;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', i.id,
    'vendor_id', i.vendor_id,
    'name', i.name,
    'category', i.category,
    'description', i.description,
    'unit', i.unit,
    'customer_price', round(i.vendor_base_price * (1 + coalesce(m.markup_percent, 0) / 100), 2),
    'stock_quantity', i.stock_quantity,
    'quantity_step', i.quantity_step,
    'image_url', i.image_url,
    'calories_per_unit', i.calories_per_unit,
    'protein_g', i.protein_g,
    'carbs_g', i.carbs_g,
    'fat_g', i.fat_g,
    'fibre_g', i.fibre_g,
    'dietary_tags', i.dietary_tags,
    'pack_amount', i.pack_amount,
    'pack_measure', i.pack_measure,
    'active', i.active
  )), '[]'::jsonb)
  into v_items
  from public.vendor_menu_items i
  left join public.vendor_item_markups m on m.menu_item_id = i.id
  where i.vendor_id = p_vendor_id and i.active = true;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', d.id,
    'vendor_id', d.vendor_id,
    'product_id', d.product_id,
    'title', d.title,
    'original_price', d.original_price,
    'drop_price', d.drop_price,
    'remaining_quantity', d.remaining_quantity,
    'starts_at', d.starts_at,
    'ends_at', d.ends_at,
    'status', d.status
  )), '[]'::jsonb)
  into v_drops
  from public.food_drops d
  where d.vendor_id = p_vendor_id and d.status in ('active', 'live', 'scheduled');

  return jsonb_build_object('vendor', to_jsonb(v_vendor), 'items', v_items, 'food_drops', v_drops);
end;
$$;

revoke all on function public.get_guest_vendor_store(uuid) from public;
grant execute on function public.get_guest_vendor_store(uuid) to anon, authenticated;
