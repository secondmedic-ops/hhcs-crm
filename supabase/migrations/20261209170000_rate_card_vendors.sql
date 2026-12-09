-- Vendor choice from every vendor that has a buying rate (decision of 9 Dec 2026):
-- * The comparison lists every active vendor with a buying rate (provider_rates) in force for the service and unit, not
--   only vendors with a selling offer (vendor_offers). The patient is quoted the Hinduja rate-card price (services.price);
--   the vendor's buying rate stays hidden and is SecondMedic's cost, so the margin is the difference. A case no longer
--   needs the Dispatcher when a vendor with a buying rate exists.
-- * Choosing such a vendor (choose_item_rate_vendor) records a selling offer at the rate-card price for that vendor and
--   chooses it, so routing, cost capture and the quote work as for any offer.
-- * The agent, the coordinator and the supervisor choose the vendor during Enquiry / Pricing (the Dispatcher too);
--   after the price is agreed only a supervisor amends, with a reason (unchanged).
-- * A vendor whose areas are not set is not treated as outside the case's area (it was refused everywhere).

-- 1. area: no areas set for the vendor = not restricted
create or replace function provider_serves_case_zone(p_ws uuid, p_provider uuid, p_zone uuid, p_offer_zones uuid[] default null)
returns boolean language sql stable security definer set search_path = public as $$
  select case
    when p_zone is null then true
    when p_offer_zones is not null and not (p_zone = any(p_offer_zones)) then false
    when exists (select 1 from provider_zones pz where pz.workspace_id = p_ws and pz.provider_id = p_provider) then
      exists (select 1 from provider_zones pz where pz.workspace_id = p_ws and pz.provider_id = p_provider and pz.zone_id = p_zone)
    else true
  end
$$;

-- 2. comparison: vendor offers plus vendors with only a buying rate (at the rate-card price)
-- candidates for a case's services: selling offers in force, and vendors with a buying rate in force but no offer
create or replace function vendor_candidates(p_case uuid, p_ws uuid, p_today date)
returns table (offer_id uuid, service_id uuid, unit text, provider_id uuid, variant text, price numeric, tax_basis text,
               lead_time_hours int, zone_ids uuid[], rate_card boolean)
language sql stable security definer set search_path = public as $$
  select vo.id, vo.service_id, vo.unit, vo.provider_id, vo.variant, vo.price, vo.tax_basis::text, vo.lead_time_hours, vo.zone_ids, false
  from vendor_offers vo
  join providers p on p.id = vo.provider_id and p.workspace_id = p_ws and p.active
  where vo.workspace_id = p_ws and vo.status = 'active'
    and p_today >= vo.effective_from and (vo.effective_to is null or p_today < vo.effective_to)
    and vo.service_id in (select ci.service_id from case_items ci where ci.case_id = p_case and not ci.excluded)
  union all
  select null, pr.service_id, pr.unit, pr.provider_id, 'Standard', s.price, s.tax_basis::text, null, null, true
  from provider_rates pr
  join services s on s.id = pr.service_id
  join providers p on p.id = pr.provider_id and p.workspace_id = p_ws and p.active
  where pr.workspace_id = p_ws and pr.status = 'valid'
    and pr.effective_from <= p_today and (pr.effective_to is null or p_today < pr.effective_to)
    and coalesce(s.price, 0) > 0
    and pr.service_id in (select ci.service_id from case_items ci where ci.case_id = p_case and not ci.excluded)
    and not exists (select 1 from vendor_offers vo where vo.workspace_id = p_ws and vo.provider_id = pr.provider_id
      and vo.service_id = pr.service_id and unit_key(vo.unit) = unit_key(pr.unit) and vo.status = 'active'
      and p_today >= vo.effective_from and (vo.effective_to is null or p_today < vo.effective_to))
$$;
revoke all on function vendor_candidates(uuid, uuid, date) from public;

