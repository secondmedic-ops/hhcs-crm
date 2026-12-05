-- GST is NOT charged on Manpower (user instruction, Dec 2026).
-- The 18% GST base becomes (subtotal - discount - manpower line total), floored at zero, so
-- manpower services carry no GST while every other category is taxed as before.
-- recalc_case() (latest in 20261103160000) and set_discount() (latest in 20261130120000) both
-- compute tax the same way; route both through case_gst() so they stay in step.

-- "Manpower" is the catalogue's default display group (src/lib/service-groups.js): everything that is
-- not diagnostics (lab/ecg/xray or a monitor name), not a doctor visit, and not equipment/beds/icu/consumables.
create or replace function is_manpower_service(p_category text, p_name text) returns boolean
language sql immutable set search_path = public as $$
  select coalesce(lower(p_category), '') not in
           ('lab', 'ecg', 'xray', 'diagnostics', 'visit', 'doctor_visit', 'equipment', 'beds', 'icu', 'consumables', 'equipment_hire')
    and coalesce(lower(p_name), '') !~ '(telemonitor|holter|abpm|sleep study|\yecg\y|x[- ]?ray)'
    and coalesce(lower(p_name), '') !~ '(doctor|physician|intensivist)';
$$;

create or replace function case_manpower_total(p_case uuid) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce(sum(line_total) filter (where not excluded and is_manpower_service(category, service_name)), 0)
  from case_items where case_id = p_case;
$$;

create or replace function case_gst(p_case uuid, p_subtotal numeric, p_discount numeric) returns numeric
language sql stable security definer set search_path = public as $$
  select round(greatest(coalesce(p_subtotal, 0) - coalesce(p_discount, 0) - case_manpower_total(p_case), 0) * 0.18, 2);
$$;

do $do$
declare d text;
begin
  select pg_get_functiondef('public.recalc_case(uuid)'::regprocedure) into d;
  if d like '%v_tax := round(v_taxable * 0.18, 2);%' then
    d := replace(d, 'v_tax := round(v_taxable * 0.18, 2);', 'v_tax := case_gst(p_case, v_sub, v_disc);');
    execute d;
  end if;

  select pg_get_functiondef('public.set_discount(uuid, numeric, text)'::regprocedure) into d;
  if d like '%v_tax := round(v_taxable * 0.18, 2);%' then
    d := replace(d, 'v_tax := round(v_taxable * 0.18, 2);', 'v_tax := case_gst(p_case, c.subtotal, v_disc);');
    execute d;
  end if;
end $do$;

revoke all on function is_manpower_service(text, text) from public;
revoke all on function case_manpower_total(uuid) from public;
revoke all on function case_gst(uuid, numeric, numeric) from public;
grant execute on function is_manpower_service(text, text) to caredesk_app;
grant execute on function case_manpower_total(uuid) to caredesk_app;
grant execute on function case_gst(uuid, numeric, numeric) to caredesk_app;

select public.track_changes();