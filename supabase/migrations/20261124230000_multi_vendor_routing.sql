-- Multi-vendor quotation flow: Phase 4 - Raise to chosen vendors (lead routing) + provider RLS
-- Routes each chosen vendor's items to a case_referral with only that vendor's categories.
-- Updates items_read policy so a vendor only sees lines where vendor_id = me_provider().
-- Scopes provider portal and work order planning to the referral's vendor lines.

-- 1. Update route_case() with multi-vendor routing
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

-- 2. Trigger item_route on case_items (also trigger on vendor_id updates)
create or replace function trg_item_route() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform route_case(coalesce(new.case_id, old.case_id));
  return null;
end $$;

drop trigger if exists item_route on case_items;
create trigger item_route after insert or delete or update of excluded, vendor_id on case_items
  for each row execute function trg_item_route();

-- 3. Trigger trg_case_route() on cases (route when entering booking)
create or replace function trg_case_route() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' and (new.services_requested is distinct from old.services_requested
                           or new.additional_info is distinct from old.additional_info
                           or (new.signoff_at is not null and old.signoff_at is null)) then
    perform route_case(new.id);
  end if;
  if tg_op = 'UPDATE' and new.stage is distinct from old.stage then
    if new.stage = 'cancelled' then
      update case_referrals set status = 'cancelled', updated_at = now()
       where case_id = new.id and status not in ('completed','declined','cancelled');
    else
      update case_referrals r set updated_at = now(), status = case new.stage
          when 'booking' then 'accepted' when 'deployment' then 'scheduled' when 'completion' then 'in_progress'
          when 'payment' then 'completed' when 'closure' then 'completed' when 'closed' then 'completed' else r.status end,
          completed_at = case when new.stage in ('payment','closure','closed') then coalesce(r.completed_at, now()) else r.completed_at end
       where r.case_id = new.id and r.status not in ('declined','cancelled')
         and exists (select 1 from providers pv where pv.id = r.provider_id and pv.code = 'SM');

      if new.stage = 'booking' then
        perform route_case(new.id);
      end if;
    end if;
  end if;
  return null;
end $$;

-- 4. Update items_read policy on case_items for provider visibility
-- Provider sees only lines where vendor_id = me_provider() (or legacy unassigned lines where category matches)
drop policy if exists items_read on case_items;
create policy items_read on case_items for select using (
  can_see_case(case_id) and (
    not (has_role('provider') or (has_role('field_staff') and me_provider() is not null))
    or (
      category not in ('lab','xray','ecg','visit')
      and (
        (vendor_id is not null and vendor_id = me_provider())
        or (vendor_id is null and category = any(me_provider_categories()))
      )
    )
  )
);

-- 5. Update provider_fulfilment_ready(), provider_portal() and plan_provider_job() to respect vendor_id
create or replace function provider_fulfilment_ready(p_referral uuid,p_complete boolean default false) returns boolean
language sql stable security definer set search_path=public as $$
  select not exists (
   select 1 from case_referrals r join case_items i on i.case_id=r.case_id
   where r.id=p_referral and not i.excluded and (i.vendor_id = r.provider_id or (i.vendor_id is null and i.category=any(r.categories)))
    and (select count(*) from partner_deployments d where d.referral_id=r.id and d.case_item_id=i.id
       and d.portal_managed and not d.issue_open
       and case when p_complete then d.status='returned' or (d.status='completed' and not d.return_required)
                else d.status in ('installed','active','completed','returned') end) <> i.qty
  ) and not exists (
   select 1 from partner_deployments d join case_items i on i.id=d.case_item_id
   where d.referral_id=p_referral and d.portal_managed and d.status<>'cancelled'
     and (d.issue_open or (i.excluded and not (d.status='returned' or (d.status='completed' and not d.return_required)))))
$$;