create or replace function case_vendor_matrix(p_case uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  c cases;
  v_today date;
  v_lines jsonb := '[]'::jsonb;
  v_packages jsonb := '[]'::jsonb;
  v_cheapest numeric := 0;
  v_current numeric := 0;
  v_all_chosen boolean := true;
  v_line_count int := 0;
  v_zone_name text;
begin
  if not can_see_case(p_case) or not is_ops() then raise exception 'Case not found'; end if;
  select * into c from cases where id = p_case;
  v_today := ws_today(c.workspace_id);
  if c.zone_id is not null then
    select name into v_zone_name from zones where id = c.zone_id;
  end if;

  with item_offers as (
    select
      ci.id as item_id, ci.service_id, ci.service_code, ci.service_name, ci.category, ci.qty, ci.unit, ci.staff_count,
      ci.period_days, ci.cover_per_day,
      ci.line_total as current_line_total, ci.unit_price as current_unit_price,
      ci.vendor_id as current_vendor_id, ci.vendor_offer_id as current_vendor_offer_id, ci.vendor_variant as current_vendor_variant,
      o.offer_id, o.provider_id, p.name as provider_name, p.code as provider_code, o.variant, o.price, o.unit as offer_unit,
      o.tax_basis, o.lead_time_hours, coalesce(o.rate_card, false) as rate_card,
      (o.offer_id is not null and o.offer_id = ci.vendor_offer_id) as is_chosen,
      case when o.provider_id is not null then provider_serves_case_zone(c.workspace_id, o.provider_id, c.zone_id, o.zone_ids) else false end as serves_area,
      (o.provider_id is not null and exists (select 1 from provider_zones pz where pz.workspace_id = c.workspace_id and pz.provider_id = o.provider_id)) as area_set,
      case
        when ci.category in ('equipment','beds') and ci.period_days is not null then
          (case when unit_key(o.unit) = 'day' then o.price * ci.qty
                else round((o.price / 30.0) * ci.period_days, 2) * ci.staff_count end)
          + (case when ci.period_days < 30 then
               round((case when unit_key(o.unit) = 'day' then o.price * ci.qty
                           else round((o.price / 30.0) * ci.period_days, 2) * ci.staff_count end) * 0.15, 2)
               else 0 end)
        else o.price * ci.qty
      end as offer_line_total
    from case_items ci
    left join vendor_candidates(p_case, c.workspace_id, v_today) o on o.service_id = ci.service_id and unit_key(o.unit) = unit_key(ci.unit)
    left join providers p on p.id = o.provider_id
    where ci.case_id = p_case and not ci.excluded
  ),
  aggregated_lines as (
    select
      item_id, service_id, service_code, service_name, category, qty, unit, period_days,
      current_line_total, current_unit_price, current_vendor_id, current_vendor_offer_id, current_vendor_variant,
      coalesce(min(offer_line_total) filter (where serves_area), min(offer_line_total)) as cheapest_line_total,
      coalesce(
        jsonb_agg(
          jsonb_build_object(
            'offer_id', offer_id,
            'provider_id', provider_id,
            'provider_name', provider_name,
            'provider_code', provider_code,
            'variant', variant,
            'price', price,
            'unit', offer_unit,
            'tax_basis', tax_basis,
            'lead_time_hours', lead_time_hours,
            'line_total', offer_line_total,
            'is_chosen', is_chosen,
            'serves_area', serves_area,
            'area_set', area_set,
            'rate_card', rate_card
          ) order by serves_area desc, offer_line_total asc, price asc, provider_name
        ) filter (where provider_id is not null),
        '[]'::jsonb
      ) as offers
    from item_offers
    group by item_id, service_id, service_code, service_name, category, qty, unit, period_days,
             current_line_total, current_unit_price, current_vendor_id, current_vendor_offer_id, current_vendor_variant
  )
  select
    coalesce(jsonb_agg(to_jsonb(al) order by service_name), '[]'::jsonb),
    coalesce(sum(cheapest_line_total), 0),
    coalesce(sum(current_line_total), 0),
    bool_and(current_vendor_id is not null),
    count(*)
  into v_lines, v_cheapest, v_current, v_all_chosen, v_line_count
  from aggregated_lines al;

  with prov_line_totals as (
    select
      ci.id as item_id, o.provider_id, p.name as provider_name, p.code as provider_code,
      bool_or(provider_serves_case_zone(c.workspace_id, o.provider_id, c.zone_id, o.zone_ids)) as serves_area,
      min(
        case
          when ci.category in ('equipment','beds') and ci.period_days is not null then
            (case when unit_key(o.unit) = 'day' then o.price * ci.qty
                  else round((o.price / 30.0) * ci.period_days, 2) * ci.staff_count end)
            + (case when ci.period_days < 30 then
                 round((case when unit_key(o.unit) = 'day' then o.price * ci.qty
                             else round((o.price / 30.0) * ci.period_days, 2) * ci.staff_count end) * 0.15, 2)
                 else 0 end)
          else o.price * ci.qty
        end
      ) as line_total
    from case_items ci
    join vendor_candidates(p_case, c.workspace_id, v_today) o on o.service_id = ci.service_id and unit_key(o.unit) = unit_key(ci.unit)
    join providers p on p.id = o.provider_id
    where ci.case_id = p_case and not ci.excluded
    group by ci.id, o.provider_id, p.name, p.code
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'provider_id', provider_id,
        'provider_name', provider_name,
        'provider_code', provider_code,
        'lines_covered', lines_covered,
        'total_lines', v_line_count,
        'can_supply_all', lines_covered = v_line_count,
        'serves_area', pkg_serves_area,
        'package_total', package_total
      ) order by pkg_serves_area desc, (lines_covered = v_line_count) desc, package_total asc
    ),
    '[]'::jsonb
  ) into v_packages
  from (
    select provider_id, provider_name, provider_code, count(distinct item_id) as lines_covered,
           bool_and(serves_area) as pkg_serves_area, sum(line_total) as package_total
    from prov_line_totals
    group by provider_id, provider_name, provider_code
  ) pkg;

  return jsonb_build_object(
    'lines', v_lines,
    'vendor_packages', v_packages,
    'cheapest_total', v_cheapest,
    'current_total', v_current,
    'all_chosen', coalesce(v_all_chosen, false) and v_line_count > 0,
    'line_count', v_line_count,
    'zone_id', c.zone_id,
    'zone_name', v_zone_name
  );
