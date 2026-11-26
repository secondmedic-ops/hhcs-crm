-- Migration: 20261126170000_assigned_person_reached.sql
-- Ship 4: Provider fulfilment without field-staff logins (typed delivery / caregiver details),
-- confirm_assigned_person (agent or coordinator), Booking gate "Assigned person confirmed" (manpower only),
-- and Reached patient tracking (no GPS for providers).

-- =========================================================
-- 1. New columns on partner_deployments + v_deployments
-- =========================================================
alter table partner_deployments add column if not exists assigned_person_name text;
alter table partner_deployments add column if not exists assigned_person_phone text;
alter table partner_deployments add column if not exists assigned_person_role text;
alter table partner_deployments add column if not exists assigned_person_start date;
alter table partner_deployments add column if not exists assigned_confirmed_at timestamptz;
alter table partner_deployments add column if not exists assigned_confirmed_by uuid references profiles(id);
alter table partner_deployments add column if not exists reached_patient_at timestamptz;
alter table partner_deployments add column if not exists reached_confirmed_at timestamptz;
alter table partner_deployments add column if not exists reached_confirmed_by uuid references profiles(id);

do $$
declare v_def text;
begin
  if not exists (
    select 1 from pg_attribute
    where attrelid = 'v_deployments'::regclass and attname = 'assigned_person_name' and not attisdropped
  ) then
    v_def := rtrim(trim(pg_get_viewdef('v_deployments'::regclass, true)), ';');
    execute 'create or replace view v_deployments with (security_invoker = true) as select previous.*, '
      || 'd2.assigned_person_name, d2.assigned_person_phone, d2.assigned_person_role, d2.assigned_person_start, '
      || 'd2.assigned_confirmed_at, d2.assigned_confirmed_by, d2.reached_patient_at, d2.reached_confirmed_at, d2.reached_confirmed_by, '
      || 'i2.category as service_category '
      || 'from (' || v_def || ') previous '
      || 'join partner_deployments d2 on d2.id = previous.id '
      || 'left join case_items i2 on i2.id = d2.case_item_id';
  end if;
end $$;
grant select on v_deployments to caredesk_app;

create or replace function is_manpower_category(p_cat text) returns boolean
language sql immutable set search_path = public as $$
  select coalesce(p_cat, '') in ('nursing', 'physio', 'caretaker_attendant', 'eldercare', 'icu', 'homecare')
$$;
grant execute on function is_manpower_category(text) to caredesk_app;

