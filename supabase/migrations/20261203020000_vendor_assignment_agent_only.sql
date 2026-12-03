-- Migration: 20261203020000_vendor_assignment_agent_only.sql
-- Vendor visibility + submission rules:
--   1. Vendor sees a case only after the agent explicitly assigns an item/vendor to them
--      (vendor_id set on case_items). Removed the legacy fallback that exposed
--      unassigned case lines to matching providers, and removed auto-routing of
--      unassigned items in route_case().
--   2. Only the agent can submit a case to a vendor (refer_case / choose_item_vendor);
--      coordinator/supervisor/medical_desk/client_manager can no longer do so.
--   3. When the case is on hold with the investigator/coordinator, agent edits
--      (including vendor assignment) are already blocked by on_hold RLS.

-- ---------- 1. refer_case: agent only ----------
create or replace function refer_case(p_case uuid, p_provider uuid, p_note text default null)
returns uuid
language plpgsql security definer set search_path = public as $$
declare c record; pv record; v_id uuid; u record;
begin
  if not has_role('agent') then raise exception 'Only the agent can submit a case to a vendor'; end if;
  select * into c from cases where id = p_case and workspace_id = me_ws();
  if not found or not can_see_case(p_case) then raise exception 'Case not found'; end if;
  if c.stage in ('closed','cancelled') then raise exception 'Case is %', c.stage; end if;
  select * into pv from providers where id = p_provider and workspace_id = c.workspace_id and active;
  if not found then raise exception 'Provider not found'; end if;
  insert into case_referrals (workspace_id, case_id, provider_id, categories, status, auto, created_by, last_note)
  values (c.workspace_id, p_case, pv.id, '{}', 'new', false, app_uid(), nullif(trim(p_note), ''))
  on conflict (case_id, provider_id) do update set status = case when case_referrals.status in ('cancelled','declined') then 'new' else case_referrals.status end,
    auto = false, last_note = coalesce(excluded.last_note, case_referrals.last_note), updated_at = now()
  returning id into v_id;
  perform log_interaction(p_case, 'system', 'internal', 'Lead transferred to ' || pv.name || ' (by hand)', nullif(trim(p_note), ''),
    null, jsonb_build_object('referral_id', v_id, 'provider', pv.code));
  for u in select id from profiles where provider_id = pv.id and active loop
    perform notify_user(u.id, 'New lead ' || c.case_no, coalesce(p_note, c.services_requested), '/leads', 'info');
  end loop;
  if pv.code <> 'SM' then perform sla_start(c.workspace_id, 'provider_accept', p_case, null, null); end if;
  return v_id;
end $$;
revoke all on function refer_case(uuid, uuid, text) from public;
grant execute on function refer_case(uuid, uuid, text) to caredesk_app;

-- ---------- 2. choose_item_vendor: agent only (coordinator no longer assigns vendors) ----------
create or replace function choose_item_vendor(p_item uuid, p_offer uuid, p_reason text default null)
returns jsonb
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
  if not has_role('agent') then raise exception 'Only the agent can assign a vendor'; end if;
  select * into i from case_items where id = p_item;
  if i.id is null or not can_see_case(i.case_id) then raise exception 'Item not found'; end if;
  if i.excluded then raise exception 'This item is dropped from the plan'; end if;

  select * into c from cases where id = i.case_id;
  if c.on_hold then
    raise exception 'Case is on hold with the investigator; the agent cannot assign a vendor while the investigator re-reviews requirements.';
  end if;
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
  if not v_serves then
    raise exception 'Vendor does not service this case zone';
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
revoke all on function choose_item_vendor(uuid, uuid, text) from public;
grant execute on function choose_item_vendor(uuid, uuid, text) to caredesk_app;

-- ---------- 2b. clear_item_vendor: block vendor un-assignment while case is on hold ----------
do $$
declare
  d text;
  pat text := '  select * into c from cases where id = i.case_id;' || chr(10) ||
    '  v_frozen := c.stage not in (''enquiry'',''pricing'') or c.signoff_at is not null;';
  rep text := pat || chr(10) ||
    '  if c.on_hold then' || chr(10) ||
    '    raise exception ''Case is on hold with the investigator; the agent cannot clear the vendor while the investigator re-reviews requirements.'';' || chr(10) ||
    '  end if;';
