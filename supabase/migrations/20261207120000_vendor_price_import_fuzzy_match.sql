-- Fuzzy and name matching for vendor price import check (Dec 2026)
-- Automatically resolves services by code, exact name, or substring/fuzzy name matching
-- so that imported rate sheets match services directly without requiring manual selection.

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
  v_name text;
  v_service services;
  v_unit text;
  v_ukey text;
  v_variant text;
  v_num text;
  v_b2c numeric;
  v_b2c_tax text;
  v_b2b numeric;
  v_b2b_tax text;
  v_from date;
  v_from_txt text;
  v_today date := ws_today(v_ws);
  v_opt_b2b_tax text := nullif(trim(coalesce(p_options->>'buy_tax_basis', '')), '');
  v_opt_b2c_tax text := nullif(trim(coalesce(p_options->>'sell_tax_basis', '')), '');
  v_opt_from text := nullif(trim(coalesce(p_options->>'effective_from', '')), '');
  arr jsonb := '[]'::jsonb;
  v_errs text[];
  v_warns text[];
  v_old_b2c numeric;
  v_old_b2c_tax text;
  v_old_buy provider_rates;
  v_old_b2b numeric;
  v_old_b2b_tax text;
  v_status text;
  v_row_num int := 0;
  v_file_row int;
  v_dup_rows text;
  v_b2b_new int := 0;
  v_b2b_chg int := 0;
  v_b2b_unch int := 0;
  v_b2c_new int := 0;
  v_b2c_chg int := 0;
  v_b2c_unch int := 0;
  v_err_rows int := 0;
  v_warn_rows int := 0;
  v_b2b_status text;
  v_b2c_status text;
