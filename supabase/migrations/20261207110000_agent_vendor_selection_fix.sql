-- Allow agent, dispatcher, and post-freeze supervisor across choose_item_vendor, clear_item_vendor, and choose_custom_vendor.
-- 1. choose_item_vendor: ensure dispatcher is included alongside agent (20261205120000 searched for the pre-20261204010000 line).
do $$
declare
  d text;
  pat text := 'if not has_role(''agent'') and not (has_role(''supervisor'')';
  rep text := 'if not has_role(''agent'',''dispatcher'') and not (has_role(''supervisor'')';
begin
  d := replace(coalesce(pg_get_functiondef('public.choose_item_vendor(uuid,uuid,text)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if d <> '' and (length(d) - length(replace(d, pat, ''))) / length(pat) = 1 then
    execute replace(d, pat, rep);
  end if;
end $$;
revoke all on function choose_item_vendor(uuid, uuid, text) from public;
grant execute on function choose_item_vendor(uuid, uuid, text) to caredesk_app;

-- 2. clear_item_vendor: allow dispatcher alongside agent and supervisor (inner frozen check still enforces supervisor).
do $$
declare
  d text;
  pat text := 'if not has_role(''agent'',''supervisor'') then raise exception ''Only the agent selects vendors''; end if;';
  rep text := 'if not has_role(''agent'',''dispatcher'',''supervisor'') then raise exception ''Only the agent selects vendors''; end if;';
begin
  d := replace(coalesce(pg_get_functiondef('public.clear_item_vendor(uuid,text)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if d <> '' and (length(d) - length(replace(d, pat, ''))) / length(pat) = 1 then
    execute replace(d, pat, rep);
  end if;
end $$;
revoke all on function clear_item_vendor(uuid, text) from public;
grant execute on function clear_item_vendor(uuid, text) to caredesk_app;

-- 3. choose_custom_vendor: align role gate with choose_item_vendor and avoid overlapping vendor_offers conflicts.
create or replace function choose_custom_vendor(p_item uuid, p_provider uuid, p_price numeric, p_variant text default 'Standard') returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  i case_items;
  c cases;
  pv providers;
  v_today date;
  v_variant text := coalesce(nullif(trim(p_variant), ''), 'Standard');
  v_existing vendor_offers;
  v_next date;
  v_to date;
  v_offer uuid;
begin
  if not has_role('agent', 'dispatcher', 'supervisor') then
    raise exception 'Not allowed for your role';
  end if;
  select * into i from case_items where id = p_item;
  if i.id is null or not can_see_case(i.case_id) then raise exception 'Item not found'; end if;
  select * into c from cases where id = i.case_id;
  select * into pv from providers where id = p_provider and workspace_id = c.workspace_id and active;
  if pv.id is null then raise exception 'Provider not found or inactive'; end if;
  if p_price is null or p_price < 0 then raise exception 'Enter a valid price'; end if;

  v_today := ws_today(c.workspace_id);

  -- Reuse active offer if one already exists today with the same price, otherwise end/replace the active overlap.
  select * into v_existing
  from vendor_offers
  where workspace_id = c.workspace_id
    and provider_id = p_provider
    and service_id = i.service_id
    and lower(trim(unit)) = lower(trim(i.unit))
    and coalesce(lower(trim(variant)), '') = lower(v_variant)
    and status = 'active'
    and effective_from <= v_today
    and (effective_to is null or effective_to > v_today)
  order by effective_from desc
  limit 1
  for update;

  if v_existing.id is not null and v_existing.price = round(p_price, 2) then
    v_offer := v_existing.id;
  else
    select min(effective_from) into v_next
    from vendor_offers
    where workspace_id = c.workspace_id
      and provider_id = p_provider
      and service_id = i.service_id
      and lower(trim(unit)) = lower(trim(i.unit))
      and coalesce(lower(trim(variant)), '') = lower(v_variant)
      and status in ('active', 'paused')
      and effective_from > v_today;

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

    insert into vendor_offers (workspace_id, provider_id, service_id, unit, price, variant, effective_from, effective_to, status, created_by)
    values (c.workspace_id, p_provider, i.service_id, i.unit, round(p_price, 2), v_variant, v_today, v_to, 'active', app_uid())
    returning id into v_offer;
  end if;

  return choose_item_vendor(p_item, v_offer, 'Assigned manually by agent');
end $$;
revoke all on function choose_custom_vendor(uuid, uuid, numeric, text) from public;
grant execute on function choose_custom_vendor(uuid, uuid, numeric, text) to caredesk_app;

select public.track_changes();
