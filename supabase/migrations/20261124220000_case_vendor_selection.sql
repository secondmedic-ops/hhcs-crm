-- Multi-vendor quotation flow: Phase 3 - Vendor selection on case + quotation gate
-- Adds vendor columns to case_items, re-prices through vendor offers, captures costs,
-- provides case_vendor_matrix, and enforces quote gate in send_quote.

-- 1. Add vendor columns to case_items
alter table case_items add column if not exists vendor_offer_id uuid references vendor_offers(id);
alter table case_items add column if not exists vendor_id uuid references providers(id);
alter table case_items add column if not exists vendor_price numeric(12,2);
alter table case_items add column if not exists vendor_variant text;
alter table case_items add column if not exists vendor_chosen_at timestamptz;
alter table case_items add column if not exists vendor_chosen_by uuid references profiles(id);

create index if not exists idx_case_items_vendor_id on case_items(vendor_id);
create index if not exists idx_case_items_vendor_offer_id on case_items(vendor_offer_id);

-- 2. Update trg_item_price() to support vendor offers and price refresh
create or replace function trg_item_price() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  s record;
  c record;
  vo record;
  v_base_rental numeric;
  v_surcharge numeric;
begin
  select * into c from cases where id = new.case_id;
  if c.stage not in ('enquiry','pricing') and not is_service() and coalesce(current_setting('app.vendor_select', true), '') <> 'on' then
    raise exception 'Services can only be changed during Enquiry or Pricing';
  end if;

  if tg_op = 'INSERT' or new.service_id is distinct from old.service_id
     or new.vendor_offer_id is distinct from old.vendor_offer_id
     or new.vendor_id is distinct from old.vendor_id
     or current_setting('app.price_refresh', true) = 'on' then

    select * into s from services where id = new.service_id and workspace_id = c.workspace_id and active;
    if not found then raise exception 'Service is not on the approved rate card'; end if;

    if new.vendor_offer_id is not null then
      select * into vo from vendor_offers where id = new.vendor_offer_id and workspace_id = c.workspace_id;
      if not found then raise exception 'Vendor offer not found'; end if;
      new.unit_price := vo.price;
      new.price_tax_basis := vo.tax_basis;
      new.vendor_price := vo.price;
      new.vendor_id := vo.provider_id;
      new.vendor_variant := vo.variant;
    elsif (new.vendor_id is not null or (tg_op = 'UPDATE' and old.vendor_id is not null)) and current_setting('app.price_refresh', true) = 'on' then
      select * into vo from vendor_offers
      where workspace_id = c.workspace_id and provider_id = coalesce(new.vendor_id, old.vendor_id) and service_id = new.service_id
        and status = 'active'
        and ws_today(c.workspace_id) >= effective_from
        and (effective_to is null or ws_today(c.workspace_id) < effective_to)
        and (c.zone_id is null or zone_ids is null or c.zone_id = any(zone_ids))
        and (old.vendor_variant is null or variant is not distinct from old.vendor_variant)
      order by price asc limit 1;
      if found then
        new.vendor_offer_id := vo.id;
        new.unit_price := vo.price;
        new.price_tax_basis := vo.tax_basis;
        new.vendor_price := vo.price;
        new.vendor_id := vo.provider_id;
        new.vendor_variant := vo.variant;
      else
        -- Missing/expired offer: flag the line by setting vendor_offer_id to null so send_quote catches it
        new.vendor_offer_id := null;
        new.unit_price := coalesce(old.vendor_price, old.unit_price, s.price);
        new.price_tax_basis := coalesce(old.price_tax_basis, s.tax_basis);
      end if;
    else
      new.unit_price := s.price;
      new.price_tax_basis := s.tax_basis;
      new.vendor_price := null;
      new.vendor_id := null;
      new.vendor_offer_id := null;
      new.vendor_variant := null;
      new.vendor_chosen_at := null;
      new.vendor_chosen_by := null;
    end if;

    new.service_code := s.code; new.service_name := s.name; new.category := s.category;
    new.unit := coalesce(new.unit, s.unit); new.price_version := s.version; new.priced_at := now();
  else
    new.unit_price := old.unit_price; new.service_code := old.service_code; new.service_name := old.service_name;
    new.category := old.category; new.unit := old.unit; new.price_version := old.price_version;
    new.price_tax_basis := old.price_tax_basis; new.priced_at := old.priced_at;
    new.vendor_offer_id := old.vendor_offer_id; new.vendor_id := old.vendor_id;
    new.vendor_price := old.vendor_price; new.vendor_variant := old.vendor_variant;
    new.vendor_chosen_at := old.vendor_chosen_at; new.vendor_chosen_by := old.vendor_chosen_by;
  end if;

  new.staff_count := greatest(1, coalesce(new.staff_count, 1));

  if new.category in ('equipment','beds') and new.period_days is not null then
    if new.service_start_on is null then
      new.service_start_on := coalesce(c.requested_service_start_on, c.expected_discharge_on, ws_today(c.workspace_id));
    end if;
    new.qty := greatest(1, coalesce(new.staff_count * period_qty(new.unit, new.category, new.period_days, new.cover_per_day), 1));
    -- Rental: a monthly price covers 30 days (unless quoted by day)
    if unit_key(new.unit) = 'day' then
      v_base_rental := new.unit_price * new.qty;
    else
      v_base_rental := round((new.unit_price / 30.0) * new.period_days, 2) * new.staff_count;
    end if;
    if new.period_days < 30 then
      v_surcharge := round(v_base_rental * 0.15, 2);
    else
      v_surcharge := 0;
    end if;
    new.surcharge := v_surcharge;
    new.line_total := v_base_rental + v_surcharge;
  else
    new.surcharge := 0;
    if new.period_days is not null then
      if new.service_start_on is null then
        new.service_start_on := coalesce(c.requested_service_start_on, c.expected_discharge_on, ws_today(c.workspace_id));
      end if;
      new.qty := new.staff_count * period_qty(new.unit, new.category, new.period_days, new.cover_per_day);
      if new.qty is null then
        raise exception '% is not charged by time: enter a quantity instead of a service period', new.service_name;
      end if;
    else
      new.service_start_on := null;
      new.qty := coalesce(new.qty, new.staff_count, 1);
    end if;
    new.line_total := new.unit_price * new.qty;
  end if;
  return new;
