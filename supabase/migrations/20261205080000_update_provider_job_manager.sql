-- Allow manager field_staff to view/manage provider jobs even before staff assignment (Ship 3, Dec 2026).
-- Based on the current live definition (20261126200000_service_renewal), with one change only:
-- a field_staff who manages the provider portal (provider_portal_manage) may open a job that has no
-- assigned staff yet. Everything else (assigned-person fields, pickup_requested_at return path,
-- reached_patient_at, notifications) is unchanged from production.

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
  if d.id is null or not provider_portal_visible(d.referral_id) or (has_role('field_staff') and not provider_portal_manage(d.referral_id) and d.assigned_staff_id is distinct from app_uid()) then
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
      v_has_person := true;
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
    if not ((p_action = 'returned' and d.resource_type = 'equipment' and d.return_required
        and (c.stage = 'cancelled' or r.status = 'cancelled' or i.excluded or d.pickup_requested_at is not null)
        and d.status in ('delivered','installed','active','completed'))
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

revoke all on function update_provider_job(uuid,uuid,int,text,jsonb) from public;
grant execute on function update_provider_job(uuid,uuid,int,text,jsonb) to caredesk_app;

select public.track_changes();