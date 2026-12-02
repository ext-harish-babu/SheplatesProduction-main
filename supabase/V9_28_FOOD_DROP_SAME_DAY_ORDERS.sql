-- Let a Food Drop order be placed for today.
--
-- A Food Drop is claimed and collected on the day it is made (12:00 PM to 6:00 PM IST), so the order that comes out of the
-- basket carries today's date and is a pick-up order. The date rule added in V9_15 ("the delivery date must be after today")
-- refused it, so buying a Food Drop failed at the last step with 'The delivery date must be after today'.
--
-- New rule, on insert and when the date itself is changed:
--   * a date in the past is always refused;
--   * today is accepted only for a pick-up order (this is how Food Drop orders are created);
--   * every delivery order still needs a date after today. The checkout and schedule code enforce the same rules and the
--     15-day window before they reach the database, so a normal order for today is still refused.
--
-- Additive and safe to re-run. Existing orders are not changed.

create or replace function public.enforce_order_date() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' or new.scheduled_date is distinct from old.scheduled_date then
    if new.scheduled_date is null or new.scheduled_date < current_date then
      raise exception 'The delivery date must be after today' using errcode = '23514';
    end if;
    if new.scheduled_date = current_date and coalesce(new.fulfilment_mode, '') <> 'self_pickup' then
      raise exception 'The delivery date must be after today' using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists orders_enforce_order_date on public.orders;
create trigger orders_enforce_order_date before insert or update of scheduled_date on public.orders
  for each row execute function public.enforce_order_date();
