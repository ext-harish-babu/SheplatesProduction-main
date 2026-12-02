-- V9_34: the rest of the "any operations user" rules, written in other forms, moved onto the same team rules as V9_33.
-- Run after V9_33. Safe to run again. Undo with: select public.staff_access_rollback();

do $$
declare
  r record; v_module text; v_read text; v_write text; v_q text; v_c text;
  f1 constant text := '(EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = auth.uid()) AND (p.role = ANY (ARRAY[''operations''::app_role, ''admin''::app_role])))))';
  f2 constant text := '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = auth.uid()) AND (profiles.role = ANY (ARRAY[''admin''::app_role, ''operations''::app_role])))))';
  f3 constant text := '(( SELECT profiles.role FROM profiles WHERE (profiles.id = auth.uid())) = ANY (ARRAY[''operations''::app_role, ''admin''::app_role]))';
  f4 constant text := '(current_app_role() = ANY (ARRAY[''admin''::app_role, ''operations''::app_role]))';
begin
  -- Rule text is read back differently under different search paths (auth.uid() or uid()); fix it so the matching below is exact.
  perform set_config('search_path', 'public, pg_catalog', true);
  for r in select * from pg_policies where schemaname = 'public'
             and tablename in ('home_menu_days','product_schedule_history','vendor_ai_credit_ledger','vendor_ai_credits','vendor_delivery_slots',
                               'vendor_signature_uploads','vendor_signatures','vendor_terms_acceptances')
             and (coalesce(qual, '') || coalesce(with_check, '')) like '%operations%' and (coalesce(qual, '') || coalesce(with_check, '')) not like '%staff_%'
  loop
    v_module := case r.tablename when 'home_menu_days' then 'item_pricing' when 'product_schedule_history' then 'orders'
                  when 'vendor_delivery_slots' then 'store_radius' when 'vendor_signature_uploads' then 'vendor_verification'
                  when 'vendor_signatures' then 'vendor_verification' when 'vendor_terms_acceptances' then 'vendor_verification' else null end;
    if v_module is null then v_read := 'public.staff_unscoped()'; v_write := 'public.staff_unscoped()';
    else v_read := format('public.staff_gate(%L, ''read'')', v_module); v_write := format('public.staff_gate(%L, ''write'')', v_module); end if;
    perform public.staff_save_policy(r.tablename, r.policyname);
    v_q := regexp_replace(coalesce(r.qual, ''), '\s+', ' ', 'g');
    v_c := regexp_replace(coalesce(r.with_check, ''), '\s+', ' ', 'g');
    if r.cmd = 'SELECT' then
      v_q := replace(replace(replace(replace(v_q, f1, v_read), f2, v_read), f3, v_read), f4, v_read);
      execute format('alter policy %I on public.%I using (%s)', r.policyname, r.tablename, v_q);
    elsif r.cmd = 'ALL' then
      v_c := case when v_c = '' then v_q else v_c end;
      execute format('drop policy %I on public.%I', r.policyname, r.tablename);
      execute format('create policy %I on public.%I for select using (%s)', r.policyname || '_read', r.tablename, replace(replace(replace(replace(v_q, f1, v_read), f2, v_read), f3, v_read), f4, v_read));
      execute format('create policy %I on public.%I for insert with check (%s)', r.policyname || '_ins', r.tablename, replace(replace(replace(replace(v_c, f1, v_write), f2, v_write), f3, v_write), f4, v_write));
      execute format('create policy %I on public.%I for update using (%s) with check (%s)', r.policyname || '_upd', r.tablename,
                     replace(replace(replace(replace(v_q, f1, v_write), f2, v_write), f3, v_write), f4, v_write), replace(replace(replace(replace(v_c, f1, v_write), f2, v_write), f3, v_write), f4, v_write));
      execute format('create policy %I on public.%I for delete using (%s)', r.policyname || '_del', r.tablename, replace(replace(replace(replace(v_q, f1, v_write), f2, v_write), f3, v_write), f4, v_write));
    elsif r.cmd = 'INSERT' then
      execute format('alter policy %I on public.%I with check (%s)', r.policyname, r.tablename, replace(replace(replace(replace(v_c, f1, v_write), f2, v_write), f3, v_write), f4, v_write));
    else
      v_q := replace(replace(replace(replace(v_q, f1, v_write), f2, v_write), f3, v_write), f4, v_write);
      if v_c <> '' then
        execute format('alter policy %I on public.%I using (%s) with check (%s)', r.policyname, r.tablename, v_q, replace(replace(replace(replace(v_c, f1, v_write), f2, v_write), f3, v_write), f4, v_write));
      else
        execute format('alter policy %I on public.%I using (%s)', r.policyname, r.tablename, v_q);
      end if;
    end if;
  end loop;
end $$;
