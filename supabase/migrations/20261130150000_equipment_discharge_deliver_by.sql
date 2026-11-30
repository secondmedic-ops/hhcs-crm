-- Migration: 20261130150000_equipment_discharge_deliver_by.sql
-- Point 7: Equipment + Discharge - require discharge date/time when equipment selected,
-- show "Deliver by" = discharge minus 10 hours, warn if past or <2 hours away.

-- 1. Add deliver_by column to cases (computed from expected_discharge_on - 10 hours)
alter table cases add column if not exists deliver_by timestamptz;

-- 2. Add has_equipment flag to track if case has equipment items
alter table cases add column if not exists has_equipment boolean not null default false;

-- 3. Update create_enquiry to validate discharge date when equipment is selected
-- The function is already defined in 20261130100000_hospital_location_free_text.sql
-- We'll recreate it with the equipment validation added
create or replace function create_enquiry(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_pat uuid;
  v_case uuid;
  v_no text;
  v_ws uuid := coalesce(me_ws(), (p->>'workspace_id')::uuid);
  v_branch text;
  v_discharge date;
  v_start date;
  v_end date;
  v_source text;
  v_subtype text;
  v_disp text;
  v_act text;
  v_care_type text;
  v_dm_name text;
  v_dm_rel text;
  v_dm_rel_other text;
  v_dm_mobile text;
  v_spoke_with text;
  v_val_status text;
  v_rel text;
  v_rel_other text;
  v_days jsonb := coalesce(p->'service_days', '{}'::jsonb);
  v_it jsonb;
  v_service_location text;
  v_case_address text;
  v_case_pincode text;
  v_branch_addr jsonb;
  v_hosp_name text;
  v_hosp_building text;
  v_hosp_floor text;
  v_hosp_block text;
  v_hosp_ward text;
  v_hosp_room text;
  v_hosp_bed text;
  v_hosp_loc_id uuid;
  v_hosp_typed boolean := false;
  v_pat_lookup uuid;
  v_existing_case uuid;
  v_coord uuid;
  v_intake_agent uuid;
  v_has_equipment boolean := false;
  v_equipment_items jsonb;
begin
  if not (is_ops() or is_service() or (coalesce(current_setting('app.doctor_intake', true), '') = 'on' and has_role('ward_doctor')) or coalesce(current_setting('app.email_intake', true), '') = 'on') then
    raise exception 'Not allowed for your role';
  end if;

  -- 1. Server-side consent enforcement (required for patient data intake under DPDP Act)
  if coalesce(current_setting('app.doctor_intake', true), '') <> 'on'
     and coalesce(current_setting('app.email_intake', true), '') <> 'on'
     and p ? 'consent' and coalesce((p->>'consent')::boolean, false) is false then
    raise exception 'Caller verbal consent is required to create an enquiry';
  end if;

  v_discharge := parse_day(p->>'expected_discharge_on', 'Expected discharge date');
  v_start := parse_day(p->>'requested_service_start_on', 'Requested service start date');
  v_end := parse_day(p->>'requested_service_end_on', 'Requested service end date');

  if v_start is not null and v_end is not null and v_end < v_start then
    raise exception 'Requested service end date cannot be before start date';
  end if;
  if jsonb_typeof(v_days) <> 'object' then raise exception 'Service days must be given per service'; end if;
  if exists (select 1 from jsonb_each(v_days) d
              where jsonb_typeof(d.value) <> 'null'
                and (jsonb_typeof(d.value) <> 'number' or d.value::text::numeric not between 1 and 365
                     or d.value::text::numeric <> trunc(d.value::text::numeric))) then
    raise exception 'Service period must be 1 to 365 days';
  end if;

  if p ? 'items' and jsonb_typeof(p->'items') = 'array' then
    if exists (
      select 1 from jsonb_array_elements(p->'items') it
      left join services sv on sv.id = nullif(it->>'service_id', '')::uuid and sv.workspace_id = v_ws
      where it ? 'staff_count'
        and jsonb_typeof(it->'staff_count') <> 'null'
        and (jsonb_typeof(it->'staff_count') <> 'number'
             or (it->'staff_count')::text::numeric not between 1 and case when sv.category in ('equipment', 'beds') then 20 else 10 end
             or (it->'staff_count')::text::numeric <> trunc((it->'staff_count')::text::numeric))
    ) then
      raise exception 'Staff count must be 1 to 10; equipment quantity must be 1 to 20';
    end if;
    -- Check if any equipment items are being added
    v_equipment_items := (
      select jsonb_agg(it) from jsonb_array_elements(p->'items') it
      left join services sv on sv.id = nullif(it->>'service_id', '')::uuid and sv.workspace_id = v_ws
      where sv.category in ('equipment', 'beds', 'consumables', 'icu', 'homecare')
    );
    if v_equipment_items is not null and jsonb_array_length(v_equipment_items) > 0 then
      v_has_equipment := true;
    end if;
  end if;
  if p ? 'staff_counts' and jsonb_typeof(p->'staff_counts') = 'object' then
    if exists (
      select 1 from jsonb_each(p->'staff_counts') sc
      left join services sv on sv.id = sc.key::uuid and sv.workspace_id = v_ws
      where jsonb_typeof(sc.value) <> 'null'
        and (jsonb_typeof(sc.value) <> 'number'
             or sc.value::text::numeric not between 1 and case when sv.category in ('equipment', 'beds') then 20 else 10 end
             or sc.value::text::numeric <> trunc(sc.value::text::numeric))
    ) then
      raise exception 'Staff count must be 1 to 10; equipment quantity must be 1 to 20';
    end if;
  end if;

  v_rel := nullif(trim(p->>'caller_relation'), '');
  v_rel_other := nullif(trim(p->>'caller_relation_other'), '');
  if lower(coalesce(v_rel, '')) = 'other' then
    if v_rel_other is null then
      raise exception 'Please specify the relationship when Other is selected';
    end if;
  end if;

  -- Resolve potential patient on file early for address fallback
  v_pat_lookup := nullif(p->'patient'->>'patient_id', '')::uuid;
  if v_pat_lookup is null and nullif(p->>'call_id', '') is not null then
    select patient_id into v_pat_lookup from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws;
  end if;
  if v_pat_lookup is null and nullif(p->'patient'->>'mobile', '') is not null then
    select id into v_pat_lookup from patients where workspace_id = v_ws and mobile = norm_mobile(p->'patient'->>'mobile');
  end if;

  -- Validate service_location
  if p ? 'service_location' then
    v_service_location := lower(nullif(trim(p->>'service_location'), ''));
    if v_service_location is null or v_service_location not in ('home', 'hospital') then
      raise exception 'Select service location: Home or Hospital';
    end if;

    if v_service_location = 'home' then
      v_case_address := coalesce(
        nullif(trim(p->'patient'->>'address'), ''),
        case when v_pat_lookup is not null then (select address from patients where id = v_pat_lookup and workspace_id = v_ws) else null end
      );
      v_case_pincode := coalesce(
        nullif(trim(p->'patient'->>'pincode'), ''),
        case when v_pat_lookup is not null then (select pincode from patients where id = v_pat_lookup and workspace_id = v_ws) else null end
      );
      v_branch := null;
      v_hosp_name := null;
      v_hosp_building := null;
      v_hosp_floor := null;
      v_hosp_block := null;
      v_hosp_ward := null;
      v_hosp_room := null;
      v_hosp_bed := null;
      v_hosp_loc_id := null;
    else -- hospital
      v_branch := nullif(trim(p->>'branch'), '');
      if v_branch is null and nullif(p->>'call_id','') is not null then
        select b into v_branch from calls cl, workspaces w, jsonb_array_elements_text(coalesce(w.settings->'branches', '[]'::jsonb)) b
         where cl.id = (p->>'call_id')::uuid and w.id = cl.workspace_id and cl.department ilike '%' || b || '%' limit 1;
      end if;
      if v_branch is null then
        raise exception 'Pick the hospital branch';
      end if;

      select w.settings->'branch_addresses'->v_branch into v_branch_addr
      from workspaces w where w.id = v_ws;

      v_case_address := coalesce(nullif(trim(v_branch_addr->>'address'), ''), 'P. D. Hinduja Hospital, ' || v_branch);
      v_case_pincode := nullif(trim(v_branch_addr->>'pincode'), '');
      v_hosp_name := coalesce(nullif(trim(p->>'hospital_name'), ''), 'P. D. Hinduja Hospital, ' || v_branch);
      v_hosp_building := nullif(trim(p->>'hospital_building'), '');
      v_hosp_floor := nullif(trim(p->>'hospital_floor'), '');
      v_hosp_block := nullif(trim(p->>'hospital_block'), '');
      v_hosp_ward := nullif(trim(p->>'hospital_ward'), '');
      v_hosp_room := nullif(trim(p->>'hospital_room'), '');
      v_hosp_bed := nullif(trim(p->>'hospital_bed'), '');
      -- Typed text wins over a master row; only a case with no typed text may keep the old id.
      v_hosp_typed := v_hosp_building is not null or v_hosp_floor is not null or v_hosp_ward is not null
                      or v_hosp_room is not null or v_hosp_bed is not null;
      v_hosp_loc_id := case when v_hosp_typed then null else nullif(p->>'hospital_location_id', '')::uuid end;
    end if;
  else
    -- Legacy callers / tests without service_location
    v_service_location := case
      when coalesce(current_setting('app.doctor_intake', true), '') = 'on' then 'hospital'
      when nullif(trim(p->>'hospital_ward'), '') is not null or nullif(trim(p->>'hospital_location_id'), '') is not null then 'hospital'
      when nullif(trim(p->>'branch'), '') is not null then 'hospital'
      else 'home'
    end;

    if v_service_location = 'hospital' then
      v_branch := nullif(trim(p->>'branch'), '');
      if v_branch is null and nullif(p->>'call_id','') is not null then
        select b into v_branch from calls cl, workspaces w, jsonb_array_elements_text(coalesce(w.settings->'branches', '[]'::jsonb)) b
         where cl.id = (p->>'call_id')::uuid and w.id = cl.workspace_id and cl.department ilike '%' || b || '%' limit 1;
      end if;
      v_branch := coalesce(v_branch, 'Mahim');
      select w.settings->'branch_addresses'->v_branch into v_branch_addr
      from workspaces w where w.id = v_ws;

      v_case_address := coalesce(nullif(trim(v_branch_addr->>'address'), ''), 'P. D. Hinduja Hospital, ' || v_branch);
      v_case_pincode := nullif(trim(v_branch_addr->>'pincode'), '');
      v_hosp_name := coalesce(nullif(trim(p->>'hospital_name'), ''), 'P. D. Hinduja Hospital, ' || v_branch);
      v_hosp_building := nullif(trim(p->>'hospital_building'), '');
      v_hosp_floor := nullif(trim(p->>'hospital_floor'), '');
      v_hosp_block := nullif(trim(p->>'hospital_block'), '');
      v_hosp_ward := nullif(trim(p->>'hospital_ward'), '');
      v_hosp_room := nullif(trim(p->>'hospital_room'), '');
      v_hosp_bed := nullif(trim(p->>'hospital_bed'), '');
      v_hosp_typed := v_hosp_building is not null or v_hosp_floor is not null or v_hosp_ward is not null
                      or v_hosp_room is not null or v_hosp_bed is not null;
      v_hosp_loc_id := case when v_hosp_typed then null else nullif(p->>'hospital_location_id', '')::uuid end;
    else
      v_branch := null;
      v_case_address := coalesce(
        nullif(trim(p->'patient'->>'address'), ''),
        case when v_pat_lookup is not null then (select address from patients where id = v_pat_lookup and workspace_id = v_ws) else null end
      );
      v_case_pincode := coalesce(
        nullif(trim(p->'patient'->>'pincode'), ''),
        case when v_pat_lookup is not null then (select pincode from patients where id = v_pat_lookup and workspace_id = v_ws) else null end
      );
      v_hosp_name := null;
      v_hosp_building := null;
      v_hosp_floor := null;
      v_hosp_block := null;
      v_hosp_ward := null;
      v_hosp_room := null;
      v_hosp_bed := null;
      v_hosp_loc_id := null;
    end if;
  end if;

  v_source := coalesce(nullif(p->>'source_channel',''), 'phone');
  v_subtype := case when v_source = 'referral' then nullif(trim(p->>'referral_subtype'), '') else null end;

  v_care_type := coalesce(nullif(trim(p->>'care_type'), ''), 'standard');
  v_disp := coalesce(nullif(trim(p->>'intake_disposition'), ''), case when v_care_type = 'post_discharge' then 'requirement_captured' else null end);
  v_act := coalesce(nullif(trim(p->>'action_taken'), ''), 'Case created');
  v_dm_name := coalesce(nullif(trim(p->>'decision_maker_name'), ''), nullif(trim(p->>'caller_name'), ''));
  v_dm_rel := coalesce(nullif(trim(p->>'decision_maker_relation'), ''), v_rel);
  v_dm_rel_other := coalesce(nullif(trim(p->>'decision_maker_relation_other'), ''), v_rel_other);
  v_dm_mobile := coalesce(norm_mobile(nullif(p->>'decision_maker_mobile', '')), norm_mobile(nullif(p->>'caller_mobile', '')));
  v_spoke_with := nullif(trim(p->>'spoke_with'), '');
  v_val_status := case when v_care_type = 'post_discharge' then 'pending' else 'not_required' end;

  if nullif(p->'patient'->>'patient_id','') is null
     and nullif(p->'patient'->>'mobile','') is null
     and nullif(trim(p->'patient'->>'full_name'),'') is null
     and nullif(p->>'call_id','') is not null then
    p := jsonb_set(p, '{patient,patient_id}', coalesce(to_jsonb((select patient_id from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws)), 'null'::jsonb));
  end if;

  if nullif(p->'patient'->>'patient_id','') is null
     and nullif(p->'patient'->>'mobile','') is null
     and nullif(p->>'call_id','') is not null then
    p := jsonb_set(p, '{patient,mobile}', coalesce(to_jsonb((select customer_number from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws)), 'null'::jsonb));
  end if;

  if nullif(p->>'caller_mobile','') is null and nullif(p->>'call_id','') is not null then
    p := p || jsonb_build_object('caller_mobile', (select customer_number from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws));
  end if;

  -- Ensure resolved address is preserved in patient record
  if v_case_address is not null and nullif(trim(p->'patient'->>'address'), '') is null then
    p := jsonb_set(p, '{patient,address}', to_jsonb(v_case_address));
    if v_case_pincode is not null and nullif(trim(p->'patient'->>'pincode'), '') is null then
      p := jsonb_set(p, '{patient,pincode}', to_jsonb(v_case_pincode));
    end if;
  end if;

  v_pat := upsert_patient(p->'patient' || jsonb_build_object('workspace_id', v_ws));

  -- 2. Idempotency guard for rapid concurrent double-submission
  if nullif(p->>'call_id', '') is not null then
    select case_id into v_existing_case from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws;
    if v_existing_case is not null then
      select case_no into v_no from cases where id = v_existing_case;
      return jsonb_build_object('case_id', v_existing_case, 'case_no', v_no, 'patient_id', v_pat, 'duplicate', true);
    end if;
  end if;

  if coalesce(current_setting('app.doctor_intake', true), '') <> 'on'
     and coalesce(current_setting('app.email_intake', true), '') <> 'on' then
    select id, case_no into v_existing_case, v_no
    from cases
    where workspace_id = v_ws
      and patient_id = v_pat
      and created_by = app_uid()
      and created_at > now() - interval '5 seconds'
      and caller_relation is not distinct from v_rel
      and caller_mobile is not distinct from norm_mobile(nullif(p->>'caller_mobile',''))
      and service_location is not distinct from v_service_location
    order by created_at desc
    limit 1;

    if v_existing_case is not null then
      return jsonb_build_object('case_id', v_existing_case, 'case_no', v_no, 'patient_id', v_pat, 'duplicate', true);
    end if;
  end if;

  -- Verbal consent recording
  update patients set consent_verbal_at = coalesce(consent_verbal_at, now()),
                      consent_verbal_call_id = coalesce(nullif(p->>'call_id','')::uuid, consent_verbal_call_id)
  where id = v_pat;

  -- Determine intake agent (not set for doctor intake)
  v_intake_agent := case when coalesce(current_setting('app.doctor_intake', true), '') = 'on' then null else app_uid() end;

  -- Check if equipment requires discharge date
  if v_has_equipment and v_discharge is null then
    raise exception 'Expected discharge date is required when equipment is selected';
  end if;

  perform set_config('app.routing', 'off', true);
  insert into cases(workspace_id, patient_id, caller_name, caller_relation, caller_relation_other, caller_mobile, source_channel, referral_subtype, priority,
                    services_requested, clinical_notes, additional_info, branch, preferred_slot, address, pincode, owner_id,
                    expected_discharge_on, requested_service_start_on, requested_service_end_on, intake_disposition, action_taken,
                    care_type, decision_maker_name, decision_maker_relation, decision_maker_relation_other, decision_maker_mobile, spoke_with,
                    hospital_name, hospital_building, hospital_floor, hospital_block, hospital_ward, hospital_room, hospital_bed, hospital_location_id,
                    treating_doctor, validation_status, created_by, service_location,
                    intake_agent_id, investigator_id, deliver_by, has_equipment)
  values (v_ws, v_pat, nullif(p->>'caller_name',''), v_rel, case when lower(coalesce(v_rel,'')) = 'other' then v_rel_other else null end, norm_mobile(nullif(p->>'caller_mobile','')),
          v_source, v_subtype, 'urgent',
          nullif(p->>'services_requested',''), nullif(p->>'clinical_notes',''), nullif(p->>'additional_info',''), v_branch,
          nullif(p->>'preferred_slot','')::timestamptz,
          v_case_address, v_case_pincode,
          case when coalesce(current_setting('app.doctor_intake', true), '') = 'on' then null else coalesce(nullif(p->>'owner_id','')::uuid, app_uid()) end,
          v_discharge, v_start, v_end, v_disp, v_act,
          v_care_type, v_dm_name, v_dm_rel, case when lower(coalesce(v_dm_rel,'')) = 'other' then v_dm_rel_other else null end, v_dm_mobile, v_spoke_with,
          v_hosp_name, v_hosp_building, v_hosp_floor,
          v_hosp_block, v_hosp_ward, v_hosp_room,
          v_hosp_bed, v_hosp_loc_id, nullif(trim(p->>'treating_doctor'),''), v_val_status, app_uid(), v_service_location,
          v_intake_agent, null,
          case when v_discharge is not null then (v_discharge - interval '10 hours')::timestamptz else null end,
          v_has_equipment)
  returning id, case_no into v_case, v_no;

  if v_care_type = 'post_discharge' then
    perform sla_start(v_ws, 'validation', v_case, null, null);
  end if;

  insert into case_stage_history(case_id, from_stage, to_stage, changed_by, note) values (v_case, null, 'enquiry', app_uid(), 'Case created');
  if nullif(p->>'call_id','') is not null then
    update calls set
      case_id = v_case,
      patient_id = v_pat,
      disposition = coalesce(disposition, v_disp),
      action_taken = coalesce(action_taken, 'Case ' || v_no || ' created')
    where id = (p->>'call_id')::uuid;
    perform log_interaction(v_case, 'phone', 'inbound', 'Enquiry captured from call · case ID generated', p->>'services_requested', null, jsonb_build_object('call_id', p->>'call_id'));
  else
    perform log_interaction(v_case, 'system', 'internal', 'Case ' || v_no || ' created', p->>'services_requested', null);
  end if;

  -- Multi-item payload support: p->'items' array
  if p ? 'items' and jsonb_typeof(p->'items') = 'array' and jsonb_array_length(p->'items') > 0 then
    for v_it in select * from jsonb_array_elements(p->'items') loop
      if nullif(v_it->>'service_id', '') is not null then
        insert into case_items(case_id, service_id, shift, staff_count, period_days, qty)
        values (v_case, (v_it->>'service_id')::uuid, nullif(v_it->>'shift', ''),
                coalesce((v_it->>'staff_count')::int, 1), nullif(v_it->>'period_days', '')::int,
                greatest(1, coalesce((v_it->>'qty')::int, 1)));
      end if;
    end loop;
  -- Fallback: legacy p->'service_ids' array
  elsif p ? 'service_ids' and jsonb_typeof(p->'service_ids') = 'array' then
    insert into case_items(case_id, service_id, staff_count, period_days)
    select v_case, ids.sid,
           coalesce((p->'staff_counts'->>ids.sid::text)::int, 1),
           case when period_qty(sv.unit, sv.category, (v_days->>ids.sid::text)::int, 1) is not null then (v_days->>ids.sid::text)::int end
    from (select distinct (x.value #>> '{}')::uuid as sid from jsonb_array_elements(p->'service_ids') x where nullif(x.value #>> '{}', '') is not null) ids
    left join services sv on sv.id = ids.sid;
  end if;

  perform set_config('app.routing', 'on', true);
  perform route_case(v_case);
  perform recalc_case(v_case);

  -- Assign investigator unless doctor_raise_requirement handles doctor-specific routing right after
  if coalesce(current_setting('app.doctor_intake', true), '') <> 'on' then
    v_coord := assign_case_investigator(v_case);
  end if;

  -- Update the case_assignment notification created by trg_case_assignment_notify (avoid duplicate)
  if v_coord is not null then
    update notifications
    set title = 'New case ' || v_no || ' forwarded for review',
        body = 'Forwarded for requirement review',
        link = '/cases/' || v_case
    where workspace_id = v_ws and user_id = v_coord and link = '/cases/' || v_case and kind = 'case_assignment';
    if not found then
      perform notify_user(v_coord, 'New case ' || v_no || ' forwarded for review',
        'Forwarded for requirement review',
        '/cases/' || v_case, 'info');
    end if;
  end if;

  return jsonb_build_object(
    'case_id', v_case,
    'case_no', v_no,
    'patient_id', v_pat,
    'investigator_id', v_coord,
    'investigator_name', (select full_name from profiles where id = v_coord),
    'no_investigator', v_coord is null,
    'deliver_by', case when v_discharge is not null then (v_discharge - interval '10 hours')::timestamptz else null end,
    'has_equipment', v_has_equipment,
    'equipment_warning', case when v_has_equipment and v_discharge is not null and (v_discharge - interval '10 hours')::timestamptz <= now() + interval '2 hours' then 'Deliver by is less than 2 hours away or already past' else null end
  );
end $$;
grant execute on function create_enquiry(jsonb) to caredesk_app;

-- 4. Update set_case_requirements to validate discharge date when equipment is selected
-- The function is in 20261130100000_hospital_location_free_text.sql
create or replace function set_case_requirements(p_case uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_dis date;
  v_start date;
  v_end date;
  v_source text;
  v_subtype text;
  v_notes text[] := '{}';
  v_srv_loc text;
  v_branch text;
  v_branch_addr jsonb;
  v_addr text;
  v_pin text;
  v_hosp_loc_id uuid;
  v_hosp_building text;
  v_hosp_floor text;
  v_hosp_ward text;
  v_hosp_room text;
  v_hosp_bed text;
  v_has_equipment boolean;
  v_deliver_by timestamptz;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  if p is null or jsonb_typeof(p) <> 'object' then raise exception 'Nothing to save'; end if;
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then raise exception 'Case not found'; end if;
  if c.stage in ('closed','cancelled') then raise exception 'Case is %; reopen it first.', c.stage; end if;

  v_dis := case when p ? 'expected_discharge_on' then parse_day(p->>'expected_discharge_on', 'Expected discharge date') else c.expected_discharge_on end;
  v_start := case when p ? 'requested_service_start_on' then parse_day(p->>'requested_service_start_on', 'Requested service start date') else c.requested_service_start_on end;
  v_end := case when p ? 'requested_service_end_on' then parse_day(p->>'requested_service_end_on', 'Requested service end date') else c.requested_service_end_on end;

  if v_start is not null and v_end is not null and v_end < v_start then
    raise exception 'Requested service end date cannot be before start date';
  end if;

  if v_dis is null and c.expected_discharge_on is not null
     and c.care_type = 'post_discharge' and c.intake_disposition = 'requirement_captured' then
    raise exception 'Enter the expected discharge date';
  end if;

  v_source := case when p ? 'source_channel' then coalesce(nullif(trim(p->>'source_channel'),''), c.source_channel) else c.source_channel end;
  v_subtype := case
    when v_source <> 'referral' then null
    when p ? 'referral_subtype' then nullif(trim(p->>'referral_subtype'), '')
    else c.referral_subtype end;

  v_srv_loc := case when p ? 'service_location' then lower(trim(p->>'service_location')) else c.service_location end;
  if v_srv_loc is not null and v_srv_loc not in ('home', 'hospital') then
    raise exception 'Service location must be Home or Hospital';
  end if;

  -- Check if case has equipment items
  select exists (
    select 1 from case_items ci
    join services s on s.id = ci.service_id
    where ci.case_id = p_case and not ci.excluded
      and s.category in ('equipment', 'beds', 'consumables', 'icu', 'homecare')
  ) into v_has_equipment;

  -- If equipment exists and discharge date is being cleared or not set, warn
  if v_has_equipment and v_dis is null and c.expected_discharge_on is null then
    raise exception 'Expected discharge date is required when equipment is on the case';
  end if;

  if v_srv_loc = 'home' then
    v_branch := null;
    v_hosp_loc_id := null;
    v_hosp_building := null;
    v_hosp_floor := null;
    v_hosp_ward := null;
    v_hosp_room := null;
    v_hosp_bed := null;
    if p ? 'address' then
      v_addr := nullif(trim(p->>'address'), '');
      v_pin := nullif(trim(p->>'pincode'), '');
    elsif c.service_location = 'hospital' then
      select address, pincode into v_addr, v_pin from patients where id = c.patient_id;
    else
      v_addr := c.address;
      v_pin := c.pincode;
    end if;
  elsif v_srv_loc = 'hospital' then
    v_branch := case when p ? 'branch' then nullif(trim(p->>'branch'), '') else c.branch end;
    if v_branch is null then
      raise exception 'Pick the hospital branch';
    end if;
    select w.settings->'branch_addresses'->v_branch into v_branch_addr
    from workspaces w where w.id = c.workspace_id;
    v_addr := coalesce(nullif(trim(p->>'address'), ''), nullif(trim(v_branch_addr->>'address'), ''), c.address, 'P. D. Hinduja Hospital, ' || v_branch);
    v_pin := coalesce(nullif(trim(p->>'pincode'), ''), nullif(trim(v_branch_addr->>'pincode'), ''), c.pincode);
    -- Building / floor / ward / room / bed are typed by the investigator; a location id is no
    -- longer required. Sending any of the five typed values, or an explicit empty id, unlinks
    -- the case from hospital_locations. An explicit empty value clears the field.
    if p ? 'hospital_location_id' then
      v_hosp_loc_id := nullif(p->>'hospital_location_id', '')::uuid;
    elsif (case when p ? 'hospital_building' then nullif(trim(p->>'hospital_building'), '') else c.hospital_building end) is distinct from c.hospital_building
       or (case when p ? 'hospital_floor' then nullif(trim(p->>'hospital_floor'), '') else c.hospital_floor end) is distinct from c.hospital_floor
       or (case when p ? 'hospital_ward' then nullif(trim(p->>'hospital_ward'), '') else c.hospital_ward end) is distinct from c.hospital_ward
       or (case when p ? 'hospital_room' then nullif(trim(p->>'hospital_room'), '') else c.hospital_room end) is distinct from c.hospital_room
       or (case when p ? 'hospital_bed' then nullif(trim(p->>'hospital_bed'), '') else c.hospital_bed end) is distinct from c.hospital_bed then
      v_hosp_loc_id := null;
    else
      v_hosp_loc_id := c.hospital_location_id;
    end if;
    v_hosp_building := case when p ? 'hospital_building' then nullif(trim(p->>'hospital_building'), '') else c.hospital_building end;
    v_hosp_floor := case when p ? 'hospital_floor' then nullif(trim(p->>'hospital_floor'), '') else c.hospital_floor end;
    v_hosp_ward := case when p ? 'hospital_ward' then nullif(trim(p->>'hospital_ward'), '') else c.hospital_ward end;
    v_hosp_room := case when p ? 'hospital_room' then nullif(trim(p->>'hospital_room'), '') else c.hospital_room end;
    v_hosp_bed := case when p ? 'hospital_bed' then nullif(trim(p->>'hospital_bed'), '') else c.hospital_bed end;
  else
    v_branch := case when p ? 'branch' then nullif(trim(p->>'branch'), '') else c.branch end;
    v_addr := c.address;
    v_pin := c.pincode;
    v_hosp_loc_id := c.hospital_location_id;
    v_hosp_building := c.hospital_building;
    v_hosp_floor := c.hospital_floor;
    v_hosp_ward := c.hospital_ward;
    v_hosp_room := c.hospital_room;
    v_hosp_bed := c.hospital_bed;
  end if;

  v_deliver_by := case when v_dis is not null then (v_dis - interval '10 hours')::timestamptz else null end;

  update cases set
    service_location = coalesce(v_srv_loc, 'home'),
    branch = v_branch,
    address = coalesce(v_addr, address),
    pincode = coalesce(v_pin, pincode),
    zone_id = case when v_pin is distinct from pincode then zone_for_pincode(workspace_id, v_pin) else zone_id end,
    hospital_location_id = v_hosp_loc_id,
    hospital_building = v_hosp_building,
    hospital_floor = v_hosp_floor,
    hospital_ward = v_hosp_ward,
    hospital_room = v_hosp_room,
    hospital_bed = v_hosp_bed,
    services_requested = case when p ? 'services_requested' then nullif(trim(p->>'services_requested'), '') else services_requested end,
    additional_info = case when p ? 'additional_info' then nullif(trim(p->>'additional_info'), '') else additional_info end,
    expected_discharge_on = v_dis,
    requested_service_start_on = v_start,
    requested_service_end_on = v_end,
    source_channel = v_source,
    referral_subtype = v_subtype,
    deliver_by = v_deliver_by,
    has_equipment = v_has_equipment
  where id = p_case;

  if v_srv_loc is distinct from c.service_location then
    v_notes := v_notes || ('location ' || v_srv_loc);
  end if;
  if v_branch is distinct from c.branch then
    v_notes := v_notes || ('branch ' || coalesce(v_branch, 'cleared'));
  end if;
  if v_dis is distinct from c.expected_discharge_on then
    v_notes := v_notes || ('expected discharge ' || coalesce(to_char(v_dis, 'DD Mon YYYY'), 'cleared'));
  end if;
  if v_start is distinct from c.requested_service_start_on then
    v_notes := v_notes || ('requested service start ' || coalesce(to_char(v_start, 'DD Mon YYYY'), 'cleared'));
  end if;
  if v_end is distinct from c.requested_service_end_on then
    v_notes := v_notes || ('requested service end ' || coalesce(to_char(v_end, 'DD Mon YYYY'), 'cleared'));
  end if;
  if v_source is distinct from c.source_channel or v_subtype is distinct from c.referral_subtype then
    v_notes := v_notes || ('source ' || v_source || coalesce(' (' || v_subtype || ')', ''));
  end if;

  if cardinality(v_notes) > 0 then
    perform log_interaction(p_case, 'system', 'internal', 'Details updated: ' || array_to_string(v_notes, ', '), null);
  end if;

  return jsonb_build_object(
    'case_id', p_case,
    'service_location', v_srv_loc,
    'branch', v_branch,
    'expected_discharge_on', v_dis,
    'requested_service_start_on', v_start,
    'requested_service_end_on', v_end,
    'source_channel', v_source,
    'referral_subtype', v_subtype,
    'deliver_by', v_deliver_by,
    'has_equipment', v_has_equipment,
    'equipment_warning', case when v_has_equipment and v_deliver_by is not null and v_deliver_by <= now() + interval '2 hours' then 'Deliver by is less than 2 hours away or already past' else null end
  );
end $$;
grant execute on function set_case_requirements(uuid, jsonb) to caredesk_app;

-- 5. Trigger to update has_equipment when case_items change
create or replace function trg_case_has_equipment() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_has_equipment boolean;
begin
  select exists (
    select 1 from case_items ci
    join services s on s.id = ci.service_id
    where ci.case_id = coalesce(new.case_id, old.case_id) and not ci.excluded
      and s.category in ('equipment', 'beds', 'consumables', 'icu', 'homecare')
  ) into v_has_equipment;
  
  update cases set
    has_equipment = v_has_equipment,
    deliver_by = case 
      when v_has_equipment and expected_discharge_on is not null 
      then (expected_discharge_on - interval '10 hours')::timestamptz 
      else null 
    end
  where id = coalesce(new.case_id, old.case_id);
  
  return null;
end $$;

drop trigger if exists item_equipment_check on case_items;
create trigger item_equipment_check
after insert or update or delete on case_items
for each row execute function trg_case_has_equipment();

-- 6. Backfill has_equipment and deliver_by for existing cases
update cases c
set has_equipment = (
  select exists (
    select 1 from case_items ci
    join services s on s.id = ci.service_id
    where ci.case_id = c.id and not ci.excluded
      and s.category in ('equipment', 'beds', 'consumables', 'icu', 'homecare')
  )
),
deliver_by = case 
  when (
    select exists (
      select 1 from case_items ci
      join services s on s.id = ci.service_id
      where ci.case_id = c.id and not ci.excluded
        and s.category in ('equipment', 'beds', 'consumables', 'icu', 'homecare')
    )
  ) and c.expected_discharge_on is not null
  then (c.expected_discharge_on - interval '10 hours')::timestamptz
  else null
end;

-- 7. Update v_cases view to include deliver_by and has_equipment
drop view if exists v_cases;
create view v_cases with (security_invoker = true) as
select c.id, c.workspace_id, c.case_no, c.patient_id, c.caller_name,
  case
    when c.caller_relation = 'other' and nullif(trim(c.caller_relation_other), '') is not null
      then trim(c.caller_relation_other)
    else c.caller_relation
  end as caller_relation,
  c.caller_relation_other,
  c.caller_mobile, c.source_channel, c.stage, c.priority,
  c.services_requested, c.clinical_notes, c.preferred_slot, c.booked_slot,
  c.address, c.pincode, c.zone_id, c.owner_id, c.investigator_id, c.intake_agent_id,
  c.subtotal, c.discount_pct, c.discount_amount, c.tax_amount, c.total,
  c.quote_status, c.quote_template_id, c.quote_sent_at, c.booking_confirmed_at,
  c.service_completed_at, c.amount_collected, c.payment_status, c.report_status,
  c.report_delivered_at, c.feedback_rating, c.feedback_text, c.cancel_reason,
  c.reopen_reason, c.closed_at, c.closed_by, c.sla_state, c.ai_brief,
  c.created_by, c.created_at, c.updated_at, c.branch, c.additional_info,
  c.external_ref, c.intake_disposition, c.spoke_with, c.expected_discharge_on,
  c.care_type, c.validation_status, c.signoff_at, c.signoff_by_name, c.signoff_mode, c.signoff_note, c.plan_days, c.assessment_type, c.journey_state, c.journey_at,
  c.requested_service_start_on, c.referral_subtype,
  c.action_taken, c.order_status, c.patient_followup_status, c.patient_followup_due_at,
  c.patient_followup_sent_at, c.patient_followup_callback_id, c.requested_service_end_on, c.billing_type,
  c.payment_override_at, c.payment_override_reason, case_amount_due(c.id) as amount_due,
  c.hospital_name, c.hospital_building, c.hospital_floor, c.hospital_block, c.hospital_ward, c.hospital_room, c.hospital_bed, c.hospital_location_id,
  c.treating_doctor, c.referring_doctor_id,
  c.deliver_by, c.has_equipment,
  c.service_location,
  ia.full_name as intake_agent_name,
  c.requirements_reviewed_at,
  c.requirements_reviewed_by,
  rb.full_name as requirements_reviewed_by_name,
  c.review_note,
  (c.investigator_id is null and c.stage not in ('closed','cancelled')) as needs_investigator,
  p.full_name   as patient_name,
  p.age         as patient_age,
  p.gender      as patient_gender,
  case when has_role('agent') then mask_mobile(p.mobile) else p.mobile end as patient_mobile,
  case when has_role('agent') then mask_mobile(c.caller_mobile) else c.caller_mobile end as caller_mobile_display,
  p.locality    as patient_locality,
  p.landmark    as patient_landmark,
  p.lat         as patient_lat,
  p.lng         as patient_lng,
  p.consent_verbal_at, p.consent_digital_at,
  z.name        as zone_name,
  o.full_name   as owner_name,
  o.agent_code  as owner_code,
  co.full_name  as investigator_name,
  (select string_agg(i.service_name, ', ' order by i.created_at) from case_items i where i.case_id = c.id and not i.excluded) as service_names,
  (select string_agg(distinct i.category, ',') from case_items i where i.case_id = c.id and not i.excluded) as service_categories,
  (select min(t.due_at) from sla_timers t where t.case_id = c.id and t.status = 'running') as next_sla_due,
  (select t.policy_key from sla_timers t where t.case_id = c.id and t.status = 'running' order by t.due_at limit 1) as next_sla_key,
  (select count(*) from escalations e where e.case_id = c.id and e.status <> 'resolved') as open_escalations,
  (select count(*) from complaints k where k.case_id = c.id and k.status in ('open','acknowledged')) as open_complaints,
  (select string_agg(pv.name, ', ' order by pv.code desc) from case_referrals r join providers pv on pv.id = r.provider_id
    where r.case_id = c.id and r.status <> 'cancelled') as provider_names,
  (select jsonb_agg(jsonb_build_object('provider', pv.name, 'code', pv.code, 'status', r.status) order by pv.code desc)
     from case_referrals r join providers pv on pv.id = r.provider_id where r.case_id = c.id and r.status <> 'cancelled') as providers_status,
  (select count(*) from case_items i where i.case_id = c.id and i.recommended) as items_recommended,
  (select count(*) from case_items i where i.case_id = c.id and not i.excluded) as items_agreed,
  case when has_role('agent') then mask_mobile(c.decision_maker_mobile) else c.decision_maker_mobile end as decision_maker_mobile_display,
  c.decision_maker_name,
  case
    when c.decision_maker_relation = 'other' and nullif(trim(c.decision_maker_relation_other), '') is not null
      then trim(c.decision_maker_relation_other)
    else c.decision_maker_relation
  end as decision_maker_relation,
  c.decision_maker_relation_other,
  doc.full_name as referring_doctor_name
from cases c
join patients p on p.id = c.patient_id
left join zones z on z.id = c.zone_id
left join profiles o on o.id = c.owner_id
left join profiles co on co.id = c.investigator_id
left join profiles doc on doc.id = c.referring_doctor_id
left join profiles ia on ia.id = c.intake_agent_id
left join profiles rb on rb.id = c.requirements_reviewed_by;

grant select on v_cases to caredesk_app;

select public.track_changes();