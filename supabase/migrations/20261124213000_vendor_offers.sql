-- Multi-vendor quotation flow: Phase 2 vendor selling prices (vendor_offers)
-- Tracks what the patient pays through each vendor for each service, with effective dating,
-- zone restrictions, lead times, and audit logging.

create table if not exists vendor_offers (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  provider_id uuid not null references providers(id),
  service_id uuid not null references services(id),
  unit text not null,
  price numeric(10,2) not null check (price >= 0),
  tax_basis text check (tax_basis in ('incl_gst','excl_gst','no_gst')),
  variant text,
  lead_time_hours int check (lead_time_hours is null or lead_time_hours >= 0),
  zone_ids uuid[],
  note text,
  effective_from date not null,
  effective_to date,
  status text not null default 'active' check (status in ('active','paused','ended','replaced')),
  created_by uuid references profiles(id),
  created_at timestamptz not null default now(),
  replaced_at timestamptz,
  check (effective_to is null or effective_to > effective_from)
);

create index if not exists vendor_offers_lookup on vendor_offers(service_id, status, effective_from);
create index if not exists vendor_offers_provider on vendor_offers(provider_id, status);

-- No-overlap rule: two active/paused offers for the same provider, service, unit and variant never cover the same day
create or replace function trg_vendor_offer_overlap() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status in ('active', 'paused') and exists (
    select 1 from vendor_offers o
    where o.id <> new.id
      and o.status in ('active', 'paused')
      and o.provider_id = new.provider_id
      and o.service_id = new.service_id
      and lower(trim(o.unit)) = lower(trim(new.unit))
      and coalesce(lower(trim(o.variant)), '') = coalesce(lower(trim(new.variant)), '')
      and daterange(o.effective_from, o.effective_to) && daterange(new.effective_from, new.effective_to)) then
    raise exception 'Overlapping vendor offers for the same provider, service, unit and variant' using errcode = 'P0001';
  end if;
  return new;
end $$;

drop trigger if exists vendor_offer_overlap on vendor_offers;
create constraint trigger vendor_offer_overlap after insert or update on vendor_offers
  deferrable initially deferred for each row execute function trg_vendor_offer_overlap();

-- RLS: readable by staff and provider logins for their own provider_id; writable by supervisor / admin
alter table vendor_offers enable row level security;

drop policy if exists vendor_offers_read on vendor_offers;
create policy vendor_offers_read on vendor_offers for select using (
  workspace_id = me_ws()
  and (
    has_role('agent', 'telecaller', 'coordinator', 'supervisor', 'administrator', 'admin')
    or (has_role('provider') and provider_id = me_provider())
  )
);

drop policy if exists vendor_offers_write on vendor_offers;
create policy vendor_offers_write on vendor_offers for all using (
  workspace_id = me_ws()
  and has_role('coordinator', 'supervisor', 'administrator', 'admin')
) with check (
  workspace_id = me_ws()
  and has_role('coordinator', 'supervisor', 'administrator', 'admin')
);

revoke all on vendor_offers from public;
grant select, insert, update on vendor_offers to caredesk_app;