-- =========================================================
-- 2. log_deployment: support typed person details without requiring field-staff login
-- =========================================================
create or replace function log_deployment(p_referral uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r record; pv record; d record;
  v_id uuid := nullif(p->>'id','')::uuid;
  v_status text; v_type text; v_item uuid;
  v_at timestamptz := coalesce(nullif(p->>'at','')::timestamptz, now());
  v_rank int; v_old int; v_label text;
  v_pname text; v_pphone text; v_prole text; v_pstart date;
begin
  select * into r from case_referrals where id = p_referral for update;
  if not found or r.workspace_id is distinct from me_ws() then raise exception 'Lead not found'; end if;
  select * into pv from providers where id = r.provider_id;
  if not (has_role('supervisor','client_manager','coordinator') or (has_role('provider') and r.provider_id = me_provider())) then
    raise exception 'Not allowed for your role';
  end if;
  if pv.code = 'SM' then raise exception 'SecondMedic work is logged as field visits and samples on the case'; end if;
  if r.status not in ('accepted','scheduled','dispatched','in_progress') then
    raise exception 'Accept the lead before logging staff or equipment (lead is %)', r.status;
  end if;
  v_status := coalesce(nullif(p->>'status',''), 'dispatched');
  if v_status not in ('dispatched','delivered','installed','active','returned','cancelled') then raise exception 'Unknown status %', v_status; end if;
  v_rank := array_position(array['dispatched','delivered','installed','active','returned'], v_status);

  select * into d from partner_deployments where id = v_id and referral_id = p_referral for update;
  if v_id is not null then
    if d.id is null then raise exception 'Work order not found'; end if;
    if d.status in ('returned','cancelled') then raise exception 'This work order is already %', d.status; end if;
    v_old := array_position(array['dispatched','delivered','installed','active','returned'], d.status);
    if v_status <> 'cancelled' and v_rank < v_old then raise exception 'Status cannot go back from % to %', d.status, v_status; end if;
    v_type := d.resource_type;
  else
    v_type := nullif(p->>'resource_type','');
    if v_type is null or v_type not in ('staff','equipment') then raise exception 'Choose staff or equipment'; end if;
  end if;

  v_item := coalesce(nullif(p->>'case_item_id','')::uuid, d.case_item_id);
  if v_item is not null and not exists (select 1 from case_items i where i.id = v_item and i.case_id = r.case_id and not i.excluded
                                        and (i.category = any(r.categories) or cardinality(r.categories) = 0)) then
    raise exception 'That item is not part of this lead';
  end if;

  v_pname  := coalesce(nullif(trim(p->>'assigned_person_name'),''), nullif(trim(p->>'staff_name'),''), d.assigned_person_name, d.staff_name);
  v_pphone := coalesce(nullif(trim(p->>'assigned_person_phone'),''), d.assigned_person_phone);
  v_prole  := coalesce(nullif(trim(p->>'assigned_person_role'),''), d.assigned_person_role);
  v_pstart := coalesce(nullif(p->>'assigned_person_start','')::date, d.assigned_person_start);

  if v_type = 'staff' and v_pname is null then raise exception 'Enter the assigned person name'; end if;
  if v_type = 'staff' and coalesce(nullif(trim(p->>'staff_ref'),''), v_pphone, d.staff_ref) is null then raise exception 'Enter the staff ID or phone number'; end if;
  if v_type = 'staff' and v_status in ('delivered','installed') then raise exception 'Staff go from dispatched to active (on duty)'; end if;
  if v_type = 'equipment' and v_status in ('delivered','installed','active')
     and coalesce(nullif(trim(p->>'equipment_serial'),''), d.equipment_serial) is null then
    raise exception 'Enter the equipment serial number';
  end if;

  if v_id is null then
    v_id := gen_random_uuid();
    perform set_config('app.provider_job', v_id::text, true);
    insert into partner_deployments (
      id, workspace_id, case_id, referral_id, case_item_id, resource_type, staff_name, staff_ref, shift,
      assigned_person_name, assigned_person_phone, assigned_person_role, assigned_person_start,
      equipment_model, equipment_serial, status, dispatched_at, delivered_at, installed_at, active_from, note, created_by
    ) values (
      v_id, r.workspace_id, r.case_id, p_referral, v_item, v_type, v_pname,
      coalesce(nullif(trim(p->>'staff_ref'),''), v_pphone),
      nullif(p->>'shift',''),
      v_pname, v_pphone, v_prole, v_pstart,
      nullif(trim(p->>'equipment_model'),''), nullif(trim(p->>'equipment_serial'),''), v_status, v_at,
      case when v_status in ('delivered','installed','active') and v_type = 'equipment' then v_at end,
      case when v_status in ('installed','active') and v_type = 'equipment' then v_at end,
      case when v_status = 'active' then v_at end, nullif(trim(p->>'note'),''), app_uid()
    ) returning * into d;
  else
    perform set_config('app.provider_job', d.id::text, true);
    update partner_deployments set status = v_status, case_item_id = v_item,
      staff_name = coalesce(v_pname, staff_name),
      staff_ref = coalesce(nullif(trim(p->>'staff_ref'),''), v_pphone, staff_ref),
      shift = coalesce(nullif(p->>'shift',''), shift),
      assigned_person_name = v_pname,
      assigned_person_phone = v_pphone,
      assigned_person_role = v_prole,
      assigned_person_start = v_pstart,
      equipment_model = coalesce(nullif(trim(p->>'equipment_model'),''), equipment_model),
      equipment_serial = coalesce(nullif(trim(p->>'equipment_serial'),''), equipment_serial),
      delivered_at = case when v_status in ('delivered','installed','active') and resource_type = 'equipment' then coalesce(delivered_at, v_at) else delivered_at end,
      installed_at = case when v_status in ('installed','active') and resource_type = 'equipment' then coalesce(installed_at, v_at) else installed_at end,
      active_from  = case when v_status = 'active' then coalesce(active_from, v_at) else active_from end,
      ended_at     = case when v_status in ('returned','cancelled') then v_at else ended_at end,
      note = coalesce(nullif(trim(p->>'note'),''), note), updated_at = now()
    where id = d.id returning * into d;
  end if;

  v_label := pv.name || ': ' || case v_type when 'staff' then coalesce(d.assigned_person_name, d.staff_name, 'staff') || coalesce(' (' || nullif(d.assigned_person_role,'') || ')', '')
      else coalesce(d.equipment_model, 'equipment') || coalesce(' · serial ' || d.equipment_serial, '') end
    || ' ' || case v_status when 'active' then case v_type when 'staff' then 'on duty' else 'in use' end else v_status end;
  perform log_interaction(r.case_id, 'system', 'internal', v_label, nullif(trim(p->>'note'),''), null,
    jsonb_build_object('referral_id', p_referral, 'deployment_id', d.id, 'status', v_status));

  if v_status in ('dispatched','delivered') and r.status in ('accepted','scheduled') then
    perform update_referral(p_referral, 'dispatched', null, null);
  elsif v_status in ('installed','active') and r.status in ('accepted','scheduled','dispatched') then
    perform update_referral(p_referral, 'in_progress', null, null);
  end if;
  return to_jsonb(d);
end $$;
grant execute on function log_deployment(uuid, jsonb) to caredesk_app;

-- =========================================================
-- 3. plan_provider_job & update_provider_job:
--    accept typed assigned_person_* without requiring field_staff login;
--    keep field_staff validation when neither login nor typed person provided.
-- =========================================================
create or replace function plan_provider_job(p_referral uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r case_referrals; c cases; i case_items; pr profiles; ev provider_fulfilment_events;
  v_request uuid := (p->>'request_id')::uuid;
  v_id uuid := gen_random_uuid();
  v_type text := p->>'resource_type';
  v_when timestamptz; v_end timestamptz; v_n int;
  v_pname text; v_pphone text; v_prole text; v_pstart date;
begin
  if not provider_portal_manage(p_referral) then raise exception 'Not allowed for your role'; end if;
  if jsonb_typeof(p) is distinct from 'object' or v_request is null then raise exception 'Request ID and a work-order object are required'; end if;
  select * into r from case_referrals where id = p_referral;
  select * into c from cases where id = r.case_id for update;
  select * into r from case_referrals where id = p_referral for update;
  select * into ev from provider_fulfilment_events where workspace_id = me_ws() and event_id = v_request;
  if ev.id is not null then
    if ev.action <> 'planned' or ev.payload_hash <> md5(p::text) or not exists(select 1 from partner_deployments d where d.id = ev.deployment_id and d.referral_id = r.id) then
      raise exception 'Request ID already used with different data' using errcode = '23505';
    end if;
    return (select jsonb_build_object('id', id, 'version', version, 'duplicate', true) from partner_deployments where id = ev.deployment_id);
  end if;
  if not exists(select 1 from providers where id = r.provider_id and active) or c.stage in ('closed','cancelled') or r.status not in ('accepted','scheduled','dispatched','in_progress') then
    raise exception 'Accept an active lead before planning fulfilment';
  end if;
  if c.care_type = 'post_discharge' and c.signoff_at is null then raise exception 'Record the family sign-off first'; end if;
  select * into i from case_items where id = (p->>'case_item_id')::uuid and case_id = c.id and not excluded and category = any(r.categories);
  if i.id is null then raise exception 'Choose an included service on this provider lead'; end if;
  if v_type not in ('staff','equipment') or v_type is null then raise exception 'Choose staff or equipment'; end if;
  if (is_manpower_category(i.category) and v_type <> 'staff')
     or (i.category in ('beds','equipment','consumables') and v_type <> 'equipment') then
    raise exception 'Choose the resource type matching this service';
  end if;

  v_when := (p->>'scheduled_at')::timestamptz;
  v_end := nullif(p->>'scheduled_end','')::timestamptz;
  if v_when is null or (v_end is not null and v_end <= v_when) then raise exception 'Choose a valid scheduled window'; end if;
  if v_type = 'staff' and v_end is null then raise exception 'Set the shift or visit end time'; end if;

  if nullif(p->>'assigned_staff_id','') is not null then
    select * into pr from profiles where id = (p->>'assigned_staff_id')::uuid and workspace_id = c.workspace_id and role = 'field_staff' and active and provider_id = r.provider_id for update;
    if pr.id is null then raise exception 'Choose active field staff from this provider'; end if;
  end if;
  if pr.id is not null and exists(select 1 from partner_deployments d where d.assigned_staff_id = pr.id and d.portal_managed
    and d.resource_type = 'staff' and v_type = 'staff' and d.status not in ('completed','returned','cancelled')
    and tstzrange(d.scheduled_at, d.scheduled_end, '[)') && tstzrange(v_when, v_end, '[)')) then
    raise exception 'This staff member already has an overlapping shift';
  end if;

  select count(*) into v_n from partner_deployments where referral_id = r.id and case_item_id = i.id and status <> 'cancelled';
  if v_n >= i.qty then raise exception 'Every agreed unit already has a work order'; end if;

  v_pname  := coalesce(nullif(trim(p->>'assigned_person_name'),''), pr.full_name);
  v_pphone := coalesce(nullif(trim(p->>'assigned_person_phone'),''), pr.phone);
  v_prole  := nullif(trim(p->>'assigned_person_role'),'');
  v_pstart := nullif(p->>'assigned_person_start','')::date;

  update case_referrals set fulfilment_managed = true where id = r.id;
  perform set_config('app.provider_job', v_id::text, true);
  insert into partner_deployments(
    id, workspace_id, case_id, referral_id, case_item_id, resource_type, status, portal_managed, assigned_staff_id,
    scheduled_at, scheduled_end, return_required, setup_required, equipment_model, staff_name, staff_ref,
    assigned_person_name, assigned_person_phone, assigned_person_role, assigned_person_start, created_by
  ) values (
    v_id, c.workspace_id, c.id, r.id, i.id, v_type, 'scheduled', true, pr.id, v_when, v_end,
    v_type = 'equipment' and coalesce((p->>'return_required')::boolean, true),
    v_type = 'equipment' and coalesce((p->>'setup_required')::boolean, i.category <> 'consumables'),
    left(p->>'equipment_model', 200), v_pname, coalesce(pr.id::text, v_pphone),
    v_pname, v_pphone, v_prole, v_pstart, app_uid()
  );
  insert into provider_fulfilment_events(workspace_id, deployment_id, event_id, action, to_status, actor_id, payload_hash)
  values (c.workspace_id, v_id, v_request, 'planned', 'scheduled', app_uid(), md5(p::text));
  if r.status = 'accepted' then perform update_referral(r.id, 'scheduled', null, v_when); end if;
  if pr.id is not null then perform notify_user(pr.id, 'New fulfilment job ' || c.case_no, i.service_name, '/fulfilment', 'info'); end if;
  return jsonb_build_object('id', v_id, 'version', 1);
end $$;
grant execute on function plan_provider_job(uuid, jsonb) to caredesk_app;

create or replace function update_provider_job(p_id uuid, p_event uuid, p_version int, p_action text, p jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  d partner_deployments; r case_referrals; c cases; i case_items; ev provider_fulfilment_events; pr profiles;
  v_manage boolean; v_to text; v_when timestamptz; v_end timestamptz;
  v_hash text := md5(jsonb_build_object('version', p_version, 'action', p_action, 'p', p)::text);
  v_aggregate text; v_result jsonb;
  v_pname text; v_pphone text; v_prole text; v_pstart date; v_has_person boolean;
begin
  if jsonb_typeof(p) is distinct from 'object' or p_event is null or p_version is null then
    raise exception 'Event ID and current job version are required';
  end if;
  select * into d from partner_deployments where id = p_id and workspace_id = me_ws() and portal_managed;
  if d.id is null or not provider_portal_visible(d.referral_id) or (has_role('field_staff') and d.assigned_staff_id is distinct from app_uid()) then
    raise exception 'Job not found';
  end if;
  select * into c from cases where id = d.case_id for update;
  select * into r from case_referrals where id = d.referral_id for update;
  select * into d from partner_deployments where id = p_id for update;
  v_manage := provider_portal_manage(r.id);
  if not (v_manage or (has_role('field_staff') and d.assigned_staff_id = app_uid()
     and exists(select 1 from profiles actor_profile where actor_profile.id = app_uid() and actor_profile.active and actor_profile.provider_id = r.provider_id and actor_profile.workspace_id = r.workspace_id))) then
    raise exception 'Only assigned field staff or the provider manager can update this job';
  end if;
  select * into ev from provider_fulfilment_events where deployment_id = p_id and event_id = p_event;
  if ev.id is not null then
    if ev.payload_hash <> v_hash then raise exception 'Event ID already used with different data' using errcode = '23505'; end if;
    return jsonb_build_object('id', d.id, 'version', d.version, 'status', d.status, 'duplicate', true);
  end if;
  if d.version <> p_version then raise exception 'Job changed; reload before updating' using errcode = '23505'; end if;
  if length(coalesce(p->>'note','')) > 2000 or length(coalesce(p->>'confirmed_by','')) > 200 or length(coalesce(p->>'equipment_serial','')) > 200 then
    raise exception 'Note or confirmation is too long';
  end if;
  select * into i from case_items where id = d.case_item_id;
  if p_action not in ('returned','cancelled','report_issue','resolve_issue') and
    (not exists(select 1 from providers where id = r.provider_id and active) or c.stage in ('closed','cancelled') or r.status in ('cancelled','declined','completed') or i.excluded or (c.care_type = 'post_discharge' and c.signoff_at is null)) then
    raise exception 'This job is on hold or the case is closed';
  end if;

  v_pname  := coalesce(nullif(trim(p->>'assigned_person_name'),''), d.assigned_person_name, d.staff_name);
  v_pphone := coalesce(nullif(trim(p->>'assigned_person_phone'),''), d.assigned_person_phone);
  v_prole  := coalesce(nullif(trim(p->>'assigned_person_role'),''), d.assigned_person_role);
  v_pstart := coalesce(nullif(p->>'assigned_person_start','')::date, d.assigned_person_start);
  v_has_person := (coalesce(v_pname, '') <> '' and coalesce(v_pphone, '') <> '');

  v_to := d.status;
  if p_action = 'assign' then
    if not v_manage or d.status <> 'scheduled' then raise exception 'Only a manager can assign a scheduled job'; end if;
    if nullif(p->>'assigned_staff_id','') is not null then
      select * into pr from profiles where id = (p->>'assigned_staff_id')::uuid and workspace_id = r.workspace_id and provider_id = r.provider_id and role = 'field_staff' and active for update;
      if pr.id is null then raise exception 'Choose active field staff from this provider'; end if;
      v_pname := coalesce(nullif(trim(p->>'assigned_person_name'),''), pr.full_name);
      v_pphone := coalesce(nullif(trim(p->>'assigned_person_phone'),''), pr.phone);
      if d.resource_type = 'staff' and exists(select 1 from partner_deployments x where x.id <> d.id and x.assigned_staff_id = pr.id and x.portal_managed
        and x.resource_type = 'staff' and x.status not in ('completed','returned','cancelled')
        and tstzrange(x.scheduled_at, x.scheduled_end, '[)') && tstzrange(d.scheduled_at, d.scheduled_end, '[)')) then
        raise exception 'This staff member already has an overlapping shift';
      end if;
    elsif not v_has_person then
      raise exception 'Enter the assigned person name and phone (or choose field staff)';
    end if;
  elsif p_action = 'reschedule' then
    if not v_manage or d.status <> 'scheduled' then raise exception 'Only a manager can reschedule a planned job'; end if;
    v_when := (p->>'scheduled_at')::timestamptz; v_end := nullif(p->>'scheduled_end','')::timestamptz;
    if v_when is null or (v_end is not null and v_end <= v_when) or (d.resource_type = 'staff' and v_end is null) then raise exception 'Choose a valid scheduled window'; end if;
    if d.assigned_staff_id is not null then perform 1 from profiles where id = d.assigned_staff_id for update; end if;
    if d.resource_type = 'staff' and exists(select 1 from partner_deployments x where x.id <> d.id and x.portal_managed and x.assigned_staff_id = d.assigned_staff_id
      and x.resource_type = 'staff' and x.status not in ('completed','returned','cancelled')
      and tstzrange(x.scheduled_at, x.scheduled_end, '[)') && tstzrange(v_when, v_end, '[)')) then
      raise exception 'This staff member already has an overlapping shift';
    end if;
  elsif p_action in ('report_issue','resolve_issue') then
    if p_action = 'resolve_issue' and not v_manage then raise exception 'A manager must resolve the issue'; end if;
    if nullif(trim(p->>'note'),'') is null then raise exception 'Record the problem or its resolution'; end if;
  elsif p_action = 'cancelled' then
    if not v_manage or nullif(trim(p->>'note'),'') is null or d.status in ('completed','returned','cancelled') then raise exception 'Manager cancellation needs a reason and an open work order'; end if;
    if d.resource_type = 'equipment' and d.status not in ('scheduled','dispatched') then raise exception 'Confirm physical equipment return instead of cancelling delivered equipment'; end if;
    if d.status not in ('scheduled','dispatched') and (nullif(trim(p->>'confirmed_by'),'') is null or not coalesce((p->>'handover_confirmed')::boolean, false)) then
      raise exception 'Confirm safe handover before stopping active care';
    end if;
    v_to := 'cancelled';
  else
    if not (
      exists(select 1 from profiles worker where worker.id = d.assigned_staff_id and worker.active and worker.role = 'field_staff' and worker.provider_id = r.provider_id and worker.workspace_id = r.workspace_id)
      or v_has_person
      or (p_action = 'returned' and v_manage)
    ) then
      raise exception 'Assign field staff from this provider with an active login (or type person name and phone) before dispatch';
    end if;
    if d.issue_open then raise exception 'Resolve the reported issue before continuing'; end if;
    if not ((p_action = 'returned' and d.resource_type = 'equipment' and d.return_required and (c.stage = 'cancelled' or r.status = 'cancelled' or i.excluded) and d.status in ('delivered','installed','active'))
      or case d.status when 'scheduled' then p_action = 'dispatched'
         when 'dispatched' then p_action = case when d.resource_type = 'staff' then 'arrived' else 'delivered' end
         when 'arrived' then p_action = 'active' when 'delivered' then p_action = case when d.setup_required then 'installed' when d.return_required then 'active' else 'completed' end
         when 'installed' then p_action = 'active' when 'active' then p_action = 'completed'
         when 'completed' then d.return_required and p_action = 'returned' else false end) then
      raise exception 'That work-order transition is not allowed';
    end if;
    if d.resource_type = 'equipment' and p_action = 'delivered' and nullif(trim(coalesce(p->>'equipment_serial', d.equipment_serial)),'') is null then
      raise exception 'Record the equipment serial number at delivery';
    end if;
    if p_action in ('completed','returned') and (nullif(trim(p->>'confirmed_by'),'') is null or not coalesce((p->>'handover_confirmed')::boolean, false)) then
      raise exception 'Record recipient confirmation and completed handover';
    end if;
    if p_action = 'completed' and d.scheduled_end > now() then raise exception 'The scheduled service period has not ended'; end if;
    v_to := p_action;
  end if;

  perform set_config('app.provider_job', d.id::text, true);
  update partner_deployments set status = v_to, version = version + 1, updated_at = now(),
    scheduled_at = case when p_action = 'reschedule' then v_when else scheduled_at end,
    scheduled_end = case when p_action = 'reschedule' then v_end else scheduled_end end,
    assigned_staff_id = case when p_action = 'assign' and pr.id is not null then pr.id else assigned_staff_id end,
    staff_name = case when p_action = 'assign' and resource_type = 'staff' then v_pname else coalesce(v_pname, staff_name) end,
    staff_ref = case when p_action = 'assign' and resource_type = 'staff' then coalesce(pr.id::text, v_pphone) else staff_ref end,
    assigned_person_name = v_pname,
    assigned_person_phone = v_pphone,
    assigned_person_role = v_prole,
    assigned_person_start = v_pstart,
    issue_open = case p_action when 'report_issue' then true when 'resolve_issue' then false else issue_open end,
    issue_note = case when p_action in ('report_issue','resolve_issue') then trim(p->>'note') else issue_note end,
    note = coalesce(nullif(trim(p->>'note'),''), note),
    equipment_serial = case when p_action = 'delivered' then coalesce(nullif(trim(p->>'equipment_serial'),''), equipment_serial) else equipment_serial end,
    confirmed_by = case when p_action = 'completed' or (p_action = 'cancelled' and d.status not in ('scheduled','dispatched')) then trim(p->>'confirmed_by') else confirmed_by end,
    return_confirmed_by = case when p_action = 'returned' then trim(p->>'confirmed_by') else return_confirmed_by end,
    dispatched_at = case when p_action = 'dispatched' then now() else dispatched_at end,
    arrived_at = case when p_action in ('arrived','delivered') then now() else arrived_at end,
    reached_patient_at = case when p_action in ('arrived','delivered') then coalesce(reached_patient_at, now()) else reached_patient_at end,
    delivered_at = case when p_action = 'delivered' then now() else delivered_at end,
    installed_at = case when p_action = 'installed' then now() else installed_at end,
    active_from = case when p_action = 'active' then now() else active_from end,
    completed_at = case when p_action = 'completed' then now() else completed_at end,
    ended_at = case when p_action in ('returned','cancelled') or (p_action = 'completed' and not return_required) then now() else ended_at end
  where id = d.id;

  insert into provider_fulfilment_events(workspace_id, deployment_id, event_id, action, from_status, to_status, actor_id, payload_hash, note)
  values (r.workspace_id, d.id, p_event, p_action, d.status, v_to, app_uid(), v_hash, nullif(trim(p->>'note'),''));
  perform log_interaction(r.case_id, 'system', 'internal', 'Provider fulfilment: ' || p_action, nullif(trim(p->>'note'),''), null,
    jsonb_build_object('referral_id', r.id, 'deployment_id', d.id, 'status', v_to));

  if p_action = 'report_issue' then
    if c.coordinator_id is not null then
      perform notify_user(c.coordinator_id, 'Fulfilment issue ' || c.case_no, coalesce(nullif(trim(p->>'note'),''), 'Review provider job'), '/cases/' || c.id, 'warn');
    elsif c.owner_id is not null then
      perform notify_user(c.owner_id, 'Fulfilment issue ' || c.case_no, coalesce(nullif(trim(p->>'note'),''), 'Review provider job'), '/cases/' || c.id, 'warn');
    else
      perform notify_role(r.workspace_id, 'coordinator', 'Fulfilment issue ' || c.case_no, 'Review provider job', '/fulfilment', 'warn');
    end if;
  end if;
  if p_action = 'assign' then
    if pr.id is not null then
      perform notify_user(pr.id, 'Fulfilment job assigned ' || c.case_no, i.service_name, '/fulfilment', 'info');
    end if;
    if c.owner_id is not null then
      perform notify_user(c.owner_id, 'Person assigned · ' || c.case_no, coalesce(v_pname, i.service_name), '/cases/' || c.id, 'info');
    end if;
    if c.coordinator_id is not null and c.coordinator_id is distinct from c.owner_id then
      perform notify_user(c.coordinator_id, 'Person assigned · ' || c.case_no, coalesce(v_pname, i.service_name), '/cases/' || c.id, 'info');
    end if;
  end if;
  if c.coordinator_id is not null and p_action not in ('report_issue','assign') then
    perform notify_user(c.coordinator_id, 'Provider progress ' || c.case_no, p_action, '/fulfilment', 'info');
  end if;

  if c.stage not in ('closed','cancelled') and r.status not in ('completed','declined','cancelled') and p_action not in ('assign','reschedule','report_issue','cancelled') then
    v_aggregate := case when provider_fulfilment_ready(r.id, true) then 'completed'
      when exists(select 1 from partner_deployments x where x.referral_id = r.id and x.portal_managed and x.status in ('active','completed','returned')) then 'in_progress'
      when exists(select 1 from partner_deployments x where x.referral_id = r.id and x.portal_managed and x.status in ('dispatched','arrived','delivered','installed')) then 'dispatched'
      else 'scheduled' end;
    if v_aggregate <> r.status or (v_aggregate = 'in_progress' and provider_fulfilment_ready(r.id, false)) then
      perform update_referral(r.id, v_aggregate, null, null);
    end if;
  end if;
  select jsonb_build_object('id', id, 'version', version, 'status', status, 'duplicate', false) into v_result from partner_deployments where id = d.id;
  return v_result;
end $$;
grant execute on function update_provider_job(uuid, uuid, integer, text, jsonb) to caredesk_app;

-- =========================================================
-- 4. confirm_assigned_person(p_deployment, p_note)
--    Owning agent or coordinator confirms assigned caregiver; notifies owner & coordinator.
-- =========================================================
create or replace function confirm_assigned_person(p_deployment uuid, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  d partner_deployments;
  c cases;
  r case_referrals;
  i case_items;
  pv providers;
  pt patients;
  w workspaces;
  v_uid uuid := app_uid();
  v_pname text;
  v_prole text;
  v_mobile text;
  v_vendor_phone text;
begin
  if not (has_role('agent', 'coordinator') or is_service()) then
    raise exception 'Only the owning agent or case coordinator can confirm the assigned person';
  end if;

  select * into d from partner_deployments where id = p_deployment and workspace_id = me_ws() for update;
  if not found then raise exception 'Deployment not found'; end if;

  select * into c from cases where id = d.case_id for update;
  if not found or not (is_service() or can_see_case(c.id)) then
    raise exception 'Case not found';
  end if;

  if not is_service() then
    if has_role('coordinator') and not (c.coordinator_id = v_uid or c.owner_id = v_uid) then
      raise exception 'Only the owning agent or case coordinator can confirm the assigned person';
    elsif has_role('agent') and not has_role('coordinator') and c.owner_id is distinct from v_uid then
      raise exception 'Only the owning agent or case coordinator can confirm the assigned person';
    end if;
  end if;

  v_pname := coalesce(nullif(trim(d.assigned_person_name), ''), nullif(trim(d.staff_name), ''));
  if v_pname is null then
    raise exception 'Provider must assign a person name before confirmation';
  end if;
  v_prole := coalesce(nullif(trim(d.assigned_person_role), ''), 'Caregiver');

  select * into r from case_referrals where id = d.referral_id;
  select * into i from case_items where id = d.case_item_id;
  select * into pv from providers where id = r.provider_id;
  select * into pt from patients where id = c.patient_id;
  select * into w from workspaces where id = c.workspace_id;

  perform set_config('app.provider_job', d.id::text, true);
  update partner_deployments set
    assigned_confirmed_at = coalesce(assigned_confirmed_at, now()),
    assigned_confirmed_by = coalesce(assigned_confirmed_by, v_uid),
    updated_at = now()
  where id = d.id returning * into d;

  perform log_interaction(c.id, 'system', 'internal',
    'Assigned person confirmed: ' || v_pname || ' (' || v_prole || ')',
    nullif(trim(p_note), ''), null,
    jsonb_build_object('deployment_id', d.id, 'person_name', v_pname, 'person_role', v_prole));

  if c.owner_id is not null and c.owner_id is distinct from v_uid then
    perform notify_user(c.owner_id, 'Assigned person confirmed · ' || c.case_no,
      v_pname || ' (' || v_prole || ')', '/cases/' || c.id, 'ok');
  end if;
  if c.coordinator_id is not null and c.coordinator_id is distinct from v_uid and c.coordinator_id is distinct from c.owner_id then
    perform notify_user(c.coordinator_id, 'Assigned person confirmed · ' || c.case_no,
      v_pname || ' (' || v_prole || ')', '/cases/' || c.id, 'ok');
  end if;

  v_mobile := coalesce(nullif(c.decision_maker_mobile, ''), nullif(c.caller_mobile, ''), pt.mobile);
  v_vendor_phone := coalesce(nullif(trim(pv.contact_phone), ''), nullif(trim(w.support_number), ''), '');

  return jsonb_build_object(
    'ok', true,
    'deployment_id', d.id,
    'case_id', c.id,
    'workspace_id', c.workspace_id,
    'patient_id', c.patient_id,
    'person_name', v_pname,
    'person_phone', coalesce(d.assigned_person_phone, ''),
    'person_role', v_prole,
    'vendor_desk_phone', v_vendor_phone,
    'patient_mobile', v_mobile,
    'assigned_confirmed_at', d.assigned_confirmed_at
  );
end $$;
grant execute on function confirm_assigned_person(uuid, text) to caredesk_app;

-- =========================================================
-- 5. provider_mark_reached & confirm_reached_patient
--    Provider marks "Reached patient" (time) per line; agent/coordinator confirms with family.
-- =========================================================
create or replace function provider_mark_reached(
  p_deployment uuid,
  p_reached_at timestamptz default now(),
  p_note text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  d partner_deployments;
  c cases;
  r case_referrals;
  pv providers;
  v_at timestamptz := coalesce(p_reached_at, now());
  v_who text;
begin
  select * into d from partner_deployments where id = p_deployment and workspace_id = me_ws() for update;
  if not found then raise exception 'Deployment not found'; end if;
  select * into r from case_referrals where id = d.referral_id;
  select * into c from cases where id = d.case_id;
  select * into pv from providers where id = r.provider_id;

  if not (
    (has_role('provider') and r.provider_id = me_provider())
    or (has_role('coordinator') and can_see_case(c.id))
    or has_role('supervisor')
  ) then
    raise exception 'Not allowed for your role';
  end if;

  perform set_config('app.provider_job', d.id::text, true);
  update partner_deployments set
    reached_patient_at = v_at,
    arrived_at = coalesce(arrived_at, v_at),
    updated_at = now()
  where id = d.id returning * into d;

  v_who := coalesce(nullif(trim(d.assigned_person_name),''), nullif(trim(d.staff_name),''), pv.name);
  perform log_interaction(c.id, 'system', 'internal',
    'Provider marked reached patient: ' || v_who || ' at ' || to_char(v_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI'),
    nullif(trim(p_note), ''), null,
    jsonb_build_object('deployment_id', d.id, 'reached_patient_at', v_at));

  if c.owner_id is not null then
    perform notify_user(c.owner_id, 'Staff reached patient · ' || c.case_no,
      v_who || ' reached patient', '/cases/' || c.id, 'info');
  end if;
  if c.coordinator_id is not null and c.coordinator_id is distinct from c.owner_id then
    perform notify_user(c.coordinator_id, 'Staff reached patient · ' || c.case_no,
      v_who || ' reached patient', '/cases/' || c.id, 'info');
  end if;

  return jsonb_build_object('ok', true, 'deployment_id', d.id, 'reached_patient_at', d.reached_patient_at);
end $$;
grant execute on function provider_mark_reached(uuid, timestamptz, text) to caredesk_app;

create or replace function confirm_reached_patient(p_deployment uuid, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  d partner_deployments;
  c cases;
  v_uid uuid := app_uid();
begin
  if not (has_role('agent', 'coordinator') or is_service()) then
    raise exception 'Only the owning agent or case coordinator can confirm patient arrival with the family';
  end if;
  select * into d from partner_deployments where id = p_deployment and workspace_id = me_ws() for update;
  if not found then raise exception 'Deployment not found'; end if;
  select * into c from cases where id = d.case_id;
  if not found or not can_see_case(c.id) then raise exception 'Case not found'; end if;

  if has_role('coordinator') and not (c.coordinator_id = v_uid or c.owner_id = v_uid) then
    raise exception 'Only the owning agent or case coordinator can confirm patient arrival with the family';
  elsif has_role('agent') and not has_role('coordinator') and c.owner_id is distinct from v_uid then
    raise exception 'Only the owning agent or case coordinator can confirm patient arrival with the family';
  end if;

  if d.reached_patient_at is null then
    raise exception 'Provider has not marked reached patient yet';
  end if;

  perform set_config('app.provider_job', d.id::text, true);
  update partner_deployments set
    reached_confirmed_at = coalesce(reached_confirmed_at, now()),
    reached_confirmed_by = coalesce(reached_confirmed_by, v_uid),
    updated_at = now()
  where id = d.id returning * into d;

  perform log_interaction(c.id, 'system', 'internal',
    'Arrival confirmed with family for ' || coalesce(nullif(trim(d.assigned_person_name),''), d.staff_name, 'staff'),
    nullif(trim(p_note), ''), null,
    jsonb_build_object('deployment_id', d.id, 'reached_confirmed_at', d.reached_confirmed_at));

  return jsonb_build_object('ok', true, 'deployment_id', d.id, 'reached_confirmed_at', d.reached_confirmed_at);
end $$;
grant execute on function confirm_reached_patient(uuid, text) to caredesk_app;

-- =========================================================
-- 6. case_gates: Booking adds "Assigned person confirmed" for manpower lines only
-- =========================================================
create or replace function case_gates(p_case uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  c cases;
  p patients;
  v_to case_stage;
  v_items int;
  v_lab int;
  v_has_manpower boolean;
  v_manpower_confirmed boolean;
  v_checked int;
  v_open_asg int;
  v_samples int;
  v_open_cmp int;
  v_ref_done boolean;
  v_dep_done boolean;
  v_svc_done boolean;
  v_pay_done boolean;
  v_has_esc boolean;
  v_needs_esc boolean;
  checks jsonb := '[]'::jsonb;
begin
  select * into c from cases where id = p_case;
  if not found then raise exception 'Case not found'; end if;
  select * into p from patients where id = c.patient_id;
  v_to := next_stage(c.stage);
  select count(*) filter (where not excluded), count(*) filter (where not excluded and category in ('lab','ecg','xray')) into v_items, v_lab from case_items where case_id = p_case;

  if c.stage = 'enquiry' then
    checks := jsonb_build_array(
      jsonb_build_object('label','Patient name and mobile', 'ok', p.full_name is not null and p.mobile is not null),
      jsonb_build_object('label','Services requested noted', 'ok', coalesce(c.services_requested,'') <> '' or v_items > 0),
      jsonb_build_object('label','Consent recorded', 'ok', p.consent_verbal_at is not null or p.consent_digital_at is not null),
      jsonb_build_object('label','Requirements reviewed by coordinator', 'ok', c.requirements_reviewed_at is not null));
    if c.care_type = 'post_discharge' then
      checks := checks || jsonb_build_array(
        jsonb_build_object('label','Interaction reason recorded', 'ok', c.intake_disposition = 'requirement_captured'),
        jsonb_build_object('label','Spoke with patient or decision-maker', 'ok', c.spoke_with in ('patient','decision_maker')),
        jsonb_build_object('label','Expected discharge date', 'ok', c.expected_discharge_on is not null),
        jsonb_build_object('label','On-site validation done, discharge ready', 'ok', c.validation_status = 'done'),
        jsonb_build_object('label','Recommended item list', 'ok', exists (select 1 from case_items i where i.case_id = p_case and i.recommended)));
    end if;
  elsif c.stage = 'pricing' then
    checks := jsonb_build_array(
      jsonb_build_object('label','At least one rate-card service', 'ok', v_items > 0),
      jsonb_build_object('label','Address and pincode', 'ok', coalesce(c.address,'') <> '' and coalesce(c.pincode,'') <> ''),
      jsonb_build_object('label','Discount approved (if above band)', 'ok', c.quote_status in ('approved','sent')),
      jsonb_build_object('label','Quote sent on approved template', 'ok', coalesce(c.quote_status = 'sent', false)),
      jsonb_build_object('label','Customer accepted', 'ok', coalesce(c.quote_response = 'accepted', false)));
    if c.care_type = 'post_discharge' then
      checks := checks || jsonb_build_array(
        jsonb_build_object('label','Family commercial sign-off', 'ok', c.signoff_at is not null));
    end if;
  elsif c.stage = 'booking' then
    v_has_manpower := exists (
      select 1 from case_items i
      where i.case_id = p_case and not i.excluded and is_manpower_category(i.category)
    );
    checks := jsonb_build_array(
      jsonb_build_object('label','Slot booked', 'ok', c.booked_slot is not null),
      jsonb_build_object('label','Address verified', 'ok', coalesce(c.address,'') <> ''),
      jsonb_build_object('label','Confirmation sent to patient', 'ok', c.booking_confirmed_at is not null),
      jsonb_build_object('label','Coordinator assigned', 'ok', c.coordinator_id is not null));
    if v_has_manpower then
      v_manpower_confirmed := not exists (
        select 1 from case_items i
        where i.case_id = p_case and not i.excluded and is_manpower_category(i.category)
          and not exists (
            select 1 from partner_deployments d
            where d.case_id = p_case and d.case_item_id = i.id
              and d.status <> 'cancelled' and d.assigned_confirmed_at is not null
          )
      );
      checks := checks || jsonb_build_array(
        jsonb_build_object('label','Assigned person confirmed', 'ok', v_manpower_confirmed));
    end if;
  elsif c.stage = 'deployment' then
    select count(*) into v_checked from assignments where case_id = p_case and status in ('checked_in', 'reached', 'collected', 'handed_to_lab', 'completed');
    checks := jsonb_build_array(
      jsonb_build_object('label','Field resource assigned', 'ok', exists(select 1 from assignments where case_id = p_case and status not in ('cancelled','reassigned'))),
      jsonb_build_object('label','Geo-tagged check-in at address', 'ok', v_checked > 0));
  elsif c.stage = 'completion' then
    select count(*) into v_open_asg from assignments where case_id = p_case and status not in ('completed','handed_to_lab','cancelled','reassigned');
    select count(*) into v_samples from samples where case_id = p_case and collected_at is not null;
    checks := jsonb_build_array(
      jsonb_build_object('label','All visits completed with patient sign-off', 'ok', v_open_asg = 0 and exists(select 1 from assignments where case_id = p_case and (status = 'completed' or status = 'handed_to_lab') and (patient_signoff or status = 'handed_to_lab'))),
      jsonb_build_object('label','Samples barcoded / ECG / X-ray captured', 'ok', v_samples > 0 or v_lab = 0));
  elsif c.stage = 'payment' then
    checks := jsonb_build_array(
      jsonb_build_object('label','Amount collected', 'ok', c.amount_collected >= c.total or c.payment_status = 'waived'),
      jsonb_build_object('label','Reconciled against gateway / bank', 'ok', c.payment_status in ('reconciled','waived') or c.total = 0));
  elsif c.stage = 'closure' then
    select count(*) into v_open_cmp from complaints where case_id = p_case and status in ('open','acknowledged');

    v_svc_done := (c.service_completed_at is not null);
    v_pay_done := (c.payment_status in ('reconciled', 'waived')) or (c.total <= c.amount_collected);
    v_ref_done := not exists (
      select 1 from case_referrals
      where case_id = p_case
        and (status in ('new', 'accepted', 'scheduled', 'dispatched') or status not in ('completed', 'declined', 'cancelled'))
    );
    v_dep_done := not exists (
      select 1 from partner_deployments
      where case_id = p_case and status = 'dispatched'
    );

    v_has_esc := exists (
      select 1 from escalations e join profiles rp on rp.id = e.resolved_by
      where e.case_id = p_case and e.status = 'resolved'
        and e.type in ('operational', 'billing')
        and e.resolution_notes is not null
        and rp.role in ('coordinator', 'supervisor', 'client_manager', 'administrator')
        and e.resolved_by is distinct from e.raised_by
    );

    v_needs_esc := (not v_svc_done) or (c.total > c.amount_collected and c.payment_status not in ('reconciled', 'waived'));

    checks := jsonb_build_array(
      jsonb_build_object('label','Report delivered', 'ok', c.report_status in ('delivered','na')),
      jsonb_build_object('label','No open complaints', 'ok', v_open_cmp = 0),
      jsonb_build_object('label','Feedback captured', 'ok', c.feedback_rating is not null),
      jsonb_build_object('label','Service completion', 'ok', v_svc_done or v_has_esc),
      jsonb_build_object('label','Zero pending referrals', 'ok', v_ref_done),
      jsonb_build_object('label','Equipment returned / active handover', 'ok', v_dep_done),
      jsonb_build_object('label','Payment settled or waived', 'ok', v_pay_done or v_has_esc)
    );

    if v_needs_esc or v_has_esc then
      checks := checks || jsonb_build_array(
        jsonb_build_object('label','Pending payment/service documented & supervisor approved', 'ok', v_has_esc)
      );
    end if;
  end if;

  return jsonb_build_object('stage', c.stage, 'next', v_to, 'checks', checks,
    'ready', not exists (select 1 from jsonb_array_elements(checks) x where (x->>'ok')::boolean = false));
end $$;
grant execute on function case_gates(uuid) to caredesk_app;

select public.track_changes();