create or replace function provider_portal(p_referral uuid default null) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare v jsonb;
begin
 if not has_role('provider','field_staff','supervisor','coordinator','agent','client_manager','client_clinical','medical_desk') then raise exception 'Not allowed for your role'; end if;
 if p_referral is not null and not provider_portal_visible(p_referral) then raise exception 'Lead not found'; end if;
 with refs as (
  select r.*, c.case_no,c.patient_id,c.address,c.pincode,c.stage,c.signoff_at,c.care_type,c.coordinator_id,pv.active provider_active,pv.name provider_name
  from case_referrals r join cases c on c.id=r.case_id join providers pv on pv.id=r.provider_id
  where r.workspace_id=me_ws() and provider_portal_visible(r.id) and (p_referral is null or r.id=p_referral)
  order by r.updated_at desc,r.id limit 100
 ), jobs as (
  select d.*,i.service_name,i.unit,pr.full_name assigned_name,r.case_no,r.provider_name,r.provider_id,pt.full_name patient_name,r.address,r.pincode,
    (not r.provider_active or r.stage in ('closed','cancelled') or r.status in ('declined','cancelled') or i.excluded or (r.care_type='post_discharge' and r.signoff_at is null)) on_hold,
    provider_portal_manage(r.id) can_manage
  from refs r join partner_deployments d on d.referral_id=r.id
   join case_items i on i.id=d.case_item_id join patients pt on pt.id=r.patient_id
   left join profiles pr on pr.id=d.assigned_staff_id
  where d.portal_managed and (not has_role('field_staff') or d.assigned_staff_id=app_uid())
 )
 select jsonb_build_object(
 'leads',coalesce((select jsonb_agg(jsonb_build_object('id',r.id,'case_id',r.case_id,'case_no',r.case_no,
  'provider_name',r.provider_name,'provider_id',r.provider_id,'status',r.status,'scheduled_at',r.scheduled_at,
  'patient_name',pt.full_name,'can_manage',provider_portal_manage(r.id),
  'on_hold',not r.provider_active or r.stage in ('closed','cancelled') or r.status in ('declined','cancelled') or (r.care_type='post_discharge' and r.signoff_at is null),
  'required',(select coalesce(sum(i.qty),0) from case_items i where i.case_id=r.case_id and not i.excluded and (i.vendor_id = r.provider_id or (i.vendor_id is null and i.category=any(r.categories)))),
  'completed',(select count(*) from partner_deployments d where d.referral_id=r.id and d.portal_managed and not d.issue_open and (d.status='returned' or (d.status='completed' and not d.return_required))),
  'items',case when has_role('field_staff') then '[]'::jsonb else
    (select coalesce(jsonb_agg(jsonb_build_object('id',i.id,'name',i.service_name,'qty',i.qty,'unit',coalesce(i.unit,s.unit),'category',i.category,
      'planned',(select count(*) from partner_deployments d where d.referral_id=r.id and d.case_item_id=i.id and d.portal_managed and d.status<>'cancelled')) order by i.created_at),
      '[]'::jsonb) from case_items i join services s on s.id=i.service_id where i.case_id=r.case_id and not i.excluded and (i.vendor_id = r.provider_id or (i.vendor_id is null and i.category=any(r.categories)))) end)
   order by r.updated_at desc) from refs r join patients pt on pt.id=r.patient_id),'[]'::jsonb),
 'jobs',coalesce((select jsonb_agg(to_jsonb(j) order by j.scheduled_at,j.id) from (select * from jobs order by scheduled_at,id limit 500) j),'[]'::jsonb),
 'staff',case when has_role('field_staff') then '[]'::jsonb else coalesce((select jsonb_agg(jsonb_build_object('id',p.id,'name',p.full_name,'provider_id',p.provider_id) order by p.full_name)
  from profiles p where p.workspace_id=me_ws() and p.active and p.role='field_staff' and exists(select 1 from refs r where r.provider_id=p.provider_id and provider_portal_manage(r.id))),'[]'::jsonb) end,
 'events',coalesce((select jsonb_agg(to_jsonb(e) order by e.occurred_at desc,e.id desc) from
    (select ev.id,ev.deployment_id,ev.action,ev.from_status,ev.to_status,ev.note,ev.occurred_at,p.full_name actor_name
       from provider_fulfilment_events ev join jobs j on j.id=ev.deployment_id join profiles p on p.id=ev.actor_id
       order by ev.occurred_at desc,ev.id desc limit 200) e),'[]'::jsonb),
 'job_count',(select count(*) from jobs),'lead_limit',100) into v;
 return v;
end $$;

