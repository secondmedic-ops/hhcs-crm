-- Field visit: the Agent assigns field staff after booking (not only the Investigator).
-- Also lets the Agent edit the provider-assigned person on a deployment (Assigned person & arrival panel).
-- assign_staff / reassign_staff: agent or supervisor assign field staff after booking; the investigator no longer does (user, 2 Dec 2026).
-- New set_assigned_person(): agent (case owner) / investigator / supervisor / provider (own) can edit
-- assigned_person_name / phone / role / start on a partner_deployment.

create or replace function assign_staff(
  p_case uuid,
  p_staff uuid,
  p_task text,
  p_eta timestamptz default null,
  p_backup_for uuid default null,
  p_role text default 'primary',
  p_override_reason text default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  c record;
  s record;
  v_existing record;
  v_existing_backup record;
  v_primary record;
  v_assignment_id uuid;
  v_role text := coalesce(p_role, 'primary');
  v_clash record;
  v_window_start timestamptz;
  v_window_end timestamptz;
begin
  if not has_role('agent','supervisor') then
    raise exception 'Only agents or supervisors assign field staff';
  end if;

  select * into c from cases where id = p_case for update;
  if not found then raise exception 'Case not found'; end if;
  if not can_see_case(p_case) then raise exception 'Case not found'; end if;

  select * into s from profiles where id = p_staff
    and role::text in ('field_staff', 'phlebotomist', 'nurse', 'physiotherapist', 'icu_nurse', 'eldercare_attendant', 'delivery_executive', 'doctor');
  if not found then raise exception 'Not a field staff member'; end if;

  if not s.active then
    raise exception 'Staff % is inactive', s.full_name;
  end if;

  -- Skill check: staff must have skill for task
  if p_task <> 'visit' then
    if not (
      s.role::text = 'field_staff' or
      (p_task = any(coalesce(s.skills, '{}'::text[]))) or
      (p_task = 'phlebotomy' and s.role::text = 'phlebotomist') or
      (p_task = 'nursing' and s.role::text in ('nurse', 'icu_nurse')) or
      (p_task = 'physio' and s.role::text = 'physiotherapist') or
      (p_task = 'icu_care' and s.role::text = 'icu_nurse') or
      (p_task = 'eldercare' and s.role::text = 'eldercare_attendant') or
      (p_task in ('delivery', 'pickup') and s.role::text = 'delivery_executive') or
      (p_task = 'doctor_visit' and s.role::text = 'doctor')
    ) then
      raise exception 'Staff % does not have skill for task %', s.full_name, p_task;
    end if;
  end if;

  if p_backup_for is not null then
    v_role := 'backup';
  end if;

  -- Primary duplicate / conflict check
  if v_role = 'primary' then
    select * into v_existing from assignments
    where case_id = p_case
      and task = p_task
      and status not in ('cancelled', 'reassigned', 'completed')
      and role = 'primary'
    for update;

    if found then
      if v_existing.staff_id = p_staff then
        -- Idempotent: same staff, update eta if provided
        if p_eta is not null and v_existing.eta is distinct from p_eta then
          update assignments set eta = p_eta where id = v_existing.id;
        end if;
        update cases set order_status = 'assigned' where id = p_case and order_status is distinct from 'assigned';
        return v_existing.id;
      else
        -- Duplicate attempted for same task with another person!
        raise exception '% is already assigned to %. Use Reassign.',
          initcap(p_task),
          (select full_name from profiles where id = v_existing.staff_id)
          using errcode = '23505';
      end if;
    end if;
  end if;

  -- Backup check
  if v_role = 'backup' then
    select * into v_primary from assignments
    where id = p_backup_for and status not in ('cancelled', 'reassigned', 'completed');
    if not found then
      raise exception 'Primary assignment not found or already closed';
    end if;

    if v_primary.staff_id = p_staff then
      raise exception 'Backup cannot be the same person as the primary';
    end if;

    select * into v_existing_backup from assignments
    where case_id = p_case
      and task = p_task
      and role = 'backup'
      and status not in ('cancelled', 'reassigned', 'completed')
    for update;

    if found then
      if v_existing_backup.staff_id = p_staff then
        return v_existing_backup.id;
      else
        raise exception 'A backup is already assigned for %: %',
          initcap(p_task),
          (select full_name from profiles where id = v_existing_backup.staff_id)
          using errcode = '23505';
      end if;
    end if;
  end if;

  -- Schedule clash check: booked slot ± 45 minutes / SLA window
  v_window_start := coalesce(p_eta, c.booked_slot, now()) - interval '45 minutes';
  v_window_end   := coalesce(p_eta, c.booked_slot, now()) + interval '45 minutes';

  select a.id, oc.case_no as other_case_no,
    case when a.eta between v_window_start and v_window_end then a.eta else oc.booked_slot end as clash_at
  into v_clash
  from assignments a
  join cases oc on oc.id = a.case_id
  where a.staff_id = p_staff
    and a.case_id <> p_case
    and a.status in ('assigned', 'en_route', 'started', 'checked_in', 'reached')
    and (
      (a.eta is not null and a.eta between v_window_start and v_window_end)
      or (oc.booked_slot is not null and oc.booked_slot between v_window_start and v_window_end)
    )
  limit 1;

  if found then
    if not has_role('supervisor') or coalesce(trim(p_override_reason), '') = '' then
      raise exception 'Staff clash: % already has an active visit for % at % (SLA overlap). Supervisor override with reason required.',
        s.full_name, v_clash.other_case_no, to_char(v_clash.clash_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI')
        using errcode = 'P0001';
    end if;
  end if;

  begin
    insert into assignments(
      workspace_id, case_id, staff_id, task, assigned_by, eta,
      window_start, window_end, backup_for, role, status, override_reason
    )
    values (
      c.workspace_id, p_case, p_staff, p_task, app_uid(), p_eta,
      coalesce(c.booked_slot, now()) - interval '2 hours',
      coalesce(c.booked_slot, now()) + interval '4 hours',
      p_backup_for, v_role, 'assigned', p_override_reason
    )
    returning id into v_assignment_id;
  exception
    when unique_violation then
      select a.*, p.full_name as existing_staff_name into v_existing
      from assignments a
      join profiles p on p.id = a.staff_id
      where a.case_id = p_case and a.task = p_task
        and a.status not in ('cancelled', 'reassigned', 'completed', 'handed_to_lab')
        and a.role = 'primary'
      limit 1;

      if v_existing.id is not null then
        raise exception '% is already assigned to %. Use Reassign.',
          initcap(replace(p_task, '_', ' ')), v_existing.existing_staff_name
          using errcode = '23505';
      else
        raise exception '% is already assigned. Use Reassign.', initcap(replace(p_task, '_', ' '))
          using errcode = '23505';
      end if;
  end;

  update cases set order_status = 'assigned' where id = p_case;

  perform log_interaction(p_case, 'field', 'internal',
    case when v_role = 'backup' then 'Backup assigned ' else 'Assigned ' end || s.full_name || ' (' || p_task || ')' ||
    coalesce(' · ETA ' || to_char(p_eta at time zone 'Asia/Kolkata','HH24:MI'), '') ||
    case when p_override_reason is not null then ' · Supervisor override: ' || p_override_reason else '' end, null);

  -- Notify assigned staff
  insert into notifications(workspace_id, user_id, kind, title, body, link)
  values (
    c.workspace_id, p_staff, 'field_assignment',
    'New ' || p_task || ' assignment · ' || c.case_no,
    'You have been assigned to ' || c.case_no || coalesce(' · ETA ' || to_char(p_eta at time zone 'Asia/Kolkata','HH24:MI'), ''),
    '/my-visits'
  );

  return v_assignment_id;
end $$;

create or replace function reassign_staff(
  p_case uuid,
  p_assignment uuid,
  p_staff uuid,
  p_reason text,
  p_eta timestamptz default null,
  p_note text default null,
  p_override_reason text default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  c record;
  s record;
  v_old record;
  v_assignment_id uuid;
  v_clash record;
  v_window_start timestamptz;
  v_window_end timestamptz;
  v_reason_label text;
begin
  if not has_role('agent','supervisor') then
    raise exception 'Only agents or supervisors assign field staff';
  end if;

  if coalesce(trim(p_reason), '') = '' then
    raise exception 'Reassignment reason is mandatory';
  end if;

  if p_reason = 'other' and coalesce(trim(p_note), '') = '' then
    raise exception 'Please specify a note for other reason';
  end if;

  select * into c from cases where id = p_case for update;
  if not found then raise exception 'Case not found'; end if;
  if not can_see_case(p_case) then raise exception 'Case not found'; end if;

  select * into v_old from assignments
  where id = p_assignment and case_id = p_case
  for update;
  if not found then raise exception 'Assignment not found'; end if;

  if v_old.status in ('cancelled', 'reassigned', 'completed') then
    raise exception 'Assignment is already %', v_old.status;
  end if;

  if v_old.staff_id = p_staff then
    raise exception 'Cannot reassign to the same staff member';
  end if;

  select * into s from profiles where id = p_staff
    and role::text in ('field_staff', 'phlebotomist', 'nurse', 'physiotherapist', 'icu_nurse', 'eldercare_attendant', 'delivery_executive', 'doctor');
  if not found then raise exception 'Not a field staff member'; end if;

  if not s.active then raise exception 'Staff % is inactive', s.full_name; end if;

  -- Skill check for new staff
  if v_old.task <> 'visit' then
    if not (
      s.role::text = 'field_staff' or
      (v_old.task = any(coalesce(s.skills, '{}'::text[]))) or
      (v_old.task = 'phlebotomy' and s.role::text = 'phlebotomist') or
      (v_old.task = 'nursing' and s.role::text in ('nurse', 'icu_nurse')) or
      (v_old.task = 'physio' and s.role::text = 'physiotherapist') or
      (v_old.task = 'icu_care' and s.role::text = 'icu_nurse') or
      (v_old.task = 'eldercare' and s.role::text = 'eldercare_attendant') or
      (v_old.task in ('delivery', 'pickup') and s.role::text = 'delivery_executive') or
      (v_old.task = 'doctor_visit' and s.role::text = 'doctor')
    ) then
      raise exception 'Staff % does not have skill for task %', s.full_name, v_old.task;
    end if;
  end if;

  -- Schedule clash check
  v_window_start := coalesce(p_eta, v_old.eta, c.booked_slot, now()) - interval '45 minutes';
  v_window_end   := coalesce(p_eta, v_old.eta, c.booked_slot, now()) + interval '45 minutes';

  select a.id, oc.case_no as other_case_no,
    case when a.eta between v_window_start and v_window_end then a.eta else oc.booked_slot end as clash_at
  into v_clash
  from assignments a
  join cases oc on oc.id = a.case_id
  where a.staff_id = p_staff
    and a.case_id <> p_case
    and a.status in ('assigned', 'en_route', 'started', 'checked_in', 'reached')
    and (
      (a.eta is not null and a.eta between v_window_start and v_window_end)
      or (oc.booked_slot is not null and oc.booked_slot between v_window_start and v_window_end)
    )
  limit 1;

  if found then
    if not has_role('supervisor') or coalesce(trim(p_override_reason), '') = '' then
      raise exception 'Staff clash: % already has an active visit for % at % (SLA overlap). Supervisor override with reason required.',
        s.full_name, v_clash.other_case_no, to_char(v_clash.clash_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI')
        using errcode = 'P0001';
    end if;
  end if;

  -- Mark old assignment reassigned
  update assignments set
    status = 'reassigned',
    reassign_reason = p_reason,
    reassign_note = p_note
  where id = v_old.id;

  -- Insert new assignment
  insert into assignments(
    workspace_id, case_id, staff_id, task, assigned_by, eta,
    window_start, window_end, backup_for, role, status, override_reason,
    tests_list, fasting_required, tube_count
  )
  values (
    c.workspace_id, p_case, p_staff, v_old.task, app_uid(), coalesce(p_eta, v_old.eta),
    v_old.window_start, v_old.window_end, v_old.backup_for, 'primary', 'assigned', p_override_reason,
    v_old.tests_list, v_old.fasting_required, v_old.tube_count
  )
  returning id into v_assignment_id;

  v_reason_label := case p_reason
    when 'staff_unavailable' then 'Staff unavailable'
    when 'patient_request' then 'Patient request'
    when 'no_show' then 'No-show'
    else coalesce(p_note, 'Other')
  end;

  -- Case timeline & audit log
  perform log_interaction(p_case, 'field', 'internal',
    'Reassigned ' || v_old.task || ' from ' || (select full_name from profiles where id = v_old.staff_id) ||
    ' to ' || s.full_name || ' · Reason: ' || v_reason_label ||
    case when p_note is not null and p_reason <> 'other' then ' (' || p_note || ')' else '' end ||
    case when p_override_reason is not null then ' · Supervisor override: ' || p_override_reason else '' end, null);

  -- Notify previous staff
  insert into notifications(workspace_id, user_id, kind, title, body, link)
  values (
    c.workspace_id, v_old.staff_id, 'field_assignment',
    'Visit reassigned · ' || c.case_no,
    'Your ' || v_old.task || ' assignment for ' || c.case_no || ' has been reassigned (' || v_reason_label || ').',
    '/my-visits'
  );

  -- Notify new staff
  insert into notifications(workspace_id, user_id, kind, title, body, link)
  values (
    c.workspace_id, p_staff, 'field_assignment',
    'New ' || v_old.task || ' assignment · ' || c.case_no,
    'You have been reassigned to ' || c.case_no || coalesce(' · ETA ' || to_char(coalesce(p_eta, v_old.eta) at time zone 'Asia/Kolkata','HH24:MI'), ''),
    '/my-visits'
  );

  return v_assignment_id;
end $$;

grant execute on function assign_staff(uuid, uuid, text, timestamptz, uuid, text, text) to caredesk_app;
grant execute on function reassign_staff(uuid, uuid, uuid, text, timestamptz, text, text) to caredesk_app;

-- Edit the provider-assigned person on a work order (Assigned person & arrival panel).
create or replace function set_assigned_person(p_deployment uuid, p jsonb default '{}'::jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  d record; r record; c record;
  v_name text; v_phone text; v_role text; v_start date;
begin
  select * into d from partner_deployments where id = p_deployment for update;
  if not found then raise exception 'Work order not found'; end if;
  select * into r from case_referrals where id = d.referral_id;
  select * into c from cases where id = d.case_id;
  if not (has_role('supervisor','client_manager','investigator')
          or (has_role('agent') and c.owner_id = app_uid())
          or (has_role('provider') and r.provider_id = me_provider())) then
    raise exception 'Not allowed for your role';
  end if;
  if d.status in ('returned','cancelled') then raise exception 'This work order is already %', d.status; end if;

  v_name  := nullif(trim(p->>'assigned_person_name'),'');
  v_phone := nullif(trim(p->>'assigned_person_phone'),'');
  v_role  := nullif(trim(p->>'assigned_person_role'),'');
  v_start := nullif(p->>'assigned_person_start','')::date;
  if v_name is null then raise exception 'Enter the assigned person name'; end if;

  update partner_deployments set
    assigned_person_name  = v_name,
    assigned_person_phone = v_phone,
    assigned_person_role  = v_role,
    assigned_person_start = v_start,
    staff_name = v_name
  where id = p_deployment;

  perform log_interaction(d.case_id, 'field', 'internal',
    'Assigned person updated: ' || v_name || coalesce(' (' || v_role || ')',''), null);

  return jsonb_build_object('ok', true, 'deployment_id', p_deployment, 'assigned_person_name', v_name);
end $$;

grant execute on function set_assigned_person(uuid, jsonb) to caredesk_app;