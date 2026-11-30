-- Restrict category-based fallback auto-routing (Section B) strictly to SecondMedic (SM).
-- Partner vendors like BMM are never auto-routed by category; they only receive referrals when the agent explicitly assigns them (Section A) or refers them.

create or replace function route_case(p_case uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  c record;
  pr record;
  v_vid uuid;
  v_vendor_cats text[];
  v_unassigned_cats text[];
  v_cats text[];
  v_routed_providers uuid[] := '{}';
  v_new boolean;
  v_ref uuid;
  v_svc text;
  u record;
  r record;
begin
  if current_setting('app.routing', true) = 'off' then return; end if;
  select * into c from cases where id = p_case;
  if not found then return; end if;
  if c.care_type = 'post_discharge' and c.signoff_at is null then return; end if;

  -- A. Distinct chosen vendors on non-excluded items
  for v_vid in
    select distinct vendor_id
    from case_items
    where case_id = p_case and not excluded and vendor_id is not null
  loop
    select array_agg(distinct category) into v_vendor_cats
    from case_items
    where case_id = p_case and not excluded and vendor_id = v_vid;

    select * into pr from providers where id = v_vid and workspace_id = c.workspace_id and active;
    if pr.id is not null then
      v_routed_providers := array_append(v_routed_providers, pr.id);

      insert into case_referrals (workspace_id, case_id, provider_id, categories, status, auto, created_by, completed_at)
      values (c.workspace_id, p_case, pr.id, v_vendor_cats,
              case c.stage when 'closed' then 'completed' when 'cancelled' then 'cancelled' else 'new' end,
              true, app_uid(),
              case when c.stage = 'closed' then coalesce(c.closed_at, now()) end)
      on conflict (case_id, provider_id) do update
        set categories = excluded.categories,
            status = case when case_referrals.status = 'cancelled' and case_referrals.auto and c.stage not in ('closed','cancelled')
                          then 'new' else case_referrals.status end,
            updated_at = now()
      returning id, (xmax = 0) into v_ref, v_new;

      if v_new and c.stage not in ('closed','cancelled') then
        v_svc := (select string_agg(initcap(x), ', ') from unnest(v_vendor_cats) x);
        perform log_interaction(p_case, 'system', 'internal',
          'Lead transferred to ' || pr.name || ' · ' || coalesce(v_svc, 'Services'),
          'Shared: case ID, patient details, address and requirements. Call recordings are not shared.', null,
          jsonb_build_object('referral_id', v_ref, 'provider', pr.code));
        for u in select id from profiles where provider_id = pr.id and active loop
          perform notify_user(u.id, 'New lead ' || c.case_no, v_svc, '/leads', 'info');
        end loop;
        if pr.code <> 'SM' then
          perform sla_start(c.workspace_id, 'provider_accept', p_case, null, null);
        end if;
      end if;
    end if;
  end loop;

  -- B. Items with NO vendor chosen: auto-route fallback strictly to SecondMedic (SM)
  select array_agg(distinct category) into v_unassigned_cats
  from case_items
  where case_id = p_case and not excluded and vendor_id is null;

  if not exists (select 1 from case_items where case_id = p_case and not excluded) then
    v_unassigned_cats := categories_from_text(coalesce(c.services_requested, '') || ' ' || coalesce(c.additional_info, ''));
  end if;

  if coalesce(array_length(v_unassigned_cats, 1), 0) > 0 then
    for pr in
      select * from providers
      where workspace_id = c.workspace_id and active and code = 'SM' and categories && v_unassigned_cats
        and not (id = any(v_routed_providers))
    loop
      v_cats := array(select unnest(v_unassigned_cats) intersect select unnest(pr.categories));
      if coalesce(array_length(v_cats, 1), 0) > 0 then
        v_routed_providers := array_append(v_routed_providers, pr.id);

        insert into case_referrals (workspace_id, case_id, provider_id, categories, status, auto, created_by, completed_at)
        values (c.workspace_id, p_case, pr.id, v_cats,
                case c.stage when 'closed' then 'completed' when 'cancelled' then 'cancelled' else 'new' end,
                true, app_uid(),
                case when c.stage = 'closed' then coalesce(c.closed_at, now()) end)
        on conflict (case_id, provider_id) do update
          set categories = excluded.categories,
              status = case when case_referrals.status = 'cancelled' and case_referrals.auto and c.stage not in ('closed','cancelled')
                            then 'new' else case_referrals.status end,
            updated_at = now()
        returning id, (xmax = 0) into v_ref, v_new;

        if v_new and c.stage not in ('closed','cancelled') then
          v_svc := (select string_agg(initcap(x), ', ') from unnest(v_cats) x);
          perform log_interaction(p_case, 'system', 'internal',
            'Lead transferred to ' || pr.name || ' · ' || coalesce(v_svc, 'Services'),
            'Shared: case ID, patient details, address and requirements. Call recordings are not shared.', null,
            jsonb_build_object('referral_id', v_ref, 'provider', pr.code));
          for u in select id from profiles where provider_id = pr.id and active loop
            perform notify_user(u.id, 'New lead ' || c.case_no, v_svc, '/leads', 'info');
          end loop;
          if pr.code <> 'SM' then
            perform sla_start(c.workspace_id, 'provider_accept', p_case, null, null);
          end if;
        end if;
      end if;
    end loop;
  end if;

  -- C. Cancel referrals for providers that no longer have any items assigned to them on this case
  for r in
    select cr.id, cr.provider_id, cr.status, pv.name as provider_name
    from case_referrals cr
    join providers pv on pv.id = cr.provider_id
    where cr.case_id = p_case
      and not (cr.provider_id = any(v_routed_providers))
      and cr.status not in ('completed', 'cancelled', 'declined')
  loop
    update case_referrals
    set status = 'cancelled',
        last_note = case when r.status = 'new' then last_note else 'Vendor amended: line reassigned to another vendor' end,
        updated_at = now()
    where id = r.id;

    if r.status <> 'new' then
      perform log_interaction(p_case, 'system', 'internal',
        'Lead for ' || r.provider_name || ' cancelled (vendor amended)', null, null,
        jsonb_build_object('referral_id', r.id, 'provider_id', r.provider_id));
    end if;
  end loop;
end $$;

grant execute on function route_case(uuid) to caredesk_app;
select public.track_changes();