create or replace function plan_provider_job(p_referral uuid,p jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare r case_referrals;c cases;i case_items;pr profiles;ev provider_fulfilment_events;v_request uuid:=(p->>'request_id')::uuid;v_id uuid:=gen_random_uuid();v_type text:=p->>'resource_type';v_when timestamptz;v_end timestamptz;v_n int;
begin
 if not provider_portal_manage(p_referral) then raise exception 'Not allowed for your role'; end if;
 if jsonb_typeof(p) is distinct from 'object' or v_request is null then raise exception 'Request ID and a work-order object are required'; end if;
 select * into r from case_referrals where id=p_referral;
 select * into c from cases where id=r.case_id for update;
 select * into r from case_referrals where id=p_referral for update;
 select * into ev from provider_fulfilment_events where workspace_id=me_ws() and event_id=v_request;
 if ev.id is not null then
  if ev.action<>'planned' or ev.payload_hash<>md5(p::text) or not exists(select 1 from partner_deployments d where d.id=ev.deployment_id and d.referral_id=r.id) then
   raise exception 'Request ID already used with different data' using errcode='23505';
  end if;
  return (select jsonb_build_object('id',id,'version',version,'duplicate',true) from partner_deployments where id=ev.deployment_id);
 end if;
 if not exists(select 1 from providers where id=r.provider_id and active) or c.stage in ('closed','cancelled') or r.status not in ('accepted','scheduled','dispatched','in_progress') then raise exception 'Accept an active lead before planning fulfilment'; end if;
 if c.care_type='post_discharge' and c.signoff_at is null then raise exception 'Record the family sign-off first'; end if;
 select * into i from case_items where id=(p->>'case_item_id')::uuid and case_id=c.id and not excluded and (vendor_id = r.provider_id or (vendor_id is null and category=any(r.categories)));
 if i.id is null then raise exception 'Choose an included service on this provider lead'; end if;
 if v_type not in ('staff','equipment') or v_type is null then raise exception 'Choose staff or equipment'; end if;
 if (i.category in ('nursing','physio','eldercare') and v_type<>'staff')
    or (i.category in ('beds','equipment','consumables') and v_type<>'equipment') then raise exception 'Choose the resource type matching this service'; end if;
 v_when:=(p->>'scheduled_at')::timestamptz;v_end:=nullif(p->>'scheduled_end','')::timestamptz;
 if v_when is null or (v_end is not null and v_end<=v_when) then raise exception 'Choose a valid scheduled window'; end if;
 if v_type='staff' and v_end is null then raise exception 'Set the shift or visit end time'; end if;
 if nullif(p->>'assigned_staff_id','') is not null then
  select * into pr from profiles where id=(p->>'assigned_staff_id')::uuid and workspace_id=c.workspace_id and role='field_staff' and active and provider_id=r.provider_id for update;
  if pr.id is null then raise exception 'Choose active field staff from this provider'; end if;
 end if;
 if pr.id is not null and exists(select 1 from partner_deployments d where d.assigned_staff_id=pr.id and d.portal_managed
   and d.resource_type='staff' and v_type='staff' and d.status not in ('completed','returned','cancelled')
   and tstzrange(d.scheduled_at,d.scheduled_end,'[)') && tstzrange(v_when,v_end,'[)')) then raise exception 'This staff member already has an overlapping shift'; end if;
 select count(*) into v_n from partner_deployments where referral_id=r.id and case_item_id=i.id and status<>'cancelled';
 if v_n>=i.qty then raise exception 'Every agreed unit already has a work order'; end if;
 update case_referrals set fulfilment_managed=true where id=r.id;
 perform set_config('app.provider_job',v_id::text,true);
 insert into partner_deployments(id,workspace_id,case_id,referral_id,case_item_id,resource_type,status,portal_managed,assigned_staff_id,
  scheduled_at,scheduled_end,return_required,setup_required,equipment_model,staff_name,staff_ref,created_by)
 values(v_id,c.workspace_id,c.id,r.id,i.id,v_type,'scheduled',true,pr.id,v_when,v_end,
   v_type='equipment' and coalesce((p->>'return_required')::boolean,true),v_type='equipment' and coalesce((p->>'setup_required')::boolean,i.category<>'consumables'),left(p->>'equipment_model',200),pr.full_name,pr.id::text,app_uid());
 insert into provider_fulfilment_events(workspace_id,deployment_id,event_id,action,to_status,actor_id,payload_hash)
 values(c.workspace_id,v_id,v_request,'planned','scheduled',app_uid(),md5(p::text));
 if r.status='accepted' then perform update_referral(r.id,'scheduled',null,v_when); end if;
 if pr.id is not null then perform notify_user(pr.id,'New fulfilment job '||c.case_no,i.service_name,'/fulfilment','info'); end if;
 return jsonb_build_object('id',v_id,'version',1);
end $$;

-- 6. Grants
grant execute on function route_case(uuid) to caredesk_app;
grant execute on function provider_portal(uuid) to caredesk_app;
grant execute on function plan_provider_job(uuid, jsonb) to caredesk_app;

-- 7. Refresh change-tracking triggers
select public.track_changes();