begin
  d := replace(coalesce(pg_get_functiondef('public.clear_item_vendor(uuid,text)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if d <> '' and (length(d) - length(replace(d, pat, rep))) / length(pat) = 1 then
    execute replace(d, pat, rep);
  end if;
end $$;

grant execute on function clear_item_vendor(uuid, text) to caredesk_app;

-- ---------- 3. route_case: remove auto-routing of unassigned items (section B) ----------
-- Referrals are now created only for vendors the agent explicitly chose (section A)
-- or via refer_case (agent only). Vendors no longer see cases they were not assigned to.
do $$
declare
  d text;
  pat text := chr(10) ||
    '  -- B. Items with NO vendor chosen (or if no case items exist, free-text requirements fallback)' || chr(10) ||
    '  select array_agg(distinct category) into v_unassigned_cats' || chr(10) ||
    '  from case_items' || chr(10) ||
    '  where case_id = p_case and not excluded and vendor_id is null;' || chr(10) ||
    chr(10) ||
    '  if not exists (select 1 from case_items where case_id = p_case and not excluded) then' || chr(10) ||
    '    v_unassigned_cats := categories_from_text(coalesce(c.services_requested, '') || '' '' || coalesce(c.additional_info, ''));' || chr(10) ||
    '  end if;' || chr(10) ||
    chr(10) ||
    '  if coalesce(array_length(v_unassigned_cats, 1), 0) > 0 then' || chr(10) ||
    '    for pr in' || chr(10) ||
    '      select * from providers' || chr(10) ||
    '      where workspace_id = c.workspace_id and active and categories && v_unassigned_cats' || chr(10) ||
    '        and not (id = any(v_routed_providers))' || chr(10) ||
    '    loop' || chr(10) ||
    '      v_cats := array(select unnest(v_unassigned_cats) intersect select unnest(pr.categories));' || chr(10) ||
    '      if coalesce(array_length(v_cats, 1), 0) > 0 then' || chr(10) ||
    '        v_routed_providers := array_append(v_routed_providers, pr.id);' || chr(10) ||
    chr(10) ||
    '        insert into case_referrals (workspace_id, case_id, provider_id, categories, status, auto, created_by, completed_at)' || chr(10) ||
    '        values (c.workspace_id, p_case, pr.id, v_cats,' || chr(10) ||
    '                case c.stage when ''closed'' then ''completed'' when ''cancelled'' then ''cancelled'' else ''new'' end,' || chr(10) ||
    '                true, app_uid(),' || chr(10) ||
    '                case when c.stage = ''closed'' then coalesce(c.closed_at, now()) end)' || chr(10) ||
    '        on conflict (case_id, provider_id) do update' || chr(10) ||
    '          set categories = excluded.categories,' || chr(10) ||
    '              status = case when case_referrals.status = ''cancelled'' and case_referrals.auto and c.stage not in (''closed'',''cancelled'')' || chr(10) ||
    '                            then ''new'' else case_referrals.status end,' || chr(10) ||
    '              updated_at = now()' || chr(10) ||
    '        returning id, (xmax = 0) into v_ref, v_new;' || chr(10) ||
    chr(10) ||
    '        if v_new and c.stage not in (''closed'',''cancelled'') then' || chr(10) ||
    '          v_svc := (select string_agg(initcap(x), '', '') from unnest(v_cats) x);' || chr(10) ||
    '          perform log_interaction(p_case, ''system'', ''internal'',' || chr(10) ||
    '            ''Lead transferred to '' || pr.name || '' · '' || coalesce(v_svc, ''Services''),' || chr(10) ||
    '            ''Shared: case ID, patient details, address and requirements. Call recordings are not shared.'', null,' || chr(10) ||
    '            jsonb_build_object(''referral_id'', v_ref, ''provider'', pr.code));' || chr(10) ||
    '          for u in select id from profiles where provider_id = pr.id and active loop' || chr(10) ||
    '            perform notify_user(u.id, ''New lead '' || c.case_no, v_svc, ''/leads'', ''info'');' || chr(10) ||
    '          end loop;' || chr(10) ||
    '          if pr.code <> ''SM'' then' || chr(10) ||
    '            perform sla_start(c.workspace_id, ''provider_accept'', p_case, null, null);' || chr(10) ||
    '          end if;' || chr(10) ||
    '        end if;' || chr(10) ||
    '      end if;' || chr(10) ||
    '    end loop;' || chr(10) ||
    '  end if;' || chr(10);
  rep text := '';
begin
  d := replace(coalesce(pg_get_functiondef('public.route_case(uuid)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if d <> '' and (length(d) - length(replace(d, pat, rep))) / length(pat) = 1 then
    execute replace(d, pat, rep);
  end if;
end $$;

revoke all on function route_case(uuid) from public;
grant execute on function route_case(uuid) to caredesk_app;

-- ---------- 4. items_read policy: vendor sees only lines assigned to them ----------
drop policy if exists items_read on case_items;
create policy items_read on case_items for select using (
  can_see_case(case_id) and (
    not (has_role('provider') or (has_role('field_staff') and me_provider() is not null))
    or (
      category not in ('lab','xray','ecg','visit')
      and (vendor_id is not null and vendor_id = me_provider())
    )
  )
);

-- ---------- 5. provider_portal: items list only shows assigned lines ----------
-- Best-effort patch: strip the unassigned-line fallback from the two item filters.
do $$
declare
  d text;
  pat text := '(i.vendor_id = r.provider_id or (i.vendor_id is null and i.category=any(r.categories)))';
  rep text := '(i.vendor_id = r.provider_id)';
begin
  d := replace(coalesce(pg_get_functiondef('public.provider_portal(uuid)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if d <> '' and (length(d) - length(replace(d, pat, rep))) / length(pat) = 2 then
    execute replace(d, pat, rep);
  end if;
end $$;

grant execute on function provider_portal(uuid) to caredesk_app;

select public.track_changes();
