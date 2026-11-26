-- Migration: 20261126160000_nearby_vendors.sql
-- Ship 3: Provider service zones (provider_zones), pincode -> zone_id mapping on cases,
-- nearby-first vendor sorting and serves_area flag in case_vendor_matrix,
-- and coordinator-only override for out-of-zone vendor choice in choose_item_vendor.

-- =========================================================
-- 1. provider_zones(provider_id, zone_id) + RLS
-- =========================================================
create table if not exists provider_zones (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  provider_id  uuid not null references providers(id) on delete cascade,
  zone_id      uuid not null references zones(id) on delete cascade,
  created_at   timestamptz not null default now(),
  primary key (provider_id, zone_id)
);

create index if not exists idx_provider_zones_ws_zone on provider_zones(workspace_id, zone_id);

alter table provider_zones enable row level security;

drop policy if exists pz_read on provider_zones;
create policy pz_read on provider_zones for select
  using (workspace_id = me_ws());

drop policy if exists pz_insert on provider_zones;
create policy pz_insert on provider_zones for insert
  with check (workspace_id = me_ws() and has_role('admin', 'coordinator', 'supervisor'));

drop policy if exists pz_update on provider_zones;
create policy pz_update on provider_zones for update
  using (workspace_id = me_ws() and has_role('admin', 'coordinator', 'supervisor'))
  with check (workspace_id = me_ws() and has_role('admin', 'coordinator', 'supervisor'));

drop policy if exists pz_delete on provider_zones;
create policy pz_delete on provider_zones for delete
  using (workspace_id = me_ws() and has_role('admin', 'coordinator', 'supervisor'));

grant select, insert, update, delete on provider_zones to caredesk_app;

create or replace function trg_provider_zones_ws() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_pws uuid; v_zws uuid;
begin
  select workspace_id into v_pws from providers where id = new.provider_id;
  select workspace_id into v_zws from zones where id = new.zone_id;
  if v_pws is null or v_zws is null or v_pws is distinct from v_zws then
    raise exception 'Provider and zone must belong to the same workspace';
  end if;
  new.workspace_id := coalesce(new.workspace_id, v_pws);
  if new.workspace_id is distinct from v_pws then
    raise exception 'Workspace mismatch for provider zone';
  end if;
  return new;
end $$;

drop trigger if exists provider_zones_ws on provider_zones;
create trigger provider_zones_ws before insert or update on provider_zones
  for each row execute function trg_provider_zones_ws();

-- =========================================================
-- 2. Cases get zone_id automatically from pincode via zone_for_pincode
-- =========================================================
create or replace function zone_for_pincode(p_ws uuid, p_pin text) returns uuid
language sql stable set search_path = public as $$
  select id from zones
  where workspace_id = p_ws and active and nullif(trim(p_pin), '') = any(pincodes)
  order by name limit 1
$$;
grant execute on function zone_for_pincode(uuid, text) to caredesk_app;

create or replace function trg_cases_zone_from_pincode() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_pin text := nullif(trim(new.pincode), '');
begin
  if tg_op = 'INSERT' then
    if new.zone_id is null and v_pin is not null then
      new.zone_id := zone_for_pincode(new.workspace_id, v_pin);
    end if;
  elsif tg_op = 'UPDATE' then
    if new.pincode is distinct from old.pincode then
      new.zone_id := case when v_pin is not null then zone_for_pincode(new.workspace_id, v_pin) else null end;
    elsif new.zone_id is null and v_pin is not null then
      new.zone_id := zone_for_pincode(new.workspace_id, v_pin);
    end if;
  end if;
  return new;
end $$;

drop trigger if exists cases_zone_from_pincode on cases;
create trigger cases_zone_from_pincode before insert or update on cases
  for each row execute function trg_cases_zone_from_pincode();

update cases
set zone_id = zone_for_pincode(workspace_id, trim(pincode))
where zone_id is null and nullif(trim(pincode), '') is not null;

-- =========================================================
-- 3. provider_serves_case_zone helper & set_provider_zones RPC
-- =========================================================
create or replace function provider_serves_case_zone(
  p_ws uuid,
  p_provider uuid,
  p_zone uuid,
  p_offer_zones uuid[] default null
) returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when p_zone is null then true
    when p_offer_zones is not null and not (p_zone = any(p_offer_zones)) then false
    when exists (select 1 from provider_zones pz where pz.workspace_id = p_ws) then
      exists (select 1 from provider_zones pz where pz.workspace_id = p_ws and pz.provider_id = p_provider and pz.zone_id = p_zone)
    else true
  end
