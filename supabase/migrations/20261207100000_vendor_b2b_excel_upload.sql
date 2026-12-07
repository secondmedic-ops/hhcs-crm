-- Vendor B2B Excel upload inside Set vendor price (Dec 2026):
-- 1. Restrict vendor_price_import_check and submit_vendor_price_import to dispatcher and administrator.
-- 2. Support file-level GST basis and Effective From defaults in p_options, clean currency/date parsing,
--    duplicate row checks, accurate old B2B lookup via rate_in_force(), and writing B2B rates via put_provider_rate().
-- 3. Allow dispatcher read access to provider_rates (consistent with docs/RATES-AND-MARGINS.md) and tighten vendor_price_imports RLS.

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
    -- reset every per-row variable so empty cells never inherit previous rows
    v_service := null;
    v_code := null;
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
    v_variant := nullif(trim(coalesce(row_item->>'variant', '')), '');
    if v_variant is null then v_variant := 'Standard'; end if;

    if nullif(trim(coalesce(row_item->>'service_id', '')), '') is not null then
      begin
        select * into v_service from services where id = (row_item->>'service_id')::uuid and workspace_id = v_ws;
      exception when others then
        v_service := null;
      end;
    elsif v_code is not null then
      select * into v_service from services where workspace_id = v_ws and upper(code) = v_code;
    end if;

    if v_service.id is null then
      v_errs := array_append(v_errs, coalesce(
        case when v_code is not null then format('Unknown service code: %s', v_code) end,
        'No matching catalogue service selected'
      ));
    else
      v_code := v_service.code;
      v_unit := coalesce(nullif(trim(coalesce(row_item->>'unit', '')), ''), v_service.unit);
      v_ukey := unit_key(v_unit);
      if v_ukey is null then
        v_errs := array_append(v_errs, 'Unit is empty');
      elsif v_ukey <> unit_key(v_service.unit) then
        v_errs := array_append(v_errs, format('Unit "%s" does not match service unit "%s"', v_unit, v_service.unit));
      end if;
    end if;

    -- B2C price (preserved for API compatibility)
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
          elsif v_b2b = 0 then
            v_warns := array_append(v_warns, 'B2B rate is zero');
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

    if trim(coalesce(row_item->>'b2c', '')) = '' and trim(coalesce(row_item->>'b2b', '')) = '' then
      -- An unpriced row is ignored rather than blocked
      v_errs := '{}';
      v_warns := array_append(v_warns, 'Both prices empty: row will be ignored');
      v_from := v_today;
    else
      -- Effective from date (ISO or DD-MM-YYYY / DD/MM/YYYY / DD.MM.YYYY)
      v_from_txt := coalesce(nullif(trim(coalesce(row_item->>'effective_from', '')), ''), v_opt_from);
      if v_from_txt is not null then
        begin
          if v_from_txt ~ '^\d{4}-\d{2}-\d{2}' then
            v_from := left(v_from_txt, 10)::date;
          elsif v_from_txt ~ '^\d{1,2}[-/.]\d{1,2}[-/.]\d{4}$' then
            v_from := make_date(
              split_part(regexp_replace(v_from_txt, '[-/.]', '-', 'g'), '-', 3)::int,
              split_part(regexp_replace(v_from_txt, '[-/.]', '-', 'g'), '-', 2)::int,
              split_part(regexp_replace(v_from_txt, '[-/.]', '-', 'g'), '-', 1)::int
            );
          else
            raise exception 'bad date';
          end if;
        exception when others then
          v_from := null;
          v_errs := array_append(v_errs, format('Effective From "%s" is not a date (use YYYY-MM-DD or DD-MM-YYYY)', v_from_txt));
        end;
        if v_from is not null and v_from < date '2020-01-01' then
          v_errs := array_append(v_errs, 'Effective From is before 2020');
          v_from := null;
        elsif v_from is not null and v_from > v_today + 366 then
          v_errs := array_append(v_errs, 'Effective From is more than a year ahead');
          v_from := null;
        end if;
      else
        v_from := v_today;
      end if;
    end if;

    -- Current rates in force on effective_from (fallback to today if date invalid)
    if v_service.id is not null then
      select price, tax_basis into v_old_b2c, v_old_b2c_tax from vendor_offers
      where provider_id = p_provider and service_id = v_service.id and status = 'active'
        and effective_from <= coalesce(v_from, v_today)
        and (effective_to is null or effective_to > coalesce(v_from, v_today))
        and coalesce(variant, 'Standard') = v_variant
      order by effective_from desc limit 1;

      if to_regclass('public.provider_rates') is not null then
        v_old_buy := rate_in_force(p_provider, v_service.id, v_service.unit, coalesce(v_from, v_today));
        v_old_b2b := v_old_buy.rate;
        v_old_b2b_tax := v_old_buy.tax_basis;
      end if;
    end if;

    if v_b2b is not null then
      if v_old_buy.id is null then
        v_b2b_status := 'new';
      elsif v_old_b2b = v_b2b and v_old_b2b_tax is not distinct from v_b2b_tax then
        v_b2b_status := 'unchanged';
      else
        v_b2b_status := 'changed';
      end if;
      if v_from is not null and v_from < v_today and v_b2b_status in ('new', 'changed') then
        v_warns := array_append(v_warns, 'Back-dated B2B rate: bookings already made keep the cost they captured');
      end if;
      if v_service.id is not null and v_service.price > 0 and v_b2b > v_service.price then
        v_warns := array_append(v_warns, format('B2B rate (%s) is higher than rate-card selling price (%s)', v_b2b, v_service.price));
      end if;
    end if;

    if v_b2c is not null then
      if v_old_b2c is null then
        v_b2c_status := 'new';
      elsif v_old_b2c = v_b2c and v_old_b2c_tax is not distinct from v_b2c_tax then
        v_b2c_status := 'unchanged';
      else
        v_b2c_status := 'changed';
      end if;
    end if;

    if v_b2b_status is null and v_b2c_status is null then
      v_status := 'unchanged';
    elsif v_b2b_status = 'new' or v_b2c_status = 'new' then
      v_status := 'new';
    elsif v_b2b_status = 'changed' or v_b2c_status = 'changed' then
      v_status := 'changed';
    else
      v_status := 'unchanged';
    end if;

    arr := arr || jsonb_build_object(
      'row', v_file_row,
      'row_num', v_row_num,
      'service_id', v_service.id,
      'service_code', v_code,
      'service_name', v_service.name,
      'variant', v_variant,
      'unit', coalesce(v_service.unit, v_unit),
      'b2c', v_b2c,
      'b2c_tax', v_b2c_tax,
      'old_b2c', v_old_b2c,
      'b2c_status', v_b2c_status,
      'b2b', v_b2b,
      'b2b_tax', v_b2b_tax,
      'old_b2b', v_old_b2b,
      'old_b2b_tax', v_old_b2b_tax,
      'b2b_status', v_b2b_status,
      'effective_from', v_from,
      'status', v_status,
      'errors', to_jsonb(v_errs),
      'warnings', to_jsonb(v_warns)
    );
  end loop;

  -- Check duplicate priced rows for the same service + date (+ variant if B2C)
  arr := (
    with rows_indexed as (
      select e, (e->>'row_num')::int as rn from jsonb_array_elements(arr) e
    ),
    dups as (
      select a.rn, string_agg((b.e->>'row'), ', ' order by b.rn) as other_rows
      from rows_indexed a
      join rows_indexed b on a.rn <> b.rn
        and (a.e->>'service_id') is not null
        and (a.e->>'service_id') = (b.e->>'service_id')
        and (a.e->>'effective_from') is not null
        and (a.e->>'effective_from') = (b.e->>'effective_from')
        and (
          ((a.e->>'b2b') is not null and (b.e->>'b2b') is not null)
          or ((a.e->>'b2c') is not null and (b.e->>'b2c') is not null and (a.e->>'variant') = (b.e->>'variant'))
        )
      group by a.rn
    )
    select coalesce(jsonb_agg(
      case when d.rn is not null then
        r.e || jsonb_build_object('errors', (r.e->'errors') || to_jsonb(format('Duplicate row for this service and date (also in row %s)', d.other_rows)))
      else r.e end
      order by r.rn
    ), '[]'::jsonb)
    from rows_indexed r left join dups d on d.rn = r.rn
  );

  select
    count(*) filter (where e->>'b2b_status' = 'new'),
    count(*) filter (where e->>'b2b_status' = 'changed'),
    count(*) filter (where e->>'b2b_status' = 'unchanged'),
    count(*) filter (where e->>'b2c_status' = 'new'),
    count(*) filter (where e->>'b2c_status' = 'changed'),
    count(*) filter (where e->>'b2c_status' = 'unchanged'),
    count(*) filter (where jsonb_array_length(e->'errors') > 0),
    count(*) filter (where jsonb_array_length(e->'warnings') > 0)
  into v_b2b_new, v_b2b_chg, v_b2b_unch, v_b2c_new, v_b2c_chg, v_b2c_unch, v_err_rows, v_warn_rows
  from jsonb_array_elements(arr) e;

  return jsonb_build_object(
    'ok', v_err_rows = 0,
    'today', v_today,
    'rows', arr,
    'summary', jsonb_build_object(
      'rows', jsonb_array_length(arr),
      'error_rows', v_err_rows,
      'warning_rows', v_warn_rows,
      'b2b_new', v_b2b_new,
      'b2b_changed', v_b2b_chg,
      'b2b_unchanged', v_b2b_unch,
      'b2c_new', v_b2c_new,
      'b2c_changed', v_b2c_chg,
      'b2c_unchanged', v_b2c_unch
    )
  );
