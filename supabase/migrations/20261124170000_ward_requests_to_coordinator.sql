-- Ward requests go to a Care Coordinator, not the agent desk.
-- A hospital doctor's request (doctor_raise_requirement) used to land unowned in the agent queue with role-wide
-- notifications to agents and coordinators. Now it is given at once to one active coordinator of the workspace
-- (the one with the fewest open cases as coordinator, then by name), who becomes both coordinator and owner, so it
-- leaves the agents' unowned queue. That coordinator gets one notification with the ward, bed and priority.
-- No active coordinator: the case stays unowned and coordinators and supervisors get the role notification.
-- Open ward requests without a coordinator are assigned the same way (backfill at the end).

-- ---------- picks and sets the coordinator; internal, called by doctor_raise_requirement and the backfill ----------
create or replace function assign_ward_coordinator(p_case uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare c record; v_coord uuid; v_name text;
begin
  select id, workspace_id, coordinator_id into c from cases where id = p_case for update;
  if not found then return null; end if;
  if c.coordinator_id is not null then return c.coordinator_id; end if;

  select p.id, p.full_name into v_coord, v_name
  from profiles p
  where p.workspace_id = c.workspace_id and p.role = 'coordinator' and p.active
  order by (select count(*) from cases x where x.coordinator_id = p.id and x.stage not in ('closed','cancelled')),
           p.full_name, p.id
  limit 1;
  if v_coord is null then return null; end if;

  update cases set coordinator_id = v_coord, owner_id = coalesce(owner_id, v_coord) where id = p_case;
  perform log_interaction(p_case, 'system', 'internal', 'Ward request assigned to Care Coordinator ' || v_name, null, null,
    jsonb_build_object('coordinator_id', v_coord, 'coordinator_name', v_name));
  return v_coord;
end $$;
revoke execute on function assign_ward_coordinator(uuid) from public;

-- ---------- doctor_raise_requirement: same intake, then the coordinator ----------
create or replace function doctor_raise_requirement(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_loc record;
  v_payload jsonb;
  v_res jsonb;
  v_case_id uuid;
  v_case_no text;
  v_pat_id uuid;
  v_dup_no text;
  v_doc_name text;
  v_doc_phone text;
  v_req_text text;
  v_priority text;
  v_bed text;
  v_pat_name text;
  v_mrn text;
  v_dm_name text;
  v_dm_mobile text;
  v_dm_rel text;
  v_dm_rel_other text;
  v_services_requested text;
  v_valid_sids uuid[];
  v_branch text;
  v_building text;
  v_floor text;
  v_ward text;
  v_block text;
  v_coord uuid;
  v_body text;
begin
  perform set_config('app.rpc', 'on', true);
  if not has_role('ward_doctor') then
    raise exception 'Only hospital doctors can raise ward requests';
  end if;

  if nullif(p->>'location_id', '') is not null then
    select * into v_loc from hospital_locations
    where id = (p->>'location_id')::uuid and workspace_id = me_ws() and active;
    if not found then
      raise exception 'Pick the patient''s ward';
    end if;
    v_branch := v_loc.branch;
    v_building := v_loc.building;
    v_floor := v_loc.floor;
    v_ward := v_loc.ward;
  else
    v_building := coalesce(nullif(trim(p->>'building'), ''), nullif(trim(p->>'hospital_building'), ''));
    v_floor := coalesce(nullif(trim(p->>'floor'), ''), nullif(trim(p->>'hospital_floor'), ''));
    v_ward := coalesce(nullif(trim(p->>'ward'), ''), nullif(trim(p->>'hospital_ward'), ''));
    v_block := coalesce(nullif(trim(p->>'block'), ''), nullif(trim(p->>'hospital_block'), ''));
    v_branch := coalesce(nullif(trim(p->>'branch'), ''), 'Mahim');
    if v_ward is null and v_building is null then
      raise exception 'Pick the patient''s ward';
    end if;
  end if;

  v_building := coalesce(nullif(trim(p->>'building'), ''), nullif(trim(p->>'hospital_building'), ''), v_building);
  v_floor := coalesce(nullif(trim(p->>'floor'), ''), nullif(trim(p->>'hospital_floor'), ''), v_floor);
  v_ward := coalesce(nullif(trim(p->>'ward'), ''), nullif(trim(p->>'hospital_ward'), ''), v_ward);
  v_block := coalesce(nullif(trim(p->>'block'), ''), nullif(trim(p->>'hospital_block'), ''), v_block);
  v_branch := coalesce(nullif(trim(p->>'branch'), ''), v_branch, 'Mahim');

  v_bed := trim(coalesce(p->>'bed', ''));
  if length(v_bed) < 1 or length(v_bed) > 20 or v_bed !~ '^[A-Za-z0-9 /-]+$' then
    raise exception 'Enter the bed number';
  end if;

  v_pat_name := trim(coalesce(p->'patient'->>'full_name', ''));
  if length(v_pat_name) < 2 or length(v_pat_name) > 120 then
    raise exception 'Enter the patient''s full name';
  end if;

  v_mrn := trim(coalesce(p->'patient'->>'mrn', ''));
  if v_mrn = '' then
    raise exception 'Enter the patient''s MRN or IP number';
  end if;

  if nullif(p->'patient'->>'age', '') is not null then
    if (p->'patient'->>'age')::int < 0 or (p->'patient'->>'age')::int > 120 then
      raise exception 'Age must be between 0 and 120';
    end if;
  end if;

  if nullif(p->'patient'->>'gender', '') is not null
     and lower(trim(p->'patient'->>'gender')) not in ('male', 'female', 'other') then
    raise exception 'Gender must be male, female or other';
  end if;

  v_dm_name := trim(coalesce(p->>'decision_maker_name', ''));
  v_dm_mobile := norm_mobile(p->>'decision_maker_mobile');
  if v_dm_name = '' or v_dm_mobile is null or length(v_dm_mobile) <> 13 or left(v_dm_mobile, 3) <> '+91' then
    raise exception 'Enter a valid 10-digit family mobile';
  end if;
  v_dm_rel := nullif(trim(coalesce(p->>'decision_maker_relation', '')), '');
  v_dm_rel_other := nullif(trim(coalesce(p->>'decision_maker_relation_other', '')), '');

  if coalesce((p->>'family_agreed')::boolean, false) is not true then
    raise exception 'Confirm the family agrees to be called by HHCS';
  end if;

  v_req_text := coalesce(nullif(trim(coalesce(p->>'requirements', '')), ''), nullif(trim(coalesce(p->>'other_requirements', '')), ''), nullif(trim(coalesce(p->>'clinical_notes', '')), ''));
  select array_agg(id) into v_valid_sids from services
  where workspace_id = me_ws() and active
    and id in (select (jsonb_array_elements_text(coalesce(p->'service_ids', '[]'::jsonb)))::uuid);

  if (v_valid_sids is null or array_length(v_valid_sids, 1) = 0) and v_req_text is null then
    raise exception 'Add at least one requirement';
  end if;

  v_priority := lower(trim(coalesce(p->>'priority', 'routine')));
  if v_priority not in ('routine', 'urgent') then
    v_priority := 'routine';
  end if;

  select c.case_no into v_dup_no
  from cases c
  join patients pt on pt.id = c.patient_id
  where c.workspace_id = me_ws()
    and c.referring_doctor_id = app_uid()
    and lower(pt.mrn) = lower(v_mrn)
    and c.stage not in ('closed', 'cancelled')
    and c.created_at > now() - interval '24 hours'
  limit 1;
  if v_dup_no is not null then
    raise exception 'You already raised a request for this patient today: %', v_dup_no;
  end if;

  select full_name, phone into v_doc_name, v_doc_phone from profiles where id = app_uid();

  if v_req_text is not null then
    v_services_requested := v_req_text;
  else
    select string_agg(name, ', ' order by name) into v_services_requested
    from services where id = any(v_valid_sids);
  end if;

  v_payload := jsonb_build_object(
    'workspace_id', me_ws(),
    'patient', jsonb_build_object(
      'full_name', v_pat_name,
      'mrn', v_mrn,
      'age', nullif(p->'patient'->>'age', ''),
      'gender', nullif(p->'patient'->>'gender', ''),
      'mobile', v_dm_mobile
    ),
    'caller_name', v_doc_name,
    'caller_relation', 'doctor',
    'caller_mobile', v_doc_phone,
    'decision_maker_name', v_dm_name,
    'decision_maker_relation', v_dm_rel,
    'decision_maker_relation_other', v_dm_rel_other,
    'decision_maker_mobile', v_dm_mobile,
    'source_channel', 'referral',
    'referral_subtype', 'Doctor',
    'care_type', 'post_discharge',
    'intake_disposition', 'requirement_captured',
    'action_taken', 'Requirement raised by hospital doctor from the ward',
    'priority', v_priority,
    'branch', v_branch,
    'hospital_name', 'P. D. Hinduja Hospital, ' || coalesce(v_branch, 'Mahim'),
    'hospital_building', v_building,
    'hospital_floor', v_floor,
    'hospital_block', v_block,
    'hospital_ward', v_ward,
    'hospital_room', null,
    'hospital_bed', v_bed,
    'treating_doctor', v_doc_name,
    'services_requested', v_services_requested,
    'clinical_notes', nullif(trim(coalesce(p->>'clinical_notes', '')), ''),
    'additional_info', nullif(trim(coalesce(p->>'additional_info', '')), ''),
    'service_ids', coalesce(p->'service_ids', '[]'::jsonb),
    'service_days', coalesce(p->'service_days', '{}'::jsonb),
    'staff_counts', coalesce(p->'staff_counts', '{}'::jsonb),
    'items', coalesce(p->'items', '[]'::jsonb),
    'expected_discharge_on', p->>'expected_discharge_on',
    'requested_service_start_on', p->>'requested_service_start_on',
    'requested_service_end_on', p->>'requested_service_end_on',
    'consent', false
  );

  perform set_config('app.doctor_intake', 'on', true);
  v_res := create_enquiry(v_payload);
  perform set_config('app.doctor_intake', 'off', true);

  v_case_id := (v_res->>'case_id')::uuid;
  v_case_no := v_res->>'case_no';
  v_pat_id := (v_res->>'patient_id')::uuid;

  update patients set mrn = v_mrn where id = v_pat_id and (mrn is null or mrn like 'P-%');

  update cases set
    owner_id = null,
    branch = coalesce(v_branch, branch),
    hospital_building = v_building,
    hospital_floor = v_floor,
    hospital_block = v_block,
    hospital_ward = v_ward,
    hospital_bed = v_bed,
    hospital_location_id = nullif(p->>'location_id', '')::uuid,
    referring_doctor_id = app_uid(),
    hospital_room = null
  where id = v_case_id;


  perform log_interaction(
    v_case_id,
    'referral',
    'inbound',
    'Ward request from Dr ' || coalesce(v_doc_name, 'Doctor') || ' · ' || coalesce(v_branch, 'Mahim') || ', ' || coalesce(v_building, '') || ', ' || coalesce(v_floor, '') || ', ' || coalesce(v_ward, '') || ', bed ' || v_bed,
    null
  );
  perform log_interaction(
    v_case_id,
    'note',
    'internal',
    'Family agreed to be called (doctor confirmed)',
    null
  );

  -- Hand the case to a coordinator. No patient name or phone in any notification.
  v_body := coalesce(v_branch, 'Mahim') || ' · ' || coalesce(v_ward, '') || ' · bed ' || v_bed || ' · ' || v_priority;
  v_coord := assign_ward_coordinator(v_case_id);
  if v_coord is not null then
    -- the case_assignment trigger already told the coordinator; that one notice carries the ward details instead
    update notifications set kind = 'doctor_request', title = 'New ward request · ' || v_case_no, body = v_body
     where user_id = v_coord and link = '/cases/' || v_case_id and kind = 'case_assignment';
  else
    insert into notifications(workspace_id, user_id, role, kind, title, body, link)
    values
      (me_ws(), null, 'coordinator', 'doctor_request', 'New ward request · ' || v_case_no, v_body, '/cases/' || v_case_id),
      (me_ws(), null, 'supervisor', 'doctor_request', 'New ward request · ' || v_case_no, v_body, '/cases/' || v_case_id);
  end if;

  return jsonb_build_object(
    'case_id', v_case_id,
    'case_no', v_case_no,
    'patient_id', v_pat_id,
    'coordinator_id', v_coord
  );
end $$;
grant execute on function doctor_raise_requirement(jsonb) to caredesk_app;

-- ---------- backfill: open ward requests still without a coordinator ----------
do $$
declare r record;
begin
  for r in select id from cases
           where referring_doctor_id is not null and coordinator_id is null and stage not in ('closed','cancelled')
           order by created_at loop
    perform assign_ward_coordinator(r.id);
  end loop;
end $$;
