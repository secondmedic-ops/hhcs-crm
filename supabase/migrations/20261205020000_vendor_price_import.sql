-- Per-vendor price Excel upload and validation (Ship 2, Dec 2026)
-- Administrator only for upload; carries both B2C (vendor_offers) and B2B (provider_rates) in one sheet.

create table if not exists vendor_price_imports (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  provider_id uuid not null references providers(id),
  file_name text not null,
  row_count int not null,
  changed_count int not null,
  options jsonb,
  content_hash text not null,
  imported_by uuid references profiles(id),
  imported_at timestamptz not null default now()
);

alter table vendor_price_imports enable row level security;
drop policy if exists vendor_price_imports_read on vendor_price_imports;
create policy vendor_price_imports_read on vendor_price_imports for select using (workspace_id = me_ws());

-- vendor_price_import_check
create or replace function vendor_price_import_check(
  p_provider uuid,
  p_rows jsonb,
  p_options jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  v_prov providers;
  row_item jsonb;
  v_code text;
  v_service services;
  v_unit text;
  v_variant text;
  v_b2c numeric;
  v_b2c_tax text;
  v_b2b numeric;
  v_b2b_tax text;
  v_lead int;
  v_from date;
  v_today date := ws_today(v_ws);
  arr jsonb := '[]'::jsonb;
  v_errs text[];
  v_warns text[];
  v_old_b2c numeric;
  v_old_b2b numeric;
  v_status text;
  v_row_num int := 0;
begin
  if not has_role('administrator') then
    raise exception 'Not allowed to import vendor prices';
  end if;

  select * into v_prov from providers where id = p_provider and workspace_id = v_ws and active;
  if v_prov.id is null then raise exception 'Provider not found or inactive'; end if;

  if p_rows is null or jsonb_array_length(p_rows) = 0 then
    raise exception 'No price rows provided';
  end if;

  for row_item in select * from jsonb_array_elements(p_rows) loop
    v_row_num := v_row_num + 1;
    v_errs := '{}';
    v_warns := '{}';

    v_code := upper(trim(row_item->>'service_code'));
    v_variant := nullif(trim(row_item->>'variant'), '');
    if v_variant is null then v_variant := 'Standard'; end if;

    select * into v_service from services where workspace_id = v_ws and code = v_code;
    if v_service.id is null then
      v_errs := array_append(v_errs, format('Unknown service code: %s', v_code));
    else
      v_unit := coalesce(nullif(trim(row_item->>'unit'), ''), v_service.unit);
      if unit_key(v_unit) <> unit_key(v_service.unit) then
        v_errs := array_append(v_errs, format('Unit "%s" does not match service unit "%s"', v_unit, v_service.unit));
      end if;
    end if;

    -- B2C price
    if nullif(trim(row_item->>'b2c'), '') is not null then
      begin
        v_b2c := (row_item->>'b2c')::numeric;
      exception when others then
        v_errs := array_append(v_errs, 'Invalid vendor price (B2C)');
      end;
      if v_b2c is not null and (v_b2c < 0 or v_b2c > 9999999.99) then
        v_errs := array_append(v_errs, 'Vendor price must be between 0 and 99,99,999.99');
      end if;
      v_b2c_tax := nullif(trim(row_item->>'b2c_tax'), '');
      if v_b2c_tax is not null and v_b2c_tax not in ('incl_gst','excl_gst','no_gst') then
        v_errs := array_append(v_errs, 'Invalid B2C GST basis');
      elsif v_b2c is not null and v_b2c_tax is null then
        v_errs := array_append(v_errs, 'B2C GST basis is required when vendor price is given');
      end if;
    end if;

    -- B2B price
    if nullif(trim(row_item->>'b2b'), '') is not null then
      begin
        v_b2b := (row_item->>'b2b')::numeric;
      exception when others then
        v_errs := array_append(v_errs, 'Invalid buying rate (B2B)');
      end;
      if v_b2b is not null and (v_b2b < 0 or v_b2b > 9999999.99) then
        v_errs := array_append(v_errs, 'Buying rate must be between 0 and 99,99,999.99');
      end if;
      v_b2b_tax := nullif(trim(row_item->>'b2b_tax'), '');
      if v_b2b_tax is not null and v_b2b_tax not in ('incl_gst','excl_gst','no_gst') then
        v_errs := array_append(v_errs, 'Invalid B2B GST basis');
      elsif v_b2b is not null and v_b2b_tax is null then
        v_errs := array_append(v_errs, 'B2B GST basis is required when buying rate is given');
      end if;
      if v_b2c is not null and v_b2b is not null and v_b2b > v_b2c then
        v_warns := array_append(v_warns, 'Buying rate (B2B) is higher than vendor price (B2C)');
      end if;
    end if;

    if nullif(trim(row_item->>'b2c'), '') is null and nullif(trim(row_item->>'b2b'), '') is null then
      v_warns := array_append(v_warns, 'Both prices empty: row will be ignored');
    end if;

    -- Effective from date
    if nullif(trim(row_item->>'effective_from'), '') is not null then
      begin
        v_from := (row_item->>'effective_from')::date;
      exception when others then
        v_from := v_today;
        v_warns := array_append(v_warns, 'Invalid date format, defaulting to today');
      end;
    else
      v_from := v_today;
    end if;

    -- Get current old values if service found
    if v_service.id is not null then
      select price into v_old_b2c from vendor_offers
      where provider_id = p_provider and service_id = v_service.id and status = 'active'
        and effective_from <= v_today and (effective_to is null or effective_to > v_today)
        and coalesce(variant, 'Standard') = v_variant
      limit 1;

      if to_regclass('public.provider_rates') is not null then
        execute format('select rate from provider_rates where provider_id = %L and service_id = %L and effective_from <= %L and (effective_to is null or effective_to > %L) limit 1',
          p_provider, v_service.id, v_today, v_today) into v_old_b2b;
      end if;
    end if;

    if v_b2c is distinct from v_old_b2c or v_b2b is distinct from v_old_b2b then
      v_status := case when v_old_b2c is null and v_old_b2b is null then 'new' else 'changed' end;
    else
      v_status := 'unchanged';
    end if;

    arr := arr || jsonb_build_object(
      'row_num', v_row_num,
      'service_code', v_code,
      'service_name', v_service.name,
      'variant', v_variant,
      'unit', coalesce(v_unit, v_service.unit),
      'b2c', v_b2c,
      'b2c_tax', v_b2c_tax,
      'old_b2c', v_old_b2c,
      'b2b', v_b2b,
      'b2b_tax', v_b2b_tax,
      'old_b2b', v_old_b2b,
      'effective_from', v_from,
      'status', v_status,
      'errors', to_jsonb(v_errs),
      'warnings', to_jsonb(v_warns)
    );
  end loop;

  return jsonb_build_object('ok', true, 'rows', arr);
end $$;

-- submit_vendor_price_import
create or replace function submit_vendor_price_import(
  p_provider uuid,
  p_rows jsonb,
  p_file_name text,
  p_options jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  v_prov providers;
  v_check jsonb;
  row_item jsonb;
  v_code text;
  v_service services;
  v_unit text;
  v_variant text;
  v_b2c numeric;
  v_b2c_tax text;
  v_b2b numeric;
  v_b2b_tax text;
  v_from date;
  v_today date := ws_today(v_ws);
  v_hash text;
  v_changed int := 0;
  v_import_id uuid;
begin
  if not has_role('administrator') then
    raise exception 'Not allowed to import vendor prices';
  end if;

  select * into v_prov from providers where id = p_provider and workspace_id = v_ws and active;
  if v_prov.id is null then raise exception 'Provider not found or inactive'; end if;

  -- Run check first
  v_check := vendor_price_import_check(p_provider, p_rows, p_options);

  -- Check if any errors exist in checked rows
  if exists (
    select 1 from jsonb_array_elements(v_check->'rows') r
    where jsonb_array_length(r->'errors') > 0
  ) then
    raise exception 'Import contains validation errors. Please review the check report.';
  end if;

  v_hash := md5(p_rows::text || p_provider::text);

  -- Idempotency check
  select id into v_import_id from vendor_price_imports
  where workspace_id = v_ws and provider_id = p_provider and content_hash = v_hash;

  if v_import_id is not null then
    return jsonb_build_object('ok', true, 'id', v_import_id, 'message', 'Already imported (idempotent)');
  end if;

  for row_item in select * from jsonb_array_elements(v_check->'rows') loop
    if jsonb_array_length(row_item->'errors') = 0 and (row_item->>'b2c' is not null or row_item->>'b2b' is not null) then
      v_code := row_item->>'service_code';
      select * into v_service from services where workspace_id = v_ws and code = v_code;
      v_unit := row_item->>'unit';
      v_variant := row_item->>'variant';
      v_from := coalesce((row_item->>'effective_from')::date, v_today);

      -- Apply B2C via set_vendor_offer if provided
      if row_item->>'b2c' is not null then
        v_b2c := (row_item->>'b2c')::numeric;
        v_b2c_tax := row_item->>'b2c_tax';
        perform set_vendor_offer(jsonb_build_object(
          'provider_id', p_provider,
          'service_id', v_service.id,
          'unit', v_unit,
          'variant', v_variant,
          'price', v_b2c,
          'tax_basis', v_b2c_tax,
          'effective_from', v_from,
          'status', 'active'
        ));
        v_changed := v_changed + 1;
      end if;

      -- Apply B2B via set_provider_rate if provided (same versioning as the Buying rates screen)
      if row_item->>'b2b' is not null then
        v_b2b := (row_item->>'b2b')::numeric;
        v_b2b_tax := row_item->>'b2b_tax';
        perform set_provider_rate(p_provider, v_service.id, v_b2b, v_from, v_b2b_tax, null);
        v_changed := v_changed + 1;
      end if;
    end if;
  end loop;

  insert into vendor_price_imports (workspace_id, provider_id, file_name, row_count, changed_count, options, content_hash, imported_by)
  values (v_ws, p_provider, coalesce(p_file_name, 'prices.xlsx'), jsonb_array_length(p_rows), v_changed, p_options, v_hash, app_uid())
  returning id into v_import_id;

  insert into access_log (workspace_id, user_id, action, entity, entity_id, meta)
  values (v_ws, app_uid(), 'create', 'vendor_price_import', v_import_id, jsonb_build_object('provider', v_prov.code, 'rows', jsonb_array_length(p_rows), 'changed', v_changed));

  return jsonb_build_object('ok', true, 'id', v_import_id, 'changed_count', v_changed);
end $$;

revoke all on function vendor_price_import_check(uuid, jsonb, jsonb) from public;
revoke all on function submit_vendor_price_import(uuid, jsonb, text, jsonb) from public;
grant execute on function vendor_price_import_check(uuid, jsonb, jsonb) to caredesk_app;
grant execute on function submit_vendor_price_import(uuid, jsonb, text, jsonb) to caredesk_app;

select public.track_changes();