$$;
revoke all on function provider_serves_case_zone(uuid, uuid, uuid, uuid[]) from public;
grant execute on function provider_serves_case_zone(uuid, uuid, uuid, uuid[]) to caredesk_app;

create or replace function set_provider_zones(p_provider uuid, p_zone_ids uuid[]) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_ws uuid;
  v_prov providers;
  v_zones uuid[];
begin
  if not has_role('admin', 'coordinator', 'supervisor') then
    raise exception 'Only administrators, coordinators or supervisors can update provider zones';
  end if;

  select * into v_prov from providers where id = p_provider and workspace_id = me_ws();
  if not found then raise exception 'Provider not found'; end if;
  v_ws := v_prov.workspace_id;

  select coalesce(array_agg(distinct z.id), '{}'::uuid[]) into v_zones
  from zones z
  where z.workspace_id = v_ws and z.id = any(coalesce(p_zone_ids, '{}'::uuid[]));

  delete from provider_zones where workspace_id = v_ws and provider_id = p_provider;

  insert into provider_zones(workspace_id, provider_id, zone_id)
  select v_ws, p_provider, zid from unnest(v_zones) zid
  on conflict (provider_id, zone_id) do nothing;

  insert into audit_log(workspace_id, table_name, record_id, action, changes, actor_id)
  values (v_ws, 'provider_zones', p_provider, 'set_provider_zones',
          jsonb_build_object('provider_id', p_provider, 'zone_ids', v_zones), app_uid());

  return jsonb_build_object('provider_id', p_provider, 'zone_ids', v_zones);
end $$;
grant execute on function set_provider_zones(uuid, uuid[]) to caredesk_app;

-- =========================================================
-- 4. case_vendor_matrix: returns serves_area and lists nearby vendors first
-- =========================================================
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
        when vo.id is not null then provider_serves_case_zone(c.workspace_id, vo.provider_id, c.zone_id, vo.zone_ids)
        else false
      end as serves_area,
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
    left join providers p on p.id = vo.provider_id and p.workspace_id = c.workspace_id and p.active
    where ci.case_id = p_case and not ci.excluded
      and (vo.id is null or p.id is not null)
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
            'unit', unit,
            'tax_basis', tax_basis,
            'lead_time_hours', lead_time_hours,
            'line_total', offer_line_total,
            'is_chosen', is_chosen,
            'serves_area', serves_area
          ) order by serves_area desc, offer_line_total asc, price asc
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
      bool_or(provider_serves_case_zone(c.workspace_id, vo.provider_id, c.zone_id, vo.zone_ids)) as serves_area,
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
        'serves_area', pkg_serves_area,
        'package_total', package_total
      ) order by pkg_serves_area desc, (lines_covered = v_line_count) desc, package_total asc
    ),
    '[]'::jsonb
  ) into v_packages
  from (
    select
      provider_id,
      provider_name,
      provider_code,
      count(distinct item_id) as lines_covered,
      bool_and(serves_area) as pkg_serves_area,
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
    'line_count', v_line_count,
    'zone_id', c.zone_id,
    'zone_name', v_zone_name
  );
end $$;
grant execute on function case_vendor_matrix(uuid) to caredesk_app;

-- =========================================================
-- 5. choose_item_vendor: refuse outside-zone vendor unless caller is coordinator
-- =========================================================
create or replace function choose_item_vendor(p_item uuid, p_offer uuid, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  i case_items;
  c cases;
  vo vendor_offers;
  pv providers;
  v_frozen boolean;
  v_today date;
  v_serves boolean;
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

  select * into pv from providers where id = vo.provider_id and workspace_id = c.workspace_id;
  if not pv.active then raise exception 'Provider is inactive'; end if;

  v_serves := provider_serves_case_zone(c.workspace_id, vo.provider_id, c.zone_id, vo.zone_ids);
  if not v_serves and not has_role('coordinator') then
    raise exception 'Vendor does not service this case zone (coordinator approval required to assign outside-zone vendor)';
  end if;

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
      'serves_area', v_serves,
      'reason', p_reason
    ),
    app_uid()
  );

  return (select to_jsonb(ci) from case_items ci where ci.id = p_item);
end $$;
grant execute on function choose_item_vendor(uuid, uuid, text) to caredesk_app;

select public.track_changes();
