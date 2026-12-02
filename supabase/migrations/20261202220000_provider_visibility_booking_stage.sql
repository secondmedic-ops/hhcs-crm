-- Providers must only see a case once it reaches the Assigned-person / Vendor stage (booking+).
-- Root cause: route_case() created case_referrals (and "New lead" notifications / provider_accept SLA)
-- as soon as an item got a vendor_id during pricing/enquiry, so the provider could see the case while
-- it was still an Investigator/Agent task. And can_see_case() let a provider see any case with a
-- non-cancelled referral regardless of stage.
-- Fix: (1) route_case() only creates referrals at booking+ stage; (2) can_see_case() provider clause
-- requires booking+ stage. Existing early referrals stay but are invisible until the case reaches booking.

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
  -- Only route to providers once the case is at the Assigned-person / Vendor stage (booking or later).
  -- During enquiry / pricing the case is still an Investigator / Agent task and must not be shared.
  if c.stage not in ('booking','deployment','completion','payment','closure','closed') then return; end if;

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

  -- B. Items with NO vendor chosen (or if no case items exist, free-text requirements fallback)
  select array_agg(distinct category) into v_unassigned_cats
  from case_items
  where case_id = p_case and not excluded and vendor_id is null;

  if not exists (select 1 from case_items where case_id = p_case and not excluded) then
    v_unassigned_cats := categories_from_text(coalesce(c.services_requested, '') || ' ' || coalesce(c.additional_info, ''));
  end if;

  if coalesce(array_length(v_unassigned_cats, 1), 0) > 0 then
    for pr in
      select * from providers
      where workspace_id = c.workspace_id and active and categories && v_unassigned_cats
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

create or replace function can_see_case(p_case uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from profiles me join cases c on c.id = p_case and c.workspace_id = me.workspace_id
    where me.id = app_uid() and me.active and (
      -- Senior roles always see everything
      me.role::text in ('supervisor','medical_desk','client_manager','client_clinical','administrator')
      -- Agent/telecaller: own created/owned cases, or recent unassigned
      or (me.role::text in ('agent','telecaller') and (
            c.created_by = me.id
            or c.owner_id = me.id
            or c.intake_agent_id = me.id
            or c.owner_id is null
            or (c.stage not in ('closed','cancelled') and c.created_at > now() - interval '2 days')))
      -- Investigator: cases they created + all SM cases + cases they investigate + discharge assessments
      or (me.role::text = 'investigator' and (
            c.created_by = me.id
            or not exists (select 1 from case_referrals r where r.case_id = c.id and r.status <> 'cancelled')
            or exists (select 1 from case_referrals r join providers pv on pv.id = r.provider_id
                        where r.case_id = c.id and pv.code = 'SM' and r.status <> 'cancelled')
            or c.investigator_id = me.id
            or exists (select 1 from discharge_assessments d where d.case_id = c.id and d.nurse_id = me.id and d.status <> 'cancelled')))
      -- Field staff: assigned visits (assignments OR discharge_assessments)
      or (me.role::text in ('field_staff','phlebotomist','nurse','physiotherapist','icu_nurse','eldercare_attendant','delivery_executive','doctor')
          and (
              exists (select 1 from assignments a where a.case_id = c.id and a.staff_id = me.id
                      and (a.status in ('assigned','en_route','started','checked_in','reached','collected','handed_to_lab')
                           or (a.status = 'completed' and a.checkout_at > now() - interval '12 hours')))
              or exists (select 1 from discharge_assessments d where d.case_id = c.id and d.nurse_id = me.id and d.status <> 'cancelled')
          ))
      -- Provider: their leads, but only once the case is at the Assigned-person / Vendor stage (booking+)
      or (me.role::text = 'provider'
          and c.stage in ('booking','deployment','completion','payment','closure','closed')
          and exists (select 1 from case_referrals r where r.case_id = c.id and r.provider_id = me.provider_id
                                                               and r.status <> 'cancelled'))
      -- Accounts: cases with payments
      or (me.role::text = 'accounts' and (
            exists (select 1 from payments py where py.case_id = c.id)
            or c.payment_status in ('paid', 'partial', 'unpaid', 'reconciled')))
      -- Lab staff: cases with samples
      or (me.role::text = 'lab_staff' and exists (select 1 from samples sm where sm.case_id = c.id))
      -- Manual hand-off: the specific user it was handed to
      or (c.pending_manual and c.pending_with_user = me.id)
    )
  )
$$;

grant execute on function can_see_case(uuid) to caredesk_app;