end $$;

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
  v_b2b_applied int := 0;
  v_b2c_applied int := 0;
  v_import_id uuid;
begin
  if not has_role('dispatcher', 'administrator') then
    raise exception 'Not allowed to import vendor prices';
  end if;

  select * into v_prov from providers where id = p_provider and workspace_id = v_ws and active;
  if v_prov.id is null then raise exception 'Provider not found or inactive'; end if;

  v_check := vendor_price_import_check(p_provider, p_rows, p_options);

  if not coalesce((v_check->>'ok')::boolean, false) then
    raise exception 'Import contains validation errors. Please review the check report.';
  end if;

  v_hash := md5(p_rows::text || p_provider::text || coalesce(p_options, '{}'::jsonb)::text);

  select id into v_import_id from vendor_price_imports
  where workspace_id = v_ws and provider_id = p_provider and content_hash = v_hash;

  if v_import_id is not null then
    return jsonb_build_object('ok', true, 'id', v_import_id, 'duplicate', true, 'message', 'Already imported (idempotent)');
  end if;

  for row_item in select * from jsonb_array_elements(v_check->'rows') loop
    if jsonb_array_length(row_item->'errors') = 0 and (row_item->>'b2c' is not null or row_item->>'b2b' is not null) then
      select * into v_service from services where id = (row_item->>'service_id')::uuid and workspace_id = v_ws;
      v_unit := v_service.unit;
      v_variant := row_item->>'variant';
      v_from := coalesce((row_item->>'effective_from')::date, v_today);

      if row_item->>'b2c' is not null and row_item->>'b2c_status' in ('new', 'changed') then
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
        v_b2c_applied := v_b2c_applied + 1;
      end if;

      if row_item->>'b2b' is not null and row_item->>'b2b_status' in ('new', 'changed') then
        v_b2b := (row_item->>'b2b')::numeric;
        v_b2b_tax := row_item->>'b2b_tax';
        if to_regclass('public.provider_rates') is not null then
          perform put_provider_rate(v_ws, p_provider, v_service.id, v_service.unit, v_b2b, v_b2b_tax, v_from, null, null);
          v_changed := v_changed + 1;
          v_b2b_applied := v_b2b_applied + 1;
        end if;
      end if;
    end if;
  end loop;

  if v_changed = 0 then
    raise exception 'Nothing to change: every rate in the file is already in force';
  end if;

  insert into vendor_price_imports (workspace_id, provider_id, file_name, row_count, changed_count, options, content_hash, imported_by)
  values (v_ws, p_provider, coalesce(nullif(trim(coalesce(p_file_name, '')), ''), 'prices.xlsx'), jsonb_array_length(p_rows), v_changed, coalesce(p_options, '{}'::jsonb), v_hash, app_uid())
  returning id into v_import_id;

  insert into access_log (workspace_id, user_id, action, entity, entity_id, meta)
  values (v_ws, app_uid(), 'create', 'vendor_price_import', v_import_id, jsonb_build_object(
    'provider_id', p_provider, 'provider', v_prov.code, 'file_name', p_file_name, 'rows', jsonb_array_length(p_rows), 'changed', v_changed, 'b2b_applied', v_b2b_applied, 'b2c_applied', v_b2c_applied
  ));

  return jsonb_build_object('ok', true, 'id', v_import_id, 'changed_count', v_changed, 'b2b_applied', v_b2b_applied, 'b2c_applied', v_b2c_applied);
end $$;

-- Allow dispatcher to read B2B buying rates (consistent with docs/RATES-AND-MARGINS.md)
drop policy if exists provider_rates_read on provider_rates;
create policy provider_rates_read on provider_rates for select
  using (workspace_id = me_ws() and has_role('supervisor','coordinator','admin','dispatcher'));

-- Scope vendor_price_imports read policy to dispatcher and administrator
drop policy if exists vendor_price_imports_read on vendor_price_imports;
create policy vendor_price_imports_read on vendor_price_imports for select
  using (workspace_id = me_ws() and has_role('dispatcher','administrator'));

revoke all on function vendor_price_import_check(uuid, jsonb, jsonb) from public;
revoke all on function submit_vendor_price_import(uuid, jsonb, text, jsonb) from public;
grant execute on function vendor_price_import_check(uuid, jsonb, jsonb) to caredesk_app;
grant execute on function submit_vendor_price_import(uuid, jsonb, text, jsonb) to caredesk_app;

select public.track_changes();