end $$;
revoke all on function case_vendor_matrix(uuid) from public;
grant execute on function case_vendor_matrix(uuid) to caredesk_app;

-- 3. who chooses: agent, coordinator, supervisor (and Dispatcher). Patched on one line each.
do $$
declare d text := pg_get_functiondef('public.choose_item_vendor(uuid,uuid,text)'::regprocedure);
  pat text := 'if not has_role(''agent'',''dispatcher'') and not (has_role(''supervisor'')';
  rep text := 'if not has_role(''agent'',''dispatcher'',''coordinator'',''supervisor'') and not (has_role(''supervisor'')';
  msg text := 'raise exception ''Only the agent can assign a vendor''';
begin
  if position(rep in d) > 0 then return; end if;
  if (length(d) - length(replace(d, pat, ''))) / length(pat) <> 1 then
    raise exception 'rate_card_vendors: role line not found in choose_item_vendor';
  end if;
  d := replace(d, pat, rep);
  d := replace(d, msg, 'raise exception ''Only the agent, coordinator or supervisor can choose a vendor''');
  execute d;
end $$;

do $$
declare d text := pg_get_functiondef('public.clear_item_vendor(uuid,text)'::regprocedure);
  pat text := 'if not has_role(''agent'',''dispatcher'',''supervisor'') then raise exception ''Only the agent selects vendors''; end if;';