end $$;

-- 3. Function choose_item_vendor
create or replace function choose_item_vendor(p_item uuid, p_offer uuid, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  i case_items;
  c cases;
  vo vendor_offers;
  pv providers;
  v_frozen boolean;
  v_today date;
  v_old_vendor uuid;
  v_old_price numeric;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  select * into i from case_items where id = p_item;
  if i.id is null or not can_see_case(i.case_id) then raise exception 'Item not found'; end if;
  if i.excluded then raise exception 'This item is dropped from the plan'; end if;

  select * into c from cases where id = i.case_id;
  v_frozen := c.stage not in ('enquiry','pricing') or c.signoff_at is not null;
  if v_frozen then
    if not has_role('supervisor') then raise exception 'Prices on this booking are agreed: only a supervisor can amend the vendor'; end if;
    if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason for amending the vendor'; end if;
  end if;

  select * into vo from vendor_offers where id = p_offer and workspace_id = c.workspace_id;
  if vo.id is null then raise exception 'Vendor offer not found'; end if;
  if vo.status <> 'active' then raise exception 'Vendor offer is no longer valid'; end if;

  v_today := ws_today(c.workspace_id);
  if vo.effective_from > v_today or (vo.effective_to is not null and vo.effective_to <= v_today) then
    raise exception 'Vendor offer is not valid today';
  end if;

  if vo.service_id <> i.service_id then raise exception 'Offer does not match the item service'; end if;
  if unit_key(vo.unit) <> unit_key(i.unit) then raise exception 'Offer unit does not match the item unit'; end if;

  if c.zone_id is not null and vo.zone_ids is not null and not (c.zone_id = any(vo.zone_ids)) then
    raise exception 'Vendor does not service this case zone';
  end if;

  select * into pv from providers where id = vo.provider_id and workspace_id = c.workspace_id;
  if not pv.active then raise exception 'Provider is inactive'; end if;

  v_old_vendor := i.vendor_id;
  v_old_price := i.unit_price;

  perform set_config('app.vendor_select', 'on', true);
  update case_items set
    vendor_offer_id = vo.id,
    vendor_id = vo.provider_id,
    vendor_price = vo.price,
    vendor_variant = vo.variant,
    vendor_chosen_at = now(),
    vendor_chosen_by = app_uid()
  where id = p_item;
  perform set_config('app.vendor_select', 'off', true);

  perform capture_item_cost(p_item, vo.provider_id, case when v_frozen then 'amendment' else 'selected' end, p_reason);

  update cases set quote_status = 'draft'
  where id = c.id and quote_status = 'approved'
    and discount_pct > (select coalesce(discount_band_pct, 10) from workspaces where id = c.workspace_id);

  insert into audit_log(workspace_id, table_name, record_id, action, changes, actor_id)
  values (
    c.workspace_id, 'case_items', p_item, 'choose_vendor',
    jsonb_build_object(
      'case_id', c.id,
      'old_vendor_id', v_old_vendor,
      'new_vendor_id', vo.provider_id,
      'old_price', v_old_price,
      'new_price', vo.price,
      'offer_id', vo.id,
      'variant', vo.variant,
      'reason', p_reason
    ),
    app_uid()
  );

  return (select to_jsonb(ci) from case_items ci where ci.id = p_item);
end $$;

-- 4. Function clear_item_vendor
create or replace function clear_item_vendor(p_item uuid, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  i case_items;
  c cases;
  v_frozen boolean;
  v_old_vendor uuid;
  v_old_price numeric;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  select * into i from case_items where id = p_item;
  if i.id is null or not can_see_case(i.case_id) then raise exception 'Item not found'; end if;
  if i.excluded then raise exception 'This item is dropped from the plan'; end if;

  select * into c from cases where id = i.case_id;
  v_frozen := c.stage not in ('enquiry','pricing') or c.signoff_at is not null;
  if v_frozen then
    if not has_role('supervisor') then raise exception 'Prices on this booking are agreed: only a supervisor can amend the vendor'; end if;
    if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason for amending the vendor'; end if;
  end if;

  v_old_vendor := i.vendor_id;
  v_old_price := i.unit_price;

  perform set_config('app.vendor_select', 'on', true);
  update case_items set
    vendor_offer_id = null,
    vendor_id = null,
    vendor_price = null,
    vendor_variant = null,
    vendor_chosen_at = null,
    vendor_chosen_by = null
  where id = p_item;
  perform set_config('app.vendor_select', 'off', true);

  perform capture_item_cost(p_item, null, case when v_frozen then 'amendment' else 'selected' end, p_reason);

  update cases set quote_status = 'draft'
  where id = c.id and quote_status = 'approved'
    and discount_pct > (select coalesce(discount_band_pct, 10) from workspaces where id = c.workspace_id);

  insert into audit_log(workspace_id, table_name, record_id, action, changes, actor_id)
  values (
    c.workspace_id, 'case_items', p_item, 'clear_vendor',
    jsonb_build_object(
      'case_id', c.id,
      'old_vendor_id', v_old_vendor,
      'old_price', v_old_price,
      'reason', p_reason
    ),
    app_uid()
  );

  return (select to_jsonb(ci) from case_items ci where ci.id = p_item);
end $$;

-- 5. Function case_vendor_matrix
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
begin
  if not can_see_case(p_case) or not is_ops() then raise exception 'Case not found'; end if;
  select * into c from cases where id = p_case;
  v_today := ws_today(c.workspace_id);

  with item_offers as (
    select
      ci.id as item_id,
      ci.service_id,
      ci.service_code,
      ci.service_name,
      ci.category,
      ci.qty,
      ci.unit,
      ci.staff_count,
      ci.period_days,
      ci.cover_per_day,
      ci.line_total as current_line_total,
      ci.unit_price as current_unit_price,
      ci.vendor_id as current_vendor_id,
      ci.vendor_offer_id as current_vendor_offer_id,
      ci.vendor_variant as current_vendor_variant,
      vo.id as offer_id,
      vo.provider_id,
      p.name as provider_name,
      p.code as provider_code,
      vo.variant,
      vo.price,
      vo.tax_basis,
      vo.lead_time_hours,
      (vo.id = ci.vendor_offer_id) as is_chosen,
      case
        when ci.category in ('equipment','beds') and ci.period_days is not null then
          (case when unit_key(vo.unit) = 'day' then vo.price * ci.qty
                else round((vo.price / 30.0) * ci.period_days, 2) * ci.staff_count end)
          + (case when ci.period_days < 30 then
               round((case when unit_key(vo.unit) = 'day' then vo.price * ci.qty
                           else round((vo.price / 30.0) * ci.period_days, 2) * ci.staff_count end) * 0.15, 2)
               else 0 end)
        else vo.price * ci.qty
      end as offer_line_total
    from case_items ci
    left join vendor_offers vo on vo.service_id = ci.service_id
      and vo.workspace_id = c.workspace_id
      and vo.status = 'active'
      and unit_key(vo.unit) = unit_key(ci.unit)
      and v_today >= vo.effective_from
      and (vo.effective_to is null or v_today < vo.effective_to)
      and (c.zone_id is null or vo.zone_ids is null or c.zone_id = any(vo.zone_ids))
    left join providers p on p.id = vo.provider_id and p.workspace_id = c.workspace_id and p.active
    where ci.case_id = p_case and not ci.excluded
  ),
  aggregated_lines as (
    select
      item_id,
      service_id,
      service_code,
      service_name,
      category,
      qty,
      unit,
      period_days,
      current_line_total,
      current_unit_price,
      current_vendor_id,
      current_vendor_offer_id,
      current_vendor_variant,
      min(offer_line_total) as cheapest_line_total,
      coalesce(
        jsonb_agg(
          jsonb_build_object(
            'offer_id', offer_id,
            'provider_id', provider_id,
            'provider_name', provider_name,
            'provider_code', provider_code,
            'variant', variant,
            'price', price,
            'unit', unit,
            'tax_basis', tax_basis,
            'lead_time_hours', lead_time_hours,
            'line_total', offer_line_total,
            'is_chosen', is_chosen
          ) order by offer_line_total asc, price asc
        ) filter (where offer_id is not null),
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
      ci.id as item_id,
      vo.provider_id,
      p.name as provider_name,
      p.code as provider_code,
      min(
        case
          when ci.category in ('equipment','beds') and ci.period_days is not null then
            (case when unit_key(vo.unit) = 'day' then vo.price * ci.qty
                  else round((vo.price / 30.0) * ci.period_days, 2) * ci.staff_count end)
            + (case when ci.period_days < 30 then
                 round((case when unit_key(vo.unit) = 'day' then vo.price * ci.qty
                             else round((vo.price / 30.0) * ci.period_days, 2) * ci.staff_count end) * 0.15, 2)
                 else 0 end)
          else vo.price * ci.qty
        end
      ) as line_total
    from case_items ci
    join vendor_offers vo on vo.service_id = ci.service_id
      and vo.workspace_id = c.workspace_id
      and vo.status = 'active'
      and unit_key(vo.unit) = unit_key(ci.unit)
      and v_today >= vo.effective_from
      and (vo.effective_to is null or v_today < vo.effective_to)
      and (c.zone_id is null or vo.zone_ids is null or c.zone_id = any(vo.zone_ids))
    join providers p on p.id = vo.provider_id and p.workspace_id = c.workspace_id and p.active
    where ci.case_id = p_case and not ci.excluded
    group by ci.id, vo.provider_id, p.name, p.code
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
        'package_total', package_total
      ) order by (lines_covered = v_line_count) desc, package_total asc
    ),
    '[]'::jsonb
  ) into v_packages
  from (
    select
      provider_id,
      provider_name,
      provider_code,
      count(distinct item_id) as lines_covered,
      sum(line_total) as package_total
    from prov_line_totals
    group by provider_id, provider_name, provider_code
  ) pkg;

  return jsonb_build_object(
    'lines', v_lines,
    'vendor_packages', v_packages,
    'cheapest_total', v_cheapest,
    'current_total', v_current,
    'all_chosen', coalesce(v_all_chosen, false) and v_line_count > 0,
    'line_count', v_line_count
  );
end $$;

-- 6. Update refresh_case_prices()
create or replace function refresh_case_prices(p_case uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c cases; v_old numeric; it record; v_n int := 0;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  if not can_see_case(p_case) then raise exception 'Case not found'; end if;
  select * into c from cases where id = p_case for update;
  if c.stage not in ('enquiry','pricing') or c.quote_status = 'sent' or c.signoff_at is not null then
    raise exception 'Prices can be refreshed only on a draft quote (Enquiry or Pricing, not sent, not signed off)';
  end if;
  if exists (select 1 from case_items i join services s on s.id = i.service_id where i.case_id = p_case and not s.active) then
    raise exception 'A service on this quote is no longer on the rate card: remove it first';
  end if;
  v_old := c.total;
  perform set_config('app.price_refresh', 'on', true);
  update case_items set qty = qty where case_id = p_case;
  perform set_config('app.price_refresh', 'off', true);
  for it in select i.id, coalesce(i.vendor_id, k.provider_id) as provider_id from case_items i left join case_item_costs k on k.case_item_id = i.id where i.case_id = p_case loop
    perform capture_item_cost(it.id, it.provider_id, 'refresh', null);
    v_n := v_n + 1;
  end loop;
  select * into c from cases where id = p_case;
  perform log_interaction(p_case, 'system', 'internal', 'Quote prices refreshed from the current rate card' ||
    case when v_old is distinct from c.total then ': total ' || v_old || ' → ' || c.total else ': no change in total' end, null);
  return jsonb_build_object('items', v_n, 'refreshed_lines', v_n, 'old_total', v_old, 'total', c.total, 'new_total', c.total, 'changed', v_old <> c.total);
end $$;

-- 7. Update send_quote() with multi-vendor quote gate
create or replace function send_quote(p_case uuid, p_template uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c record; t record; v_text text;
begin
  if not is_ops() and not is_service() then raise exception 'Not allowed for your role'; end if;
  select * into c from cases where id = p_case for update;
  select * into t from templates where id = p_template;
  if t.status <> 'approved' then raise exception 'Only approved templates can be sent'; end if;
  if c.stage <> 'pricing' then raise exception 'Move the case to Pricing first'; end if;
  if c.quote_status not in ('approved','sent') then raise exception 'Quote is %; approval needed before sending', c.quote_status; end if;

  -- Multi-vendor quotation gate: if active vendor offers exist in the workspace, every non-excluded line must have a vendor selected
  if exists (select 1 from vendor_offers where workspace_id = c.workspace_id and status = 'active') then
    if exists (select 1 from case_items where case_id = p_case and not excluded and vendor_id is null) then
      raise exception 'Choose a vendor for every service before sending the quotation';
    end if;

    -- Check if any chosen offer is missing or has expired
    if exists (select 1 from case_items where case_id = p_case and not excluded and vendor_offer_id is null) then
      raise exception 'A vendor offer on this quote has expired: choose a valid offer';
    end if;

    if exists (
      select 1 from case_items ci
      join vendor_offers vo on vo.id = ci.vendor_offer_id
      where ci.case_id = p_case and not ci.excluded
        and (vo.status <> 'active' or vo.effective_from > ws_today(c.workspace_id) or (vo.effective_to is not null and vo.effective_to <= ws_today(c.workspace_id)))
    ) then
      raise exception 'A vendor offer on this quote has expired: choose a valid offer';
    end if;
  end if;

  if c.subtotal <= 0 then raise exception 'Add services from the rate card first'; end if;

  v_text := render_template(p_template, p_case);
  perform rpc_on();
  update cases set quote_status = 'sent', quote_sent_at = now(), quote_template_id = p_template where id = p_case;
  insert into interactions(workspace_id, case_id, patient_id, channel, direction, actor_id, actor_label, summary, body, evidence, template_id)
  select c.workspace_id, c.id, c.patient_id, t.kind, 'outbound', app_uid(), coalesce(pr.agent_code, pr.full_name, 'System'),
         'Quote sent using approved template ' || t.code, v_text, 'Message copy', t.id
  from (select 1) x left join profiles pr on pr.id = app_uid();
  return jsonb_build_object('text', v_text, 'channel', t.kind, 'template', t.code, 'provider_template_name', t.provider_template_name);
end $$;

-- 8. Grants
grant execute on function choose_item_vendor(uuid, uuid, text) to caredesk_app;
grant execute on function clear_item_vendor(uuid, text) to caredesk_app;
grant execute on function case_vendor_matrix(uuid) to caredesk_app;
grant execute on function send_quote(uuid, uuid) to caredesk_app;
grant execute on function refresh_case_prices(uuid) to caredesk_app;

-- 9. Refresh change-tracking triggers
select public.track_changes();