-- RPC: set or end a vendor selling offer
create or replace function set_vendor_offer(p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  v_id uuid;
  v_provider uuid := (p->>'provider_id')::uuid;
  v_service uuid := (p->>'service_id')::uuid;
  v_unit text;
  v_price numeric;
  v_tax_basis text := nullif(trim(p->>'tax_basis'), '');
  v_variant text := nullif(trim(p->>'variant'), '');
  v_lead_time int;
  v_zones uuid[];
  v_note text := nullif(trim(p->>'note'), '');
  v_from date;
  v_to date;
  v_status text := coalesce(nullif(trim(p->>'status'), ''), 'active');
  v_action text := coalesce(nullif(trim(p->>'action'), ''), 'set');
  v_existing vendor_offers;
  v_same vendor_offers;
  v_prev vendor_offers;
  v_next date;
  s services;
  pv providers;
begin
  if not has_role('coordinator', 'supervisor', 'administrator', 'admin') then
    raise exception 'Not allowed for your role';
  end if;

  if v_action = 'end' or p ? 'end_date' then
    v_id := (p->>'id')::uuid;
    if v_id is null then raise exception 'Offer id is required to end an offer'; end if;
    select * into v_existing from vendor_offers where id = v_id and workspace_id = v_ws for update;
    if v_existing.id is null then raise exception 'Offer not found'; end if;
    v_to := (p->>'end_date')::date;
    if v_to is null then v_to := ws_today(v_ws); end if;
    if v_to <= v_existing.effective_from then
      raise exception 'The end date must be after the start date (%)', v_existing.effective_from;
    end if;
    if v_existing.effective_to is not null and v_to >= v_existing.effective_to then
      raise exception 'The offer already ends on %', v_existing.effective_to;
    end if;
    update vendor_offers set effective_to = v_to, status = case when v_to <= ws_today(v_ws) then 'ended' else status end
    where id = v_id;

    insert into access_log (workspace_id, user_id, action, entity, entity_id, meta)
    values (v_ws, app_uid(), 'update', 'vendor_offer', v_id, jsonb_build_object('action', 'end', 'end_date', v_to));

    return v_id;
  end if;

  if v_service is null then raise exception 'Service is required'; end if;
  if v_provider is null then raise exception 'Provider is required'; end if;

  select * into s from services where id = v_service and workspace_id = v_ws;
  if s.id is null then raise exception 'Service not found'; end if;

  select * into pv from providers where id = v_provider and workspace_id = v_ws and active;
  if pv.id is null then raise exception 'Choose an active provider'; end if;

  v_unit := coalesce(nullif(trim(p->>'unit'), ''), s.unit);
  if v_unit is null then raise exception 'Unit is required'; end if;

  if (p->>'price') is null then raise exception 'Price is required'; end if;
  v_price := (p->>'price')::numeric;
  if v_price < 0 or v_price <> round(v_price, 2) or v_price > 9999999.99 then
    raise exception 'Enter a valid price of 0 or more, at most 2 decimals';
  end if;

  if v_tax_basis is not null and v_tax_basis not in ('incl_gst','excl_gst','no_gst') then
    raise exception 'Invalid GST basis';
  end if;

  if (p->>'effective_from') is null then raise exception 'Effective from date is required'; end if;
  v_from := (p->>'effective_from')::date;
  if v_from > ws_today(v_ws) + 366 then raise exception 'Effective date is more than a year ahead'; end if;

  if (p->>'lead_time_hours') is not null and (p->>'lead_time_hours') <> '' then
    v_lead_time := (p->>'lead_time_hours')::int;
  end if;

  if p ? 'zone_ids' and jsonb_typeof(p->'zone_ids') = 'array' then
    select array_agg(value::text::uuid) into v_zones
    from jsonb_array_elements_text(p->'zone_ids') where value is not null and value <> '';
  end if;

  -- End / replace previous versions
  select * into v_same from vendor_offers
  where provider_id = v_provider and service_id = v_service
    and lower(trim(unit)) = lower(trim(v_unit))
    and coalesce(lower(trim(variant)), '') = coalesce(lower(trim(v_variant)), '')
    and status in ('active', 'paused') and effective_from = v_from
  for update;

  select min(effective_from) into v_next from vendor_offers
  where provider_id = v_provider and service_id = v_service
    and lower(trim(unit)) = lower(trim(v_unit))
    and coalesce(lower(trim(variant)), '') = coalesce(lower(trim(v_variant)), '')
    and status in ('active', 'paused') and effective_from > v_from;

  if v_same.id is not null then
    v_to := v_same.effective_to;
    update vendor_offers set status = 'replaced', replaced_at = now() where id = v_same.id;
  else
    select * into v_prev from vendor_offers
    where provider_id = v_provider and service_id = v_service
      and lower(trim(unit)) = lower(trim(v_unit))
      and coalesce(lower(trim(variant)), '') = coalesce(lower(trim(v_variant)), '')
      and status in ('active', 'paused') and effective_from < v_from
      and (effective_to is null or effective_to > v_from)
    order by effective_from desc limit 1 for update;

    v_to := least(v_next, case when v_prev.id is not null then v_prev.effective_to end);
    if v_prev.id is not null then
      update vendor_offers set effective_to = v_from where id = v_prev.id;
    end if;
  end if;

  insert into vendor_offers (
    workspace_id, provider_id, service_id, unit, price, tax_basis, variant,
    lead_time_hours, zone_ids, note, effective_from, effective_to, status, created_by
  )
  values (
    v_ws, v_provider, v_service, v_unit, v_price, v_tax_basis, v_variant,
    v_lead_time, v_zones, v_note, v_from, v_to, v_status, app_uid()
  )
  returning id into v_id;

  insert into access_log (workspace_id, user_id, action, entity, entity_id, meta)
  values (v_ws, app_uid(), 'create', 'vendor_offer', v_id, jsonb_build_object(
    'provider_id', v_provider, 'service_id', v_service, 'price', v_price, 'unit', v_unit, 'effective_from', v_from
  ));

  return v_id;
end $$;

-- RPC: active vendor offers for a service on a given day (returns jsonb array)
create or replace function vendor_offers_for(
  p_service uuid,
  p_zone uuid default null,
  p_day date default null
)
returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', o.id,
        'workspace_id', o.workspace_id,
        'provider_id', o.provider_id,
        'provider_name', p.name,
        'provider_code', p.code,
        'service_id', o.service_id,
        'unit', o.unit,
        'price', o.price,
        'tax_basis', o.tax_basis,
        'variant', o.variant,
        'lead_time_hours', o.lead_time_hours,
        'zone_ids', o.zone_ids,
        'note', o.note,
        'effective_from', o.effective_from,
        'effective_to', o.effective_to,
        'status', o.status
      )
      order by o.price asc, o.created_at asc
    ),
    '[]'::jsonb
  )
  from vendor_offers o
  join providers p on p.id = o.provider_id and p.active
  where o.workspace_id = me_ws()
    and o.service_id = p_service
    and o.status = 'active'
    and o.effective_from <= coalesce(p_day, (now() at time zone 'Asia/Kolkata')::date)
    and (o.effective_to is null or o.effective_to > coalesce(p_day, (now() at time zone 'Asia/Kolkata')::date))
    and (p_zone is null or o.zone_ids is null or cardinality(o.zone_ids) = 0 or p_zone = any(o.zone_ids))
    and (not has_role('provider') or o.provider_id = me_provider());
$$;

revoke all on function set_vendor_offer(jsonb) from public;
grant execute on function set_vendor_offer(jsonb) to caredesk_app;

revoke all on function vendor_offers_for(uuid, uuid, date) from public;
grant execute on function vendor_offers_for(uuid, uuid, date) to caredesk_app;

select public.track_changes();
