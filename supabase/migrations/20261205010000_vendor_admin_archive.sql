-- Vendor administrator management: add, archive, restore vendors (Dec 2026)
-- Only role 'administrator' may perform these actions.

alter table public.providers add column if not exists archived_at timestamptz;
alter table public.providers add column if not exists archived_by uuid references public.profiles(id);
alter table public.providers add column if not exists archive_reason text;
alter table public.providers add column if not exists deactivated_staff_ids uuid[];

-- admin_add_vendor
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
  if not has_role('administrator') then
    raise exception 'Only an administrator can add a vendor';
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

-- archive_vendor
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
  if not has_role('administrator') then
    raise exception 'Only an administrator can archive a vendor';
  end if;
  select * into pv from providers where id = p_provider and workspace_id = v_ws for update;
  if pv.id is null then raise exception 'Vendor not found'; end if;
  if not pv.active then raise exception 'Vendor is already archived'; end if;
  if nullif(trim(p_reason), '') is null then raise exception 'Reason is required to archive a vendor'; end if;

  -- Check open cases assigned to this vendor
  select array_agg(distinct c.case_no) into v_open_cases
  from case_items ci
  join cases c on c.id = ci.case_id
  where ci.vendor_id = p_provider and c.stage not in ('closed', 'cancelled');

  -- Check open referrals
  select array_agg(distinct c.case_no) into v_open_ref
  from case_referrals cr
  join cases c on c.id = cr.case_id
  where cr.provider_id = p_provider and cr.status not in ('completed', 'cancelled') and c.stage not in ('closed', 'cancelled');

  if v_open_cases is not null or v_open_ref is not null then
    raise exception 'Cannot archive vendor %: open case(s) found (%) - reassign these first', pv.code, array_to_string(coalesce(v_open_cases, '{}') || coalesce(v_open_ref, '{}'), ', ');
  end if;

  -- Find active field_staff / staff logins linked to this provider
  select array_agg(id) into v_staff_ids
  from profiles
  where provider_id = p_provider and active and workspace_id = v_ws;

  -- Deactivate linked staff logins
  if v_staff_ids is not null then
    update profiles set active = false where id = any(v_staff_ids);
  end if;

  -- End active vendor offers in force from today
  update vendor_offers set status = 'ended', effective_to = v_today
  where provider_id = p_provider and status = 'active' and effective_from <= v_today and (effective_to is null or effective_to > v_today);

  -- End active provider rates in force from today (if provider_rates table exists)
  if to_regclass('public.provider_rates') is not null then
    execute format('update provider_rates set effective_to = %L where provider_id = %L and effective_from <= %L and (effective_to is null or effective_to > %L)', v_today, p_provider, v_today, v_today);
  end if;

  -- Archive provider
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

-- restore_vendor
create or replace function restore_vendor(p_provider uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  pv providers;
  v_staff_ids uuid[];
begin
  if not has_role('administrator') then
    raise exception 'Only an administrator can restore a vendor';
  end if;
  select * into pv from providers where id = p_provider and workspace_id = v_ws for update;
  if pv.id is null then raise exception 'Vendor not found'; end if;
  if pv.active then raise exception 'Vendor is already active'; end if;

  v_staff_ids := pv.deactivated_staff_ids;

  -- Reactivate only the staff logins the archive deactivated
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

revoke all on function admin_add_vendor(jsonb) from public;
revoke all on function archive_vendor(uuid, text) from public;
revoke all on function restore_vendor(uuid, text) from public;
grant execute on function admin_add_vendor(jsonb) to caredesk_app;
grant execute on function archive_vendor(uuid, text) to caredesk_app;
grant execute on function restore_vendor(uuid, text) to caredesk_app;

select public.track_changes();
