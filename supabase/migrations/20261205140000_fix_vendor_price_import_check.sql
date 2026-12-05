-- Forward repair for vendor_price_import_check (Ship 2 follow-up, Dec 2026).
-- Does NOT edit the published 20261205020000_vendor_price_import.sql; replaces the function in place.
-- Fixes:
--   1. Per-row variables are reset at the top of each row loop so an empty cell never inherits the previous row's value.
--   2. The returned `ok` is false when any row carries errors (was hardcoded true).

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
    -- reset every per-row variable so empty cells never inherit the previous row's values
    v_service := null;
    v_unit := null;
    v_b2c := null;
    v_b2c_tax := null;
    v_b2b := null;
    v_b2b_tax := null;
    v_old_b2c := null;
    v_old_b2b := null;
    v_from := null;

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

  return jsonb_build_object(
    'ok', not exists (select 1 from jsonb_array_elements(arr) r where jsonb_array_length(r->'errors') > 0),
    'rows', arr
  );
end $$;

revoke all on function vendor_price_import_check(uuid, jsonb, jsonb) from public;
grant execute on function vendor_price_import_check(uuid, jsonb, jsonb) to caredesk_app;