begin
  if position('''coordinator''' in d) > 0 then return; end if;
  if (length(d) - length(replace(d, pat, ''))) / length(pat) <> 1 then
    raise exception 'rate_card_vendors: role line not found in clear_item_vendor';
  end if;
  execute replace(d, pat, 'if not has_role(''agent'',''dispatcher'',''coordinator'',''supervisor'') then raise exception ''Only the agent, coordinator or supervisor can change the vendor''; end if;');
end $$;

-- 4. choose a vendor that has a buying rate but no selling offer: offer at the rate-card price, then choose it
create or replace function choose_item_rate_vendor(p_item uuid, p_provider uuid, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  i case_items;
  c cases;
  s services;
  v_today date;
  v_existing vendor_offers;
  v_next date;
  v_to date;
  v_offer uuid;
begin
  if not has_role('agent', 'dispatcher', 'coordinator', 'supervisor') then
    raise exception 'Only the agent, coordinator or supervisor can choose a vendor';
  end if;
  select * into i from case_items where id = p_item;
  if i.id is null or not can_see_case(i.case_id) then raise exception 'Item not found'; end if;
  select * into c from cases where id = i.case_id;
  select * into s from services where id = i.service_id;
  if coalesce(s.price, 0) <= 0 then raise exception 'This service has no rate-card price to quote'; end if;
  if not exists (select 1 from providers p where p.id = p_provider and p.workspace_id = c.workspace_id and p.active) then
    raise exception 'Provider not found or inactive';
  end if;
  v_today := ws_today(c.workspace_id);
  if not exists (select 1 from provider_rates pr where pr.workspace_id = c.workspace_id and pr.provider_id = p_provider
      and pr.service_id = i.service_id and unit_key(pr.unit) = unit_key(i.unit) and pr.status = 'valid'
      and pr.effective_from <= v_today and (pr.effective_to is null or v_today < pr.effective_to)) then
    raise exception 'This vendor has no rate for this service';
  end if;

  -- reuse the vendor's offer at today's rate-card price, else end or replace the one in force and add one
  select * into v_existing from vendor_offers
  where workspace_id = c.workspace_id and provider_id = p_provider and service_id = i.service_id
    and unit_key(unit) = unit_key(i.unit) and coalesce(lower(trim(variant)), '') = 'standard'
    and status = 'active' and effective_from <= v_today and (effective_to is null or effective_to > v_today)
  order by effective_from desc limit 1 for update;

  if v_existing.id is not null and v_existing.price = round(s.price, 2) then
    v_offer := v_existing.id;
  else
    select min(effective_from) into v_next from vendor_offers
    where workspace_id = c.workspace_id and provider_id = p_provider and service_id = i.service_id
      and unit_key(unit) = unit_key(i.unit) and coalesce(lower(trim(variant)), '') = 'standard'
      and status in ('active', 'paused') and effective_from > v_today;
    if v_existing.id is not null then
      if v_existing.effective_from = v_today then
        v_to := v_existing.effective_to;
        update vendor_offers set status = 'replaced', replaced_at = now() where id = v_existing.id;
      else
        v_to := least(v_next, v_existing.effective_to);
        update vendor_offers set effective_to = v_today where id = v_existing.id;
      end if;
    else
      v_to := v_next;
    end if;
    insert into vendor_offers (workspace_id, provider_id, service_id, unit, price, tax_basis, variant, effective_from, effective_to, status, note, created_by)
    values (c.workspace_id, p_provider, i.service_id, i.unit, round(s.price, 2), s.tax_basis, 'Standard', v_today, v_to, 'active',
            'Hinduja rate-card price; vendor buying rate on file', app_uid())
    returning id into v_offer;
  end if;

  return choose_item_vendor(p_item, v_offer, p_reason);
end $$;
revoke all on function choose_item_rate_vendor(uuid, uuid, text) from public;
grant execute on function choose_item_rate_vendor(uuid, uuid, text) to caredesk_app;
