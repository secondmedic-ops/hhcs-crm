-- Allow dispatcher to add/archive/restore vendors and manage vendor prices (Dec 2026)

create or replace function admin_add_vendor(p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  v_id uuid;
  v_code text := upper(trim(p->>'code'));
  v_name text := trim(p->>'name');
  v_phone text := nullif(trim(p->>'contact_phone'), '');
  v_categories text[];
  v_zones uuid[];
begin
  if not has_role('administrator', 'dispatcher') then
    raise exception 'Only an administrator or dispatcher can add a vendor';
  end if;
  if v_ws is null then raise exception 'Not allowed'; end if;
  if v_code is null or v_code !~ '^[A-Z0-9_-]+$' then
    raise exception 'Vendor code must be uppercase letters, numbers, hyphens or underscores, without spaces';
  end if;
  if v_name is null or length(v_name) < 2 then
    raise exception 'Vendor name is required';
  end if;
  if exists (select 1 from providers where workspace_id = v_ws and code = v_code) then
    raise exception 'Vendor code % already exists in this workspace', v_code;
  end if;

  if p ? 'categories' and jsonb_typeof(p->'categories') = 'array' then
    select array_agg(value::text) into v_categories
    from jsonb_array_elements_text(p->'categories') where value is not null and value <> '';
  end if;

  insert into providers (workspace_id, code, name, categories, contact_phone, active)
  values (v_ws, v_code, v_name, coalesce(v_categories, '{}'), v_phone, true)
  returning id into v_id;

  if p ? 'zone_ids' and jsonb_typeof(p->'zone_ids') = 'array' then
    select array_agg(value::text::uuid) into v_zones
    from jsonb_array_elements_text(p->'zone_ids') where value is not null and value <> '';
    if v_zones is not null then
      perform set_provider_zones(v_id, v_zones);
    end if;
  end if;

  insert into access_log (workspace_id, user_id, action, entity, entity_id, meta)
  values (v_ws, app_uid(), 'create', 'provider', v_id, jsonb_build_object('code', v_code, 'name', v_name));

  return v_id;
end $$;

-- archive_vendor: allow dispatcher
create or replace function archive_vendor(p_provider uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  pv providers;
  v_open_cases text[];
  v_open_ref text[];
  v_staff_ids uuid[];
  v_today date := ws_today(v_ws);
begin
  if not has_role('administrator', 'dispatcher') then
    raise exception 'Only an administrator or dispatcher can archive a vendor';
  end if;
  select * into pv from providers where id = p_provider and workspace_id = v_ws for update;
  if pv.id is null then raise exception 'Vendor not found'; end if;
  if not pv.active then raise exception 'Vendor is already archived'; end if;
  if nullif(trim(p_reason), '') is null then raise exception 'Reason is required to archive a vendor'; end if;

  select array_agg(distinct c.case_no) into v_open_cases
  from case_items ci
  join cases c on c.id = ci.case_id
  where ci.vendor_id = p_provider and c.stage not in ('closed', 'cancelled');

  select array_agg(distinct c.case_no) into v_open_ref
  from case_referrals cr
  join cases c on c.id = cr.case_id
  where cr.provider_id = p_provider and cr.status not in ('completed', 'cancelled') and c.stage not in ('closed', 'cancelled');

  if v_open_cases is not null or v_open_ref is not null then
    raise exception 'Cannot archive vendor %: open case(s) found (%) - reassign these first', pv.code, array_to_string(coalesce(v_open_cases, '{}') || coalesce(v_open_ref, '{}'), ', ');
  end if;

  select array_agg(id) into v_staff_ids
  from profiles
  where provider_id = p_provider and active and workspace_id = v_ws;

  if v_staff_ids is not null then
    update profiles set active = false where id = any(v_staff_ids);
  end if;

  update vendor_offers set status = 'ended', effective_to = v_today
  where provider_id = p_provider and status = 'active' and effective_from <= v_today and (effective_to is null or effective_to > v_today);

  if to_regclass('public.provider_rates') is not null then
    execute format('update provider_rates set effective_to = %L where provider_id = %L and effective_from <= %L and (effective_to is null or effective_to > %L)', v_today, p_provider, v_today, v_today);
  end if;

  update providers set
    active = false,
    archived_at = now(),
    archived_by = app_uid(),
    archive_reason = trim(p_reason),
    deactivated_staff_ids = v_staff_ids
  where id = p_provider;

  insert into access_log (workspace_id, user_id, action, entity, entity_id, meta)
  values (v_ws, app_uid(), 'archive', 'provider', p_provider, jsonb_build_object('code', pv.code, 'reason', p_reason, 'deactivated_staff', v_staff_ids));

  return jsonb_build_object('ok', true, 'deactivated_staff_count', coalesce(cardinality(v_staff_ids), 0));
end $$;

-- restore_vendor: allow dispatcher
create or replace function restore_vendor(p_provider uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  pv providers;
  v_staff_ids uuid[];
begin
  if not has_role('administrator', 'dispatcher') then
    raise exception 'Only an administrator or dispatcher can restore a vendor';
  end if;
  select * into pv from providers where id = p_provider and workspace_id = v_ws for update;
  if pv.id is null then raise exception 'Vendor not found'; end if;
  if pv.active then raise exception 'Vendor is already active'; end if;

  v_staff_ids := pv.deactivated_staff_ids;

  if v_staff_ids is not null and cardinality(v_staff_ids) > 0 then
    update profiles set active = true where id = any(v_staff_ids) and workspace_id = v_ws;
  end if;

  update providers set
    active = true,
    archived_at = null,
    archived_by = null,
    archive_reason = null,
    deactivated_staff_ids = null
  where id = p_provider;

  insert into access_log (workspace_id, user_id, action, entity, entity_id, meta)
  values (v_ws, app_uid(), 'restore', 'provider', p_provider, jsonb_build_object('code', pv.code, 'reason', p_reason, 'reactivated_staff', v_staff_ids));

  return jsonb_build_object('ok', true, 'reactivated_staff_count', coalesce(cardinality(v_staff_ids), 0));
end $$;

-- set_vendor_offer: allow dispatcher (redefine with role gate updated)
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
  if not has_role('coordinator', 'supervisor', 'administrator', 'admin', 'dispatcher') then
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

revoke all on function set_vendor_offer(jsonb) from public;
grant execute on function set_vendor_offer(jsonb) to caredesk_app;

revoke all on function admin_add_vendor(jsonb) from public;
revoke all on function archive_vendor(uuid, text) from public;
revoke all on function restore_vendor(uuid, text) from public;
grant execute on function admin_add_vendor(jsonb) to caredesk_app;
grant execute on function archive_vendor(uuid, text) to caredesk_app;
grant execute on function restore_vendor(uuid, text) to caredesk_app;

select public.track_changes();