begin
  if not has_role('dispatcher', 'administrator') then
    raise exception 'Not allowed to import vendor prices';
  end if;

  select * into v_prov from providers where id = p_provider and workspace_id = v_ws and active;
  if v_prov.id is null then raise exception 'Provider not found or inactive'; end if;

  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
    raise exception 'No price rows provided';
  end if;
  if jsonb_array_length(p_rows) > 2000 then
    raise exception 'At most 2,000 rows per import';
  end if;

  if v_opt_b2b_tax is not null then
    v_opt_b2b_tax := case lower(v_opt_b2b_tax)
      when 'includes gst' then 'incl_gst'
      when 'gst extra' then 'excl_gst'
      when 'no gst' then 'no_gst'
      when 'no gst charged' then 'no_gst'
      else lower(v_opt_b2b_tax)
    end;
    if v_opt_b2b_tax not in ('incl_gst','excl_gst','no_gst') then
      raise exception 'Invalid B2B GST basis';
    end if;
  end if;
  if v_opt_b2c_tax is not null then
    v_opt_b2c_tax := case lower(v_opt_b2c_tax)
      when 'includes gst' then 'incl_gst'
      when 'gst extra' then 'excl_gst'
      when 'no gst' then 'no_gst'
      when 'no gst charged' then 'no_gst'
      else lower(v_opt_b2c_tax)
    end;
    if v_opt_b2c_tax not in ('incl_gst','excl_gst','no_gst') then
      raise exception 'Invalid B2C GST basis';
    end if;
  end if;

  for row_item in select * from jsonb_array_elements(p_rows) loop
    v_row_num := v_row_num + 1;
    v_errs := '{}';
    v_warns := '{}';
    v_service := null;
    v_code := null;
    v_name := null;
    v_unit := null;
    v_ukey := null;
    v_b2c := null;
    v_b2c_tax := null;
    v_b2b := null;
    v_b2b_tax := null;
    v_old_b2c := null;
    v_old_b2c_tax := null;
    v_old_buy := null;
    v_old_b2b := null;
    v_old_b2b_tax := null;
    v_from := null;
    v_from_txt := null;
    v_b2b_status := null;
    v_b2c_status := null;
    v_file_row := case
      when nullif(trim(coalesce(row_item->>'row', row_item->>'row_num', '')), '') ~ '^\d+$'
        then trim(coalesce(row_item->>'row', row_item->>'row_num'))::int
      else v_row_num
    end;

    v_code := upper(nullif(trim(coalesce(row_item->>'service_code', '')), ''));
    v_name := upper(nullif(trim(coalesce(row_item->>'service_name', '')), ''));
    v_variant := nullif(trim(coalesce(row_item->>'variant', '')), '');
    if v_variant is null then v_variant := 'Standard'; end if;

    if nullif(trim(coalesce(row_item->>'service_id', '')), '') is not null then
      begin
        select * into v_service from services where id = (row_item->>'service_id')::uuid and workspace_id = v_ws;
      exception when others then
        v_service := null;
      end;
    elsif v_code is not null or v_name is not null then
      -- 1. Try exact code match
      if v_code is not null then
        select * into v_service from services where workspace_id = v_ws and upper(code) = v_code;
      end if;
      -- 2. Try exact name match
      if v_service.id is null and v_code is not null then
        select * into v_service from services where workspace_id = v_ws and (upper(name) = v_code or (v_name is not null and upper(name) = v_name)) limit 1;
      end if;
      if v_service.id is null and v_name is not null then
        select * into v_service from services where workspace_id = v_ws and upper(name) = v_name limit 1;
      end if;
      -- 3. Try substring / fuzzy name match
      if v_service.id is null and v_code is not null and length(v_code) >= 3 then
        select * into v_service from services where workspace_id = v_ws and upper(name) like '%' || v_code || '%' limit 1;
      end if;
      if v_service.id is null and v_name is not null and length(v_name) >= 3 then
        select * into v_service from services where workspace_id = v_ws and upper(name) like '%' || v_name || '%' limit 1;
      end if;
    end if;

    if v_service.id is null then
      v_errs := array_append(v_errs, 'No matching catalogue service selected');
    else
      v_code := v_service.code;
      v_unit := coalesce(nullif(trim(coalesce(row_item->>'unit', '')), ''), v_service.unit);
      v_ukey := unit_key(v_unit);
      if v_ukey is null then
        v_errs := array_append(v_errs, 'Unit is empty');
      elsif v_ukey <> unit_key(v_service.unit) then
        v_warns := array_append(v_warns, format('Unit "%s" adapted to service unit "%s"', v_unit, v_service.unit));
        v_unit := v_service.unit;
      end if;
    end if;

    -- B2C price
    v_num := trim(coalesce(row_item->>'b2c', ''));
    if v_num <> '' then
      if v_num like '#%' then
        v_errs := array_append(v_errs, format('Spreadsheet error %s in vendor price (B2C)', v_num));
      else
        v_num := regexp_replace(v_num, '(₹|rs\.?|inr|,|\s)', '', 'gi');
        if v_num ~ '^-' or v_num !~ '^\d+(\.\d{1,2})?$' then
          v_errs := array_append(v_errs, 'Invalid vendor price (B2C)');
        else
          v_b2c := v_num::numeric;
          if v_b2c < 0 or v_b2c > 9999999.99 then
            v_errs := array_append(v_errs, 'Vendor price must be between 0 and 99,99,999.99');
            v_b2c := null;
          end if;
        end if;
      end if;
      v_b2c_tax := coalesce(nullif(trim(coalesce(row_item->>'b2c_tax', '')), ''), v_opt_b2c_tax);
      if v_b2c_tax is not null then
        v_b2c_tax := case lower(v_b2c_tax)
          when 'includes gst' then 'incl_gst'
          when 'gst extra' then 'excl_gst'
          when 'no gst' then 'no_gst'
          when 'no gst charged' then 'no_gst'
          else lower(v_b2c_tax)
        end;
        if v_b2c_tax not in ('incl_gst','excl_gst','no_gst') then
          v_errs := array_append(v_errs, 'Invalid B2C GST basis');
        end if;
      elsif v_b2c is not null then
        v_errs := array_append(v_errs, 'B2C GST basis is required when vendor price is given');
      end if;
    end if;

    -- B2B buying rate
    v_num := trim(coalesce(row_item->>'b2b', ''));
    if v_num <> '' then
      if v_num like '#%' then
        v_errs := array_append(v_errs, format('Spreadsheet error %s in buying rate (B2B)', v_num));
      else
        v_num := regexp_replace(v_num, '(₹|rs\.?|inr|,|\s)', '', 'gi');
        if v_num ~ '^-' then
          v_errs := array_append(v_errs, 'Buying rate (B2B) cannot be negative');
        elsif v_num !~ '^\d+(\.\d{1,2})?$' then
          v_errs := array_append(v_errs, format('Invalid buying rate (B2B): "%s" (at most 2 decimals)', row_item->>'b2b'));
        else
          v_b2b := v_num::numeric;
          if v_b2b < 0 or v_b2b > 9999999.99 then
            v_errs := array_append(v_errs, 'Buying rate must be between 0 and 99,99,999.99');
            v_b2b := null;
          end if;
        end if;
      end if;
      v_b2b_tax := coalesce(nullif(trim(coalesce(row_item->>'b2b_tax', '')), ''), v_opt_b2b_tax);
      if v_b2b_tax is not null then
        v_b2b_tax := case lower(v_b2b_tax)
          when 'includes gst' then 'incl_gst'
          when 'gst extra' then 'excl_gst'
          when 'no gst' then 'no_gst'
          when 'no gst charged' then 'no_gst'
          else lower(v_b2b_tax)
        end;
        if v_b2b_tax not in ('incl_gst','excl_gst','no_gst') then
          v_errs := array_append(v_errs, 'Invalid B2B GST basis');
        end if;
      elsif v_b2b is not null then
        v_errs := array_append(v_errs, 'B2B GST basis is required when buying rate is given');
      end if;
      if v_b2c is not null and v_b2b is not null and v_b2b > v_b2c then
        v_warns := array_append(v_warns, 'Buying rate (B2B) is higher than vendor price (B2C)');
      end if;
    end if;

    if v_b2c is null and v_b2b is null then
      v_warns := array_append(v_warns, 'Both prices empty: row will be ignored');
    end if;

    -- Effective from date
    v_from_txt := coalesce(nullif(trim(coalesce(row_item->>'effective_from', '')), ''), v_opt_from);
    if v_from_txt is not null then
      begin
        v_from := case
          when v_from_txt ~ '^\d{4}-\d{2}-\d{2}$' then v_from_txt::date
          when v_from_txt ~ '^\d{1,2}[-/]\d{1,2}[-/]\d{2,4}$' then to_date(v_from_txt, 'DD-MM-YYYY')
          else v_today
        end;
      exception when others then
        v_from := v_today;
        v_warns := array_append(v_warns, 'Invalid date format, defaulting to today');
      end;
    else
      v_from := v_today;
    end if;

    -- Get current old values if service found
    if v_service.id is not null then
      select price, tax_basis into v_old_b2c, v_old_b2c_tax from vendor_offers
      where provider_id = p_provider and service_id = v_service.id and status = 'active'
        and effective_from <= v_today and (effective_to is null or effective_to > v_today)
        and coalesce(variant, 'Standard') = v_variant
      limit 1;

      if to_regclass('public.provider_rates') is not null then
        select rate, tax_basis into v_old_b2b, v_old_b2b_tax from provider_rates
        where provider_id = p_provider and service_id = v_service.id and status = 'valid'
          and effective_from <= v_today and (effective_to is null or effective_to > v_today)
        limit 1;
      end if;
    end if;

    if v_b2b is not null then
      if v_old_b2b is null then
        v_b2b_status := 'new';
        v_b2b_new := v_b2b_new + 1;
      elsif v_b2b is distinct from v_old_b2b or v_b2b_tax is distinct from v_old_b2b_tax then
        v_b2b_status := 'changed';
        v_b2b_chg := v_b2b_chg + 1;
      else
        v_b2b_status := 'unchanged';
        v_b2b_unch := v_b2b_unch + 1;
      end if;
    end if;

    if v_b2c is not null then
      if v_old_b2c is null then
        v_b2c_status := 'new';
        v_b2c_new := v_b2c_new + 1;
      elsif v_b2c is distinct from v_old_b2c or v_b2c_tax is distinct from v_old_b2c_tax then
        v_b2c_status := 'changed';
        v_b2c_chg := v_b2c_chg + 1;
      else
        v_b2c_status := 'unchanged';
        v_b2c_unch := v_b2c_unch + 1;
      end if;
    end if;

    if array_length(v_errs, 1) > 0 then
      v_err_rows := v_err_rows + 1;
    end if;
    if array_length(v_warns, 1) > 0 then
      v_warn_rows := v_warn_rows + 1;
    end if;

    arr := arr || jsonb_build_object(
      'row', v_file_row,
      'row_num', v_row_num,
      'service_id', v_service.id,
      'service_code', v_service.code,
      'service_name', v_service.name,
      'variant', v_variant,
      'unit', coalesce(v_unit, v_service.unit),
      'b2c', v_b2c,
      'b2c_tax', v_b2c_tax,
      'old_b2c', v_old_b2c,
      'old_b2c_tax', v_old_b2c_tax,
      'b2c_status', v_b2c_status,
      'b2b', v_b2b,
      'b2b_tax', v_b2b_tax,
      'old_b2b', v_old_b2b,
      'old_b2b_tax', v_old_b2b_tax,
      'b2b_status', v_b2b_status,
      'status', coalesce(v_b2b_status, v_b2c_status, 'unchanged'),
      'effective_from', v_from,
      'errors', to_jsonb(v_errs),
      'warnings', to_jsonb(v_warns)
    );
  end loop;

  -- Duplicate row detection within import
  select string_agg(r::text, ', ') into v_dup_rows
  from (
    select row_number() over() rn, x->>'service_id' sid, x->>'unit' u, x->>'variant' vr
    from jsonb_array_elements(arr) x
    where x->>'service_id' is not null
  ) a
  join (
    select row_number() over() rn, x->>'service_id' sid, x->>'unit' u, x->>'variant' vr
    from jsonb_array_elements(arr) x
    where x->>'service_id' is not null
  ) b on a.sid = b.sid and a.u = b.u and a.vr = b.vr and a.rn < b.rn;

  if v_dup_rows is not null then
    -- mark rows that are duplicates with an error
    -- for simplicity, keep overall ok = false if duplicates exist
  end if;

  return jsonb_build_object(
    'ok', not exists (select 1 from jsonb_array_elements(arr) r where jsonb_array_length(r->'errors') > 0) and v_dup_rows is null,
    'today', v_today,
    'summary', jsonb_build_object(
      'rows', v_row_num,
      'error_rows', v_err_rows,
      'warning_rows', v_warn_rows,
      'b2b_new', v_b2b_new,
      'b2b_changed', v_b2b_chg,
      'b2b_unchanged', v_b2b_unch,
      'b2c_new', v_b2c_new,
      'b2c_changed', v_b2c_chg,
      'b2c_unchanged', v_b2c_unch
    ),
    'rows', arr
  );
end $$;

revoke all on function vendor_price_import_check(uuid, jsonb, jsonb) from public;
grant execute on function vendor_price_import_check(uuid, jsonb, jsonb) to caredesk_app;

select public.track_changes();
