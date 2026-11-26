-- Migration: 20261126130000_intake_coordinator_workflow.sql
-- Ship 1: Intake agent tracking, coordinator forwarding, coordinator review, hand-back to agent.
-- Changes:
--  1. Remove home-address mandatory check from create_enquiry (address optional at enquiry, required at pricing).
--  2. New cases columns: intake_agent_id, requirements_reviewed_at, requirements_reviewed_by, review_note.
--  3. New hospital_locations.coordinator_id column.
--  4. New function: assign_case_coordinator(p_case) — priority-ordered coordinator assignment.
--  5. assign_ward_coordinator(p_case) becomes a thin wrapper around assign_case_coordinator.
--  6. create_enquiry updated: sets intake_agent_id, coordinator_id=null, calls assign_case_coordinator, notifies coordinator.
--  7. New RPC: coordinator_complete_review(p_case, p) — coordinator reviews, hands back to agent.
--  8. case_gates: remove address check from enquiry, add address+pincode and coordinator-review checks to pricing.
--  9. record_signoff: generalise to all care types (not just post_discharge).
-- 10. Role rerouting: set_discount notify → coordinator; override_payment_guard allows coordinator;
--     service_renewal_scan: owner first; trg_complaint: notify coordinator; trg_escalation: notify coordinator+owner.

-- =========================================================
-- 1. New columns (all idempotent)
-- =========================================================
alter table cases add column if not exists intake_agent_id uuid references profiles(id);
alter table cases add column if not exists requirements_reviewed_at timestamptz;
alter table cases add column if not exists requirements_reviewed_by uuid references profiles(id);
alter table cases add column if not exists review_note text;

alter table hospital_locations add column if not exists coordinator_id uuid references profiles(id);

-- =========================================================
-- 2. Workspace settings defaults for new keys
--    (branch_coordinators, default_coordinator_id — patch existing rows that lack these keys)
-- =========================================================
update workspaces
set settings = settings
  || case when settings ? 'branch_coordinators' then '{}'::jsonb else '{"branch_coordinators":{}}'::jsonb end
  || case when settings ? 'default_coordinator_id' then '{}'::jsonb else '{"default_coordinator_id":null}'::jsonb end
where true;

-- =========================================================
-- 3. assign_case_coordinator: priority-ordered coordinator assignment
-- =========================================================
create or replace function assign_case_coordinator(p_case uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_ws uuid;
  v_coord uuid;
  v_name text;
  v_how text;
  v_bc_uuid text;
  v_dc_uuid text;
begin
  select c2.*, c2.workspace_id as ws_id into c from cases c2 where c2.id = p_case for update;
  if not found then return null; end if;
  v_ws := c.workspace_id;

  -- Priority 1: hospital_locations.coordinator_id
  if c.hospital_location_id is not null then
    select hl.coordinator_id into v_coord
    from hospital_locations hl
    where hl.id = c.hospital_location_id and hl.coordinator_id is not null;
    if found and v_coord is not null then
      select full_name into v_name from profiles where id = v_coord and workspace_id = v_ws and active and role = 'coordinator';
      if v_name is not null then
        v_how := 'hospital location coordinator';
      else
        v_coord := null;
      end if;
    else
      v_coord := null;
    end if;
  end if;

  -- Priority 2: workspaces.settings->'branch_coordinators'->>(cases.branch)
  if v_coord is null and c.branch is not null then
    select w.settings->'branch_coordinators'->>c.branch into v_bc_uuid
    from workspaces w where w.id = v_ws;
    if v_bc_uuid is not null then
      begin
        v_coord := v_bc_uuid::uuid;
        select full_name into v_name from profiles where id = v_coord and workspace_id = v_ws and active and role = 'coordinator';
        if not found or v_name is null then
          v_coord := null;
        else
          v_how := 'branch coordinator setting';
        end if;
      exception when others then
        v_coord := null;
      end;
    end if;
  end if;

  -- Priority 3: workspaces.settings->>'default_coordinator_id'
  if v_coord is null then
    select w.settings->>'default_coordinator_id' into v_dc_uuid
    from workspaces w where w.id = v_ws;
    if v_dc_uuid is not null and v_dc_uuid <> '' then
      begin
        v_coord := v_dc_uuid::uuid;
        select full_name into v_name from profiles where id = v_coord and workspace_id = v_ws and active and role = 'coordinator';
        if not found or v_name is null then
          v_coord := null;
        else
          v_how := 'default coordinator setting';
        end if;
      exception when others then
        v_coord := null;
      end;
    end if;
  end if;

  -- Priority 4: active coordinator with fewest open cases
  if v_coord is null then
    select p.id, p.full_name into v_coord, v_name
    from profiles p
    where p.workspace_id = v_ws and p.role = 'coordinator' and p.active
    order by (select count(*) from cases x where x.coordinator_id = p.id and x.stage not in ('closed','cancelled')),
             p.full_name, p.id
    limit 1;
    if found and v_coord is not null then
      v_how := 'fewest open cases';
    end if;
  end if;

  if v_coord is null then
    -- No coordinator available: log and leave as-is
    perform log_interaction(p_case, 'system', 'internal',
      'No coordinator available – case flagged for manual assignment', null);
    return null;
  end if;

  update cases set
    coordinator_id = v_coord,
    owner_id = v_coord
  where id = p_case;

  perform log_interaction(p_case, 'system', 'internal',
    'Coordinator assigned: ' || v_name || ' (' || v_how || ')', null, null,
    jsonb_build_object('coordinator_id', v_coord, 'coordinator_name', v_name));

  return v_coord;
end $$;
revoke execute on function assign_case_coordinator(uuid) from public;
grant execute on function assign_case_coordinator(uuid) to caredesk_app;

-- =========================================================
-- 3b. claim_case_coordinator: coordinator claims a "Needs coordinator" case
-- =========================================================
create or replace function claim_case_coordinator(p_case uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_name text;
begin
  if not has_role('coordinator') then
    raise exception 'Only coordinators can claim a case';
  end if;
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;
  if c.stage in ('closed', 'cancelled') then
    raise exception 'Case is already %', c.stage;
  end if;
  if c.coordinator_id is not null and c.coordinator_id is distinct from app_uid() then
    raise exception 'Case already has a coordinator assigned';
  end if;

  select full_name into v_name from profiles where id = app_uid() and workspace_id = c.workspace_id and active;
  perform rpc_on();
  update cases set
    coordinator_id = app_uid(),
    owner_id = case when requirements_reviewed_at is null then app_uid() else owner_id end
  where id = p_case;

  perform log_interaction(p_case, 'system', 'internal',
    'Coordinator claimed: ' || coalesce(v_name, 'Coordinator'), null, null,
    jsonb_build_object('coordinator_id', app_uid(), 'coordinator_name', v_name));

  return jsonb_build_object(
    'case_id', p_case,
    'coordinator_id', app_uid(),
    'coordinator_name', v_name,
    'owner_id', case when c.requirements_reviewed_at is null then app_uid() else c.owner_id end
  );
end $$;
grant execute on function claim_case_coordinator(uuid) to caredesk_app;

-- =========================================================
-- 4. assign_ward_coordinator: now a thin wrapper
-- =========================================================
create or replace function assign_ward_coordinator(p_case uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_coord uuid;
begin
  -- Legacy ward-doctor path: use the doctor's own coordinator first (existing logic)
  select id, workspace_id, coordinator_id, referring_doctor_id into c from cases where id = p_case for update;
  if not found then return null; end if;
  if c.coordinator_id is not null then return c.coordinator_id; end if;

  -- Try doctor's own coordinator
  if c.referring_doctor_id is not null then
    select p.id into v_coord
    from staff_reporting r
    join profiles p on p.id = r.manager_id
    where r.staff_id = c.referring_doctor_id and r.effective_to is null
      and p.workspace_id = c.workspace_id and p.role = 'coordinator' and p.active
    limit 1;
    if found and v_coord is not null then
      update cases set
        coordinator_id = v_coord,
        owner_id = case when owner_id is null or exists (select 1 from profiles p2 where p2.id = owner_id and p2.role::text = 'ward_doctor') then v_coord else owner_id end
      where id = p_case;
      perform log_interaction(p_case, 'system', 'internal',
        'Ward request assigned to Care Coordinator (' || v_coord::text || ') – doctor''s coordinator', null, null,
        jsonb_build_object('coordinator_id', v_coord));
      return v_coord;
    end if;
  end if;

  -- Fall back to general assignment
  return assign_case_coordinator(p_case);
end $$;
revoke execute on function assign_ward_coordinator(uuid) from public;

-- =========================================================
-- 5. create_enquiry: sets intake_agent_id, coordinator_id=null, calls assign_case_coordinator
-- =========================================================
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
  v_pat_lookup uuid;
  v_existing_case uuid;
  v_coord uuid;
  v_intake_agent uuid;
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
      -- Address is optional at enquiry stage (required at pricing via case_gates)
      v_case_address := coalesce(
        nullif(trim(p->'patient'->>'address'), ''),
        case when v_pat_lookup is not null then (select address from patients where id = v_pat_lookup and workspace_id = v_ws) else null end
      );
      v_case_pincode := coalesce(
        nullif(trim(p->'patient'->>'pincode'), ''),
        case when v_pat_lookup is not null then (select pincode from patients where id = v_pat_lookup and workspace_id = v_ws) else null end
      );
      -- NOTE: home address check removed — address now mandatory at pricing stage via case_gates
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
      v_hosp_loc_id := nullif(p->>'hospital_location_id', '')::uuid;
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
      v_hosp_loc_id := nullif(p->>'hospital_location_id', '')::uuid;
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
  -- Check A: If call_id is supplied and already linked to an active case, return it
  if nullif(p->>'call_id', '') is not null then
    select case_id into v_existing_case from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws;
    if v_existing_case is not null then
      select case_no into v_no from cases where id = v_existing_case;
      return jsonb_build_object('case_id', v_existing_case, 'case_no', v_no, 'patient_id', v_pat, 'duplicate', true);
    end if;
  end if;

  -- Check B: Rapid identical double-click submission within 5 seconds for the same patient by the same user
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

  perform set_config('app.routing', 'off', true);
  insert into cases(workspace_id, patient_id, caller_name, caller_relation, caller_relation_other, caller_mobile, source_channel, referral_subtype, priority,
                    services_requested, clinical_notes, additional_info, branch, preferred_slot, address, pincode, owner_id,
                    expected_discharge_on, requested_service_start_on, requested_service_end_on, intake_disposition, action_taken,
                    care_type, decision_maker_name, decision_maker_relation, decision_maker_relation_other, decision_maker_mobile, spoke_with,
                    hospital_name, hospital_building, hospital_floor, hospital_block, hospital_ward, hospital_room, hospital_bed, hospital_location_id,
                    treating_doctor, validation_status, created_by, service_location,
                    intake_agent_id, coordinator_id)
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
          v_intake_agent, null)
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
        insert into case_items(
          case_id,
          service_id,
          shift,
          staff_count,
          period_days,
          qty
        ) values (
          v_case,
          (v_it->>'service_id')::uuid,
          nullif(v_it->>'shift', ''),
          greatest(1, coalesce((v_it->>'staff_count')::int, 1)),
          nullif(v_it->>'period_days', '')::int,
          greatest(1, coalesce((v_it->>'qty')::int, 1))
        );
      end if;
    end loop;
  -- Fallback: legacy p->'service_ids' array
  elsif p ? 'service_ids' and jsonb_typeof(p->'service_ids') = 'array' then
    insert into case_items(case_id, service_id, staff_count, period_days)
    select v_case, ids.sid,
           greatest(1, coalesce((p->'staff_counts'->>ids.sid::text)::int, 1)),
           case when period_qty(sv.unit, sv.category, (v_days->>ids.sid::text)::int, 1) is not null then (v_days->>ids.sid::text)::int end
    from (select distinct (x.value #>> '{}')::uuid as sid from jsonb_array_elements(p->'service_ids') x where nullif(x.value #>> '{}', '') is not null) ids
    left join services sv on sv.id = ids.sid;
  end if;

  perform set_config('app.routing', 'on', true);
  perform route_case(v_case);
  perform recalc_case(v_case);

  -- Assign coordinator unless doctor_raise_requirement handles doctor-specific routing right after
  if coalesce(current_setting('app.doctor_intake', true), '') <> 'on' then
    v_coord := assign_case_coordinator(v_case);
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
    'coordinator_id', v_coord,
    'coordinator_name', (select full_name from profiles where id = v_coord),
    'no_coordinator', v_coord is null
  );
end $$;
grant execute on function create_enquiry(jsonb) to caredesk_app;

-- =========================================================
-- 6. coordinator_complete_review: coordinator reviews and hands back to agent
-- =========================================================
create or replace function coordinator_complete_review(p_case uuid, p jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_agent uuid;
  v_agent_name text;
  v_has_call boolean;
  v_has_visit boolean;
begin
  if not has_role('coordinator') then
    raise exception 'Only coordinators can complete a case review';
  end if;

  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  if c.coordinator_id is distinct from app_uid() then
    raise exception 'You are not the coordinator for this case';
  end if;

  -- Requires: at least one call logged for this case OR a discharge_assessment with visited_at set
  select exists (
    select 1 from calls where case_id = p_case
  ) into v_has_call;

  select exists (
    select 1 from discharge_assessments where case_id = p_case and visited_at is not null
  ) into v_has_visit;

  if not (v_has_call or v_has_visit) then
    raise exception 'Review requires at least one call or on-site assessment logged for this case';
  end if;

  -- Determine hand-back agent: intake_agent if active agent, else fewest-open-cases active agent
  if c.intake_agent_id is not null then
    select id, full_name into v_agent, v_agent_name
    from profiles
    where id = c.intake_agent_id
      and workspace_id = c.workspace_id
      and active = true
      and role = 'agent';
  end if;

  if v_agent is null then
    -- Fallback: active agent with fewest open cases
    select p.id, p.full_name into v_agent, v_agent_name
    from profiles p
    where p.workspace_id = c.workspace_id and p.role = 'agent' and p.active
    order by (select count(*) from cases x where x.owner_id = p.id and x.stage not in ('closed','cancelled')),
             p.full_name, p.id
    limit 1;
  end if;

  perform rpc_on();
  update cases set
    requirements_reviewed_at = now(),
    requirements_reviewed_by = app_uid(),
    review_note = nullif(trim(p->>'note'), ''),
    owner_id = v_agent
  where id = p_case;

  perform log_interaction(p_case, 'system', 'internal',
    'Coordinator review complete · handing back to agent' || coalesce(' · ' || v_agent_name, ''), null);

  -- Notify the agent
  if v_agent is not null then
    perform notify_user(v_agent, 'Case ' || c.case_no || ' ready for pricing',
      'Coordinator review complete – please proceed with pricing.',
      '/cases/' || p_case, 'info');
  end if;

  return jsonb_build_object('ok', true, 'owner_id', v_agent, 'reviewed_at', now());
end $$;
grant execute on function coordinator_complete_review(uuid, jsonb) to caredesk_app;

-- =========================================================
-- 7. case_gates: address removed from enquiry, added to pricing; coordinator review at pricing
-- =========================================================
create or replace function case_gates(p_case uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  c record;
  p record;
  v_to case_stage;
  checks jsonb := '[]'::jsonb;
  v_items int;
  v_lab int;
  v_samples int;
  v_checked int;
  v_open_asg int;
  v_open_cmp int;
  v_svc_done boolean;
  v_pay_done boolean;
  v_ref_done boolean;
  v_dep_done boolean;
  v_has_esc boolean;
  v_needs_esc boolean;
begin
  select * into c from cases where id = p_case;
  if not found then raise exception 'Case not found'; end if;
  select * into p from patients where id = c.patient_id;
  v_to := next_stage(c.stage);
  select count(*) filter (where not excluded), count(*) filter (where category = 'lab' and not excluded)
    into v_items, v_lab from case_items where case_id = p_case;

  if c.stage = 'enquiry' then
    -- Address removed from enquiry check (required before quote / at pricing stage)
    -- Coordinator review required before advancing from enquiry to pricing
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
      jsonb_build_object('label','Quote sent on approved template', 'ok', c.quote_status = 'sent'));
    if c.care_type = 'post_discharge' then
      checks := checks || jsonb_build_array(
        jsonb_build_object('label','Family commercial sign-off', 'ok', c.signoff_at is not null));
    end if;
  elsif c.stage = 'booking' then
    checks := jsonb_build_array(
      jsonb_build_object('label','Slot booked', 'ok', c.booked_slot is not null),
      jsonb_build_object('label','Address verified', 'ok', coalesce(c.address,'') <> ''),
      jsonb_build_object('label','Confirmation sent to patient', 'ok', c.booking_confirmed_at is not null),
      jsonb_build_object('label','Coordinator assigned', 'ok', c.coordinator_id is not null));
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

-- =========================================================
-- 8. record_signoff: generalise to all care types
-- =========================================================
create or replace function record_signoff(p_case uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c record; v_mode text; v_n int; v_all int;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then raise exception 'Case not found'; end if;
  if c.stage <> 'pricing' then raise exception 'Move the case to Pricing first'; end if;
  -- Generalised: post_discharge validation check only for post_discharge
  if c.care_type = 'post_discharge' and c.validation_status <> 'done' then raise exception 'On-site validation is not done yet'; end if;
  if c.quote_status not in ('approved','sent') then raise exception 'Quote is %; approval needed before sign-off', c.quote_status; end if;
  if c.total <= 0 then raise exception 'Every agreed item needs a rate-card price before sign-off'; end if;
  v_mode := coalesce(nullif(p->>'mode',''), 'in_person');
  if v_mode not in ('in_person','whatsapp','email','phone') then raise exception 'Unknown sign-off mode %', v_mode; end if;
  if coalesce(trim(p->>'signed_by'), '') = '' then raise exception 'Enter the name of the decision-maker who signed off'; end if;
  select count(*) filter (where not excluded), count(*) into v_n, v_all from case_items where case_id = p_case;
  perform rpc_on();
  update cases set signoff_at = now(), signoff_by_name = trim(p->>'signed_by'), signoff_mode = v_mode,
    signoff_note = nullif(trim(p->>'note'), ''), plan_days = coalesce(nullif(p->>'plan_days','')::int, plan_days),
    decision_maker_name = coalesce(decision_maker_name, trim(p->>'signed_by'))
  where id = p_case;
  perform sla_meet('signoff', p_case);
  perform sla_start(c.workspace_id, 'provider_deploy', p_case, null, null);
  perform log_interaction(p_case, 'system', 'internal',
    'Commercial sign-off · ' || v_n || ' of ' || v_all || ' items · ' || coalesce(nullif(p->>'plan_days','')::int, c.plan_days)
      || ' days · ₹' || to_char(c.total, 'FM99999990.00'),
    nullif(trim(p->>'note'), ''), initcap(replace(v_mode, '_', ' ')));
  return (select jsonb_build_object('signoff_at', signoff_at, 'total', total, 'items', v_n,
    'providers', (select coalesce(jsonb_agg(pv.code order by pv.code desc), '[]'::jsonb)
                    from case_referrals r join providers pv on pv.id = r.provider_id
                   where r.case_id = p_case and r.status <> 'cancelled')) from cases where id = p_case);
end $$;

-- =========================================================
-- 9. Role rerouting: set_discount notify → coordinator
-- =========================================================
create or replace function set_discount(p_case uuid, p_pct numeric, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c record; v_band numeric; v_appr uuid; v_disc numeric; v_taxable numeric; v_tax numeric;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  select * into c from cases where id = p_case for update;
  if c.stage not in ('enquiry','pricing') then raise exception 'Discount can only change before booking'; end if;
  if p_pct < 0 or p_pct > 100 then raise exception 'Invalid discount'; end if;
  select discount_band_pct into v_band from workspaces where id = c.workspace_id;
  perform rpc_on();
  update approvals set status = 'withdrawn' where case_id = p_case and kind = 'discount' and status = 'pending';
  v_disc := round(c.subtotal * p_pct / 100, 2);
  v_taxable := c.subtotal - v_disc;
  v_tax := round(v_taxable * 0.18, 2);
  update cases set discount_pct = p_pct,
    discount_amount = v_disc,
    tax_amount = v_tax,
    total = v_taxable + v_tax,
    quote_status = case when p_pct > v_band then 'pending_approval' else 'approved' end
  where id = p_case;
  if p_pct > v_band then
    insert into approvals(workspace_id, case_id, kind, title, payload, requested_by)
    values (c.workspace_id, p_case, 'discount', 'Discount ' || p_pct || '% on ' || c.case_no,
            jsonb_build_object('requested_pct', p_pct, 'band_pct', v_band, 'subtotal', c.subtotal,
                               'discount_amount', v_disc, 'reason', p_reason), app_uid())
    returning id into v_appr;
    -- Route to coordinator if assigned, else fall back to coordinator role notification
    if c.coordinator_id is not null then
      perform notify_user(c.coordinator_id, 'Discount approval needed · ' || c.case_no,
         p_pct || '% requested (band ' || v_band || '%)', '/approvals', 'warn');
    else
      perform notify_role(c.workspace_id, 'coordinator', 'Discount approval needed · ' || c.case_no,
         p_pct || '% requested (band ' || v_band || '%)', '/approvals', 'warn');
    end if;
    perform log_interaction(p_case, 'system', 'internal', 'Quote blocked: ' || p_pct || '% exceeds approved band of ' || v_band || '% · approval requested', p_reason);
    return jsonb_build_object('status','pending_approval','approval_id', v_appr);
  end if;
  perform log_interaction(p_case, 'system', 'internal', 'Discount set to ' || p_pct || '% (within band)', p_reason);
  return jsonb_build_object('status','approved');
end $$;

grant execute on function set_discount(uuid, numeric, text) to caredesk_app;

-- =========================================================
-- 10. override_payment_guard: allow coordinator in addition to supervisor
-- =========================================================
create or replace function override_payment_guard(p_case uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_user uuid := app_uid();
begin
  if not has_role('supervisor', 'coordinator') then
    raise exception 'Only supervisors and coordinators can override payment requirements';
  end if;

  if p_reason is null or trim(p_reason) = '' then
    raise exception 'Override reason is required';
  end if;

  select * into c from cases where id = p_case for update;
  if not found then
    raise exception 'Case not found';
  end if;

  -- Coordinator may only override their own case
  if has_role('coordinator') and not has_role('supervisor') then
    if c.coordinator_id is distinct from v_user then
      raise exception 'Coordinator can only override payment on their own cases';
    end if;
  end if;

  perform rpc_on();
  update cases
  set payment_override_at = now(),
      payment_override_by = v_user,
      payment_override_reason = trim(p_reason)
  where id = p_case;

  perform log_interaction(p_case, 'payment', 'internal',
    'Payment requirement overridden: ' || trim(p_reason), null);

  return jsonb_build_object('ok', true, 'case_id', p_case, 'overridden_at', now());
end $$;

grant execute on function override_payment_guard(uuid, text) to caredesk_app;

-- =========================================================
-- 11. service_renewal_scan: assign callback to owner first (agent after hand-back), then coordinator
-- =========================================================
create or replace function service_renewal_scan(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path = public as $$
declare g record; v_to uuid; v_cb uuid; v_n int := 0; v_date text; v_when text;
begin
  if not is_service() then raise exception 'System only'; end if;
  for g in
    with ends as (
      select c.id as case_id, i.service_end_on as end_on, min(i.service_start_on) as start_on,
             string_agg(distinct i.service_name, ', ') as names, count(distinct i.service_name) as n_names
      from case_items i
      join cases c on c.id = i.case_id
      where i.service_end_on is not null and not i.excluded and not is_product_category(i.category)
        and c.stage in ('booking', 'deployment', 'completion', 'payment', 'closure')
        and i.service_end_on between (p_now at time zone 'UTC')::date - 1 and (p_now at time zone 'UTC')::date + 31
      group by c.id, i.service_end_on
      union all
      select c.id, c.requested_service_end_on, c.requested_service_start_on, null, 0
      from cases c
      where c.requested_service_end_on between (p_now at time zone 'UTC')::date - 1 and (p_now at time zone 'UTC')::date + 31
        and c.stage in ('booking', 'deployment', 'completion', 'payment', 'closure')
        and not exists (select 1 from case_items i where i.case_id = c.id and i.service_end_on is not null
                          and not i.excluded and not is_product_category(i.category))
    ), d as (
      select e.*, c.workspace_id, c.case_no, c.coordinator_id, c.owner_id, c.patient_id,
             coalesce(c.decision_maker_mobile, c.caller_mobile, p.mobile) as number,
             coalesce(w.timezone, 'Asia/Kolkata') as tz,
             (p_now at time zone coalesce(w.timezone, 'Asia/Kolkata'))::date as today,
             greatest(e.end_on - renewal_call_days(c.workspace_id), coalesce(e.start_on, e.end_on - renewal_call_days(c.workspace_id))) as call_on
      from ends e
      join cases c on c.id = e.case_id
      join workspaces w on w.id = c.workspace_id
      left join patients p on p.id = c.patient_id
    )
    select * from d
    where d.today between d.call_on and d.end_on
      and not exists (select 1 from service_renewal_calls r where r.case_id = d.case_id and r.end_on = d.end_on)
    order by d.end_on, d.case_no
  loop
    -- claim first, so a parallel run never makes the same call twice
    insert into service_renewal_calls(workspace_id, case_id, end_on, call_on)
    values (g.workspace_id, g.case_id, g.end_on, g.call_on)
    on conflict (case_id, end_on) do nothing;
    continue when not found;

    v_date := to_char(g.end_on, 'DD Mon YYYY');
    v_when := case g.end_on - g.today when 0 then 'today' when 1 then 'tomorrow' else 'in ' || (g.end_on - g.today) || ' days' end;
    -- Owner first (agent after hand-back), then coordinator
    v_to := coalesce(g.owner_id, g.coordinator_id);

    if g.number is null then
      perform log_interaction(g.case_id, 'system', 'internal',
        'Renewal call not scheduled · no mobile number on the case · service ends ' || v_when || ' (' || v_date || ')', null);
    else
      insert into callbacks(workspace_id, number, patient_id, reason, due_at, assigned_to, notes)
      values (g.workspace_id, g.number, g.patient_id, 'renewal', ((g.today + 1)::timestamp at time zone g.tz), v_to,
              'Service renewal · ' || g.case_no || ' · service ends ' || v_when || ' (' || v_date
                || '). Ask the family whether to continue, then update the service period on the case.')
      returning id into v_cb;
      update service_renewal_calls set callback_id = v_cb where case_id = g.case_id and end_on = g.end_on;
      perform log_interaction(g.case_id, 'system', 'internal',
        'Renewal call scheduled · ' || coalesce(g.names || ' ', 'service ')
          || case when g.n_names > 1 then 'end ' else 'ends ' end || v_when || ' (' || v_date || ')', null);
    end if;
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;
revoke all on function service_renewal_scan(timestamptz) from public, caredesk_app;

-- =========================================================
-- 12. trg_complaint: notify coordinator if case_id set, else notify all coordinators
-- =========================================================
create or replace function trg_complaint() returns trigger language plpgsql security definer set search_path = public as $$
declare v_coord uuid;
begin
  if tg_op = 'INSERT' then
    perform sla_start(new.workspace_id, 'complaint_ack', new.case_id, new.id, null, new.opened_at);
    perform sla_start(new.workspace_id, 'complaint_resolve', new.case_id, new.id, null, new.opened_at);
    -- Route to coordinator: case coordinator if case_id set, else notify all coordinators
    if new.case_id is not null then
      select coordinator_id into v_coord from cases where id = new.case_id;
    end if;
    if v_coord is not null then
      perform notify_user(v_coord, 'New complaint ' || coalesce(new.ref_no,''), new.description, '/complaints', 'warn');
    else
      perform notify_role(new.workspace_id, 'coordinator', 'New complaint ' || coalesce(new.ref_no,''), new.description, '/complaints', 'warn');
    end if;
    if new.severity in ('high','critical') then
      if v_coord is null then
        perform notify_role(new.workspace_id, 'coordinator', 'High-severity complaint ' || coalesce(new.ref_no,''), new.description, '/complaints', 'danger');
      end if;
    end if;
  else
    if new.acknowledged_at is not null and old.acknowledged_at is null then perform sla_meet('complaint_ack', null, new.id); end if;
    if new.resolved_at is not null and old.resolved_at is null then perform sla_meet('complaint_resolve', null, new.id); end if;
  end if;
  return new;
end $$;

drop trigger if exists complaint_after on complaints;
create trigger complaint_after after insert or update on complaints for each row execute function trg_complaint();

-- =========================================================
-- 13. trg_escalation: notify coordinator (+owner if different), not role-broadcast
-- =========================================================
create or replace function trg_escalation() returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_case text;
  v_coord uuid;
  v_owner uuid;
begin
  select case_no, coordinator_id, owner_id into v_case, v_coord, v_owner from cases where id = new.case_id;
  if tg_op = 'INSERT' then
    if new.type in ('clinical','emergency') then
      perform sla_start(new.workspace_id, 'critical_finding', new.case_id, null, null, new.raised_at);
    end if;
    -- Notify coordinator (and owner if different)
    if new.case_id is not null then
      if v_coord is not null then
        perform notify_user(v_coord, upper(new.type) || ' escalation · ' || coalesce(v_case,''), new.trigger_text, '/escalations', 'danger');
      end if;
      if v_owner is not null and v_owner is distinct from v_coord then
        perform notify_user(v_owner, upper(new.type) || ' escalation · ' || coalesce(v_case,''), new.trigger_text, '/escalations', 'danger');
      end if;
      if v_coord is null and v_owner is null then
        perform notify_role(new.workspace_id, 'coordinator', 'Escalation L' || new.level || ' · ' || new.type || ' ' || coalesce(v_case,''), new.trigger_text, '/escalations', 'danger');
      end if;
    else
      perform notify_role(new.workspace_id, 'coordinator', 'Escalation L' || new.level || ' · ' || new.type || ' ' || coalesce(new.trigger_text,''), new.trigger_text, '/escalations', 'danger');
    end if;
    if new.case_id is not null then
      insert into interactions(workspace_id, case_id, patient_id, channel, direction, actor_id, actor_label, summary, body)
      select new.workspace_id, c.id, c.patient_id, 'system', 'internal', new.raised_by, 'Escalation',
             'Escalation raised · ' || new.type || ' · L' || new.level, new.trigger_text
      from cases c where c.id = new.case_id;
    end if;
  elsif new.status <> old.status and new.status in ('acknowledged','resolved') and new.type in ('clinical','emergency') then
    perform sla_meet('critical_finding', new.case_id);
  end if;
  return new;
end $$;

drop trigger if exists escalation_after on escalations;
create trigger escalation_after after insert or update on escalations for each row execute function trg_escalation();

-- =========================================================
-- 14. can_see_case: keep intake agent read access while with coordinator;
--     let coordinators see unowned "Needs coordinator" open cases
-- =========================================================
create or replace function can_see_case(p_case uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from profiles me join cases c on c.id = p_case and c.workspace_id = me.workspace_id
    where me.id = app_uid() and me.active and (
      me.role::text in ('supervisor','medical_desk','client_manager','client_clinical','administrator')
      or (me.role::text in ('coordinator','agent','telecaller') and (c.created_by = me.id or c.owner_id = me.id))
      or (me.role::text = 'coordinator' and (
            not exists (select 1 from case_referrals r where r.case_id = c.id and r.status <> 'cancelled')
            or exists (select 1 from case_referrals r join providers pv on pv.id = r.provider_id
                        where r.case_id = c.id and pv.code = 'SM' and r.status <> 'cancelled')))
      or (me.role::text in ('coordinator','field_staff','nurse','doctor','physiotherapist') and (
            c.coordinator_id = me.id
            or exists (select 1 from discharge_assessments d where d.case_id = c.id and d.nurse_id = me.id and d.status <> 'cancelled')))
      or (me.role::text in ('agent','telecaller') and (c.owner_id = me.id or c.created_by = me.id or c.intake_agent_id = me.id or c.owner_id is null
                                 or (c.stage not in ('closed','cancelled') and c.created_at > now() - interval '2 days')))
      or (me.role::text in ('field_staff','phlebotomist','nurse','physiotherapist','icu_nurse','eldercare_attendant','delivery_executive','doctor')
          and exists (select 1 from assignments a where a.case_id = c.id and a.staff_id = me.id
                      and (a.status in ('assigned','en_route','started','checked_in','reached','collected','handed_to_lab')
                           or (a.status = 'completed' and a.checkout_at > now() - interval '12 hours'))))
      or (me.role::text = 'provider' and exists (select 1 from case_referrals r where r.case_id = c.id and r.provider_id = me.provider_id
                                                                         and r.status <> 'cancelled'))
      or (me.role::text = 'accounts' and (
            exists (select 1 from payments py where py.case_id = c.id)
            or c.payment_status in ('paid', 'partial', 'unpaid', 'reconciled')))
      or (me.role::text = 'lab_staff' and exists (select 1 from samples sm where sm.case_id = c.id))
    ))
$$;
grant execute on function can_see_case(uuid) to caredesk_app;

-- =========================================================
-- 15. v_cases: append Ship 1 columns (intake_agent, requirements_reviewed, needs_coordinator)
-- =========================================================
create or replace view v_cases with (security_invoker = true) as
select c.id, c.workspace_id, c.case_no, c.patient_id, c.caller_name,
  case
    when c.caller_relation = 'other' and nullif(trim(c.caller_relation_other), '') is not null
      then trim(c.caller_relation_other)
    else c.caller_relation
  end as caller_relation,
  c.caller_relation_other,
  c.caller_mobile, c.source_channel, c.stage, c.priority,
  c.services_requested, c.clinical_notes, c.preferred_slot, c.booked_slot,
  c.address, c.pincode, c.zone_id, c.owner_id, c.coordinator_id,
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
  co.full_name  as coordinator_name,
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
  doc.full_name as referring_doctor_name,
  c.service_location,
  c.intake_agent_id,
  ia.full_name as intake_agent_name,
  c.requirements_reviewed_at,
  c.requirements_reviewed_by,
  rb.full_name as requirements_reviewed_by_name,
  c.review_note,
  (c.coordinator_id is null and c.stage not in ('closed','cancelled')) as needs_coordinator
from cases c
join patients p on p.id = c.patient_id
left join zones z on z.id = c.zone_id
left join profiles o on o.id = c.owner_id
left join profiles co on co.id = c.coordinator_id
left join profiles doc on doc.id = c.referring_doctor_id
left join profiles ia on ia.id = c.intake_agent_id
left join profiles rb on rb.id = c.requirements_reviewed_by;

grant select on v_cases to caredesk_app;

-- =========================================================
-- 16. send_quote: address and pincode mandatory before sending quotation
-- =========================================================
create or replace function send_quote(p_case uuid, p_template uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c record; t record; v_text text;
begin
  if not is_ops() and not is_service() then raise exception 'Not allowed for your role'; end if;
  select * into c from cases where id = p_case for update;
  select * into t from templates where id = p_template;
  if t.status <> 'approved' then raise exception 'Only approved templates can be sent'; end if;
  if c.stage <> 'pricing' then raise exception 'Move the case to Pricing first'; end if;
  if c.quote_status not in ('approved','sent') then raise exception 'Quote is %; approval needed before sending', c.quote_status; end if;

  if exists (select 1 from vendor_offers where workspace_id = c.workspace_id and status = 'active') then
    if exists (select 1 from case_items where case_id = p_case and not excluded and vendor_id is null) then
      raise exception 'Choose a vendor for every service before sending the quotation';
    end if;

    if exists (select 1 from case_items where case_id = p_case and not excluded and vendor_offer_id is null) then
      raise exception 'A vendor offer on this quote has expired: choose a valid offer';
    end if;

    if exists (
      select 1 from case_items ci
      join vendor_offers vo on vo.id = ci.vendor_offer_id
      where ci.case_id = p_case and not ci.excluded
        and (vo.status <> 'active' or vo.effective_from > ws_today(c.workspace_id) or (vo.effective_to is not null and vo.effective_to <= ws_today(c.workspace_id)))
    ) then
      raise exception 'A vendor offer on this quote has expired: choose a valid offer';
    end if;
  end if;

  if c.subtotal <= 0 then raise exception 'Add services from the rate card first'; end if;
  if coalesce(trim(c.address), '') = '' or coalesce(trim(c.pincode), '') = '' then
    raise exception 'Address and pincode are required before sending the quotation';
  end if;

  v_text := render_template(p_template, p_case);
  perform rpc_on();
  update cases set quote_status = 'sent', quote_sent_at = now(), quote_template_id = p_template where id = p_case;
  insert into interactions(workspace_id, case_id, patient_id, channel, direction, actor_id, actor_label, summary, body, evidence, template_id)
  select c.workspace_id, c.id, c.patient_id, t.kind, 'outbound', app_uid(), coalesce(pr.agent_code, pr.full_name, 'System'),
         'Quote sent using approved template ' || t.code, v_text, 'Message copy', t.id
  from (select 1) x left join profiles pr on pr.id = app_uid();
  return jsonb_build_object('text', v_text, 'channel', t.kind, 'template', t.code, 'provider_template_name', t.provider_template_name);
end $$;
grant execute on function send_quote(uuid, uuid) to caredesk_app;

-- =========================================================
-- 17. advance_case: coordinator can also close their case
-- =========================================================
create or replace function advance_case(p_case uuid, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare g jsonb; c record; v_to case_stage;
begin
  if not (is_ops() or is_service()) then raise exception 'Not allowed for your role'; end if;
  select * into c from cases where id = p_case for update;
  g := case_gates(p_case);
  v_to := (g->>'next')::case_stage;
  if v_to is null then raise exception 'Case cannot advance from %', c.stage; end if;
  if not (g->>'ready')::boolean then
    if v_to = 'closed' then
      raise exception 'Stage gate not met: All provider leads must be completed and payment reconciled before closure (or documented via supervisor escalation).';
    end if;
    raise exception 'Stage gate not met: %', (select string_agg(x->>'label', ', ') from jsonb_array_elements(g->'checks') x where (x->>'ok')::boolean = false);
  end if;
  if v_to = 'closed' and not (c.owner_id = app_uid() or c.coordinator_id = app_uid() or has_role('supervisor') or is_service()) then
    raise exception 'Only the case owner or coordinator can close a case';
  end if;
  perform rpc_on();
  update cases set stage = v_to,
    closed_at = case when v_to = 'closed' then now() else closed_at end,
    closed_by = case when v_to = 'closed' then app_uid() else closed_by end,
    sla_state = case when v_to = 'closed' then 'ok' else sla_state end
  where id = p_case;
  insert into case_stage_history(case_id, from_stage, to_stage, changed_by, note) values (p_case, c.stage, v_to, app_uid(), p_note);
  perform log_interaction(p_case, 'system', 'internal', 'Stage: ' || c.stage || ' → ' || v_to, p_note);
  return case_gates(p_case);
end $$;
grant execute on function advance_case(uuid, text) to caredesk_app;

-- =========================================================
-- 18. decide_approval: coordinator decides case discounts; nobody approves own request
-- =========================================================
create or replace function decide_approval(p_id uuid, p_approve boolean, p_note text default null) returns void
language plpgsql security definer set search_path = public as $$
declare a record; c record;
begin
  select * into a from approvals where id = p_id for update;
  if not found then raise exception 'Approval not found'; end if;
  if a.status <> 'pending' then raise exception 'Already %', a.status; end if;

  if a.kind = 'discount' then
    if not has_role('coordinator', 'client_manager') then
      raise exception 'Only the case coordinator or client approver can decide';
    end if;
    if a.case_id is not null and has_role('coordinator') and not has_role('client_manager') then
      select * into c from cases where id = a.case_id;
      if c.coordinator_id is not null and c.coordinator_id is distinct from app_uid() then
        raise exception 'Only the case coordinator can decide this discount approval';
      end if;
    end if;
  else
    if not has_role('client_manager') then
      raise exception 'Only a client approver can decide';
    end if;
  end if;

  if a.requested_by = app_uid() then
    raise exception 'You cannot approve or reject your own request';
  end if;

  update approvals set status = case when p_approve then 'approved' else 'rejected' end,
    decided_by = app_uid(), decided_at = now(), decision_note = p_note where id = p_id;
  perform rpc_on();
  if a.kind = 'discount' and a.case_id is not null then
    update cases set quote_status = case when p_approve then 'approved' else 'rejected' end where id = a.case_id;
    perform log_interaction(a.case_id, 'system', 'internal',
      'Discount ' || case when p_approve then 'APPROVED' else 'REJECTED' end, p_note);
  elsif a.kind = 'rate_change' and p_approve then
    perform apply_service_price((a.payload->>'service_id')::uuid, (a.payload->>'new_price')::numeric, null, ws_today(a.workspace_id),
      'rate_change', a.id, null, app_uid(), null, false);
  elsif a.kind = 'rate_import' then
    if p_approve then perform apply_import_selling((select ap from approvals ap where ap.id = p_id)); end if;
    update rate_imports set sell_status = case when p_approve then 'approved' else 'rejected' end, sell_decided_at = now()
     where id = (a.payload->>'import_id')::uuid;
  elsif a.kind = 'template' and p_approve then
    update templates set status = 'retired' where workspace_id = a.workspace_id and code = (select code from templates where id = (a.payload->>'template_id')::uuid) and status = 'approved';
    update templates set status = 'approved', approved_by = app_uid(), approved_at = now() where id = (a.payload->>'template_id')::uuid;
  elsif a.kind = 'template' and not p_approve then
    update templates set status = 'draft' where id = (a.payload->>'template_id')::uuid;
  end if;
  perform notify_user(a.requested_by, 'Approval ' || case when p_approve then 'approved' else 'rejected' end, a.title, coalesce('/cases/' || a.case_id, '/approvals'), case when p_approve then 'ok' else 'warn' end);
end $$;
grant execute on function decide_approval(uuid, boolean, text) to caredesk_app;

-- =========================================================
-- 19. service_end_scan: reroute fallback role from supervisor to coordinator
-- =========================================================
create or replace function service_end_scan(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path = public as $$
declare g record; v_to uuid; v_note uuid; v_items uuid[]; v_n int := 0; v_count int; v_when text; v_date text;
begin
  if not is_service() then raise exception 'System only'; end if;
  for g in
    with t as (
      select i.id as item_id, i.service_name, i.service_end_on as end_on, c.id as case_id, c.workspace_id, c.case_no,
             c.coordinator_id, c.owner_id,
             i.service_end_on - (p_now at time zone coalesce(w.timezone, 'Asia/Kolkata'))::date as days_left,
             service_end_leads(c.workspace_id) as leads
      from case_items i
      join cases c on c.id = i.case_id
      join workspaces w on w.id = c.workspace_id
      where i.service_end_on is not null and not i.excluded and not is_product_category(i.category)
        and c.stage not in ('enquiry', 'pricing', 'closed', 'cancelled')
        and i.service_end_on between (p_now at time zone 'UTC')::date - 1 and (p_now at time zone 'UTC')::date + 31
    ), d as (
      select t.*, (select min(l) from unnest(t.leads) l where t.days_left <= l) as lead_days
      from t where t.days_left >= 0
    )
    select d.case_id, d.workspace_id, d.case_no, d.coordinator_id, d.owner_id, d.end_on, d.lead_days, d.days_left,
           array_agg(d.item_id order by d.service_name, d.item_id) as items,
           array_agg(d.service_name order by d.service_name, d.item_id) as names
    from d
    where d.lead_days is not null
      and not exists (select 1 from service_end_reminders r
                      where r.case_item_id = d.item_id and r.end_on = d.end_on and r.lead_days = d.lead_days)
    group by d.case_id, d.workspace_id, d.case_no, d.coordinator_id, d.owner_id, d.end_on, d.lead_days, d.days_left
    order by d.end_on, d.case_no
  loop
    with ins as (
      insert into service_end_reminders(workspace_id, case_id, case_item_id, end_on, lead_days)
      select g.workspace_id, g.case_id, x, g.end_on, g.lead_days from unnest(g.items) x
      on conflict (case_item_id, end_on, lead_days) do nothing
      returning case_item_id)
    select array_agg(case_item_id) into v_items from ins;
    continue when v_items is null;

    v_count := cardinality(v_items);
    v_when := case g.days_left when 0 then 'today' when 1 then 'tomorrow' else 'in ' || g.days_left || ' days' end;
    v_date := to_char(g.end_on, 'DD Mon YYYY');
    v_to := coalesce(g.coordinator_id, g.owner_id);

    insert into notifications(workspace_id, user_id, role, kind, title, body, link)
    values (g.workspace_id, v_to, case when v_to is null then 'coordinator'::app_role end, 'service_ending',
            'Service ending · ' || g.case_no,
            v_count || case when v_count = 1 then ' service ends ' else ' services end ' end || v_when || ' (' || v_date
              || '). Plan an extension or closure with the family.',
            '/cases/' || g.case_id)
    returning id into v_note;

    update service_end_reminders set notification_id = v_note
    where case_item_id = any(v_items) and end_on = g.end_on and lead_days = g.lead_days;

    perform log_interaction(g.case_id, 'system', 'internal',
      'Service ending reminder · '
        || (select string_agg(n, ', ' order by o) from unnest(g.names, g.items) with ordinality u(n, i, o) where i = any(v_items))
        || case when v_count = 1 then ' ends ' else ' end ' end || v_when || ' (' || v_date || ')', null);
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;
revoke all on function service_end_scan(timestamptz) from public, caredesk_app;

-- =========================================================
-- 20. sla_scan: notify coordinator/owner on escalation level-ups
-- =========================================================
create or replace function sla_scan() returns jsonb
language plpgsql security definer set search_path = public as $$
declare t record; n int := 0; v_case text; v_type text; p record; e record; v_coord uuid; v_owner uuid;
begin
  for t in select * from sla_timers where status = 'running' and due_at < now() for update skip locked loop
    update sla_timers set status = 'breached', breached_at = now() where id = t.id;
    select * into p from sla_policies where workspace_id = t.workspace_id and key = t.policy_key;
    select case_no into v_case from cases where id = t.case_id;
    v_type := case when t.policy_key like 'complaint%' then 'complaint'
                   when t.policy_key like 'arrival%' or t.policy_key in ('booking','quote') then 'delay'
                   when t.policy_key = 'critical_finding' then 'clinical'
                   else 'sla' end;
    insert into escalations(workspace_id, case_id, complaint_id, type, level, trigger_text, auto_raised)
    values (t.workspace_id, t.case_id, t.complaint_id, v_type, case when t.policy_key = 'critical_finding' then 2 else 1 end,
            'SLA breached: ' || coalesce(p.label, t.policy_key) || coalesce(' on ' || v_case, ''), true);
    if t.case_id is not null then
      update cases set sla_state = 'breached' where id = t.case_id;
    end if;
    n := n + 1;
  end loop;
  update cases c set sla_state = 'at_risk'
  where c.sla_state = 'ok' and exists (
    select 1 from sla_timers s where s.case_id = c.id and s.status = 'running'
      and now() > s.started_at + (s.due_at - s.started_at) * 0.75);
  for e in
    update escalations es set level = es.level + 1
    where es.status = 'open' and es.level < 3 and exists (
      select 1 from escalation_matrix m where m.workspace_id = es.workspace_id and m.type = es.type
        and m.level = es.level and m.target_minutes is not null
        and es.raised_at + make_interval(mins => m.target_minutes * es.level) < now())
    returning es.*
  loop
    v_case := null; v_coord := null; v_owner := null;
    if e.case_id is not null then
      select case_no, coordinator_id, owner_id into v_case, v_coord, v_owner from cases where id = e.case_id;
      if v_coord is not null then
        perform notify_user(v_coord, 'Escalation L' || e.level || ' · ' || e.type || coalesce(' ' || v_case, ''), e.trigger_text, '/escalations', 'danger');
      end if;
      if v_owner is not null and v_owner is distinct from v_coord then
        perform notify_user(v_owner, 'Escalation L' || e.level || ' · ' || e.type || coalesce(' ' || v_case, ''), e.trigger_text, '/escalations', 'danger');
      end if;
      if v_coord is null and v_owner is null then
        perform notify_role(e.workspace_id, 'coordinator', 'Escalation L' || e.level || ' · ' || e.type || coalesce(' ' || v_case, ''), e.trigger_text, '/escalations', 'danger');
      end if;
    else
      perform notify_role(e.workspace_id, 'coordinator', 'Escalation L' || e.level || ' · ' || e.type, e.trigger_text, '/escalations', 'danger');
    end if;
  end loop;
  return jsonb_build_object('breached', n, 'at', now());
end $$;
revoke execute on function sla_scan() from caredesk_app;

-- =========================================================
-- 21. update_provider_job & update_referral: reroute supervisor notifications to coordinator
-- =========================================================
create or replace function update_provider_job(p_id uuid,p_event uuid,p_version integer,p_action text,p jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare d partner_deployments;r case_referrals;c cases;i case_items;ev provider_fulfilment_events;pr profiles;
 v_manage boolean;v_to text;v_when timestamptz;v_end timestamptz;v_hash text:=md5(jsonb_build_object('version',p_version,'action',p_action,'p',p)::text);v_aggregate text;v_result jsonb;
begin
 if jsonb_typeof(p) is distinct from 'object' or p_event is null or p_version is null then raise exception 'Event ID and current job version are required'; end if;
 select * into d from partner_deployments where id=p_id and workspace_id=me_ws() and portal_managed;
 if d.id is null or not provider_portal_visible(d.referral_id) or (has_role('field_staff') and d.assigned_staff_id is distinct from app_uid()) then raise exception 'Job not found'; end if;
 select * into c from cases where id=d.case_id for update;
 select * into r from case_referrals where id=d.referral_id for update;
 select * into d from partner_deployments where id=p_id for update;
 v_manage:=provider_portal_manage(r.id);
 if not(v_manage or (has_role('field_staff') and d.assigned_staff_id=app_uid()
   and exists(select 1 from profiles actor_profile where actor_profile.id=app_uid() and actor_profile.active and actor_profile.provider_id=r.provider_id and actor_profile.workspace_id=r.workspace_id))) then raise exception 'Only assigned field staff or the provider manager can update this job'; end if;
 select * into ev from provider_fulfilment_events where deployment_id=p_id and event_id=p_event;
 if ev.id is not null then
  if ev.payload_hash<>v_hash then raise exception 'Event ID already used with different data' using errcode='23505'; end if;
  return jsonb_build_object('id',d.id,'version',d.version,'status',d.status,'duplicate',true);
 end if;
 if d.version<>p_version then raise exception 'Job changed; reload before updating' using errcode='23505'; end if;
 if length(coalesce(p->>'note',''))>2000 or length(coalesce(p->>'confirmed_by',''))>200 or length(coalesce(p->>'equipment_serial',''))>200 then raise exception 'Note or confirmation is too long'; end if;
 select * into i from case_items where id=d.case_item_id;
 if p_action not in ('returned','cancelled','report_issue','resolve_issue') and
   (not exists(select 1 from providers where id=r.provider_id and active) or c.stage in ('closed','cancelled') or r.status in ('cancelled','declined','completed') or i.excluded or (c.care_type='post_discharge' and c.signoff_at is null)) then raise exception 'This job is on hold or the case is closed'; end if;
 v_to:=d.status;
 if p_action='assign' then
  if not v_manage or d.status<>'scheduled' then raise exception 'Only a manager can assign a scheduled job'; end if;
  select * into pr from profiles where id=(p->>'assigned_staff_id')::uuid and workspace_id=r.workspace_id and provider_id=r.provider_id and role='field_staff' and active for update;
  if pr.id is null then raise exception 'Choose active field staff from this provider'; end if;
  if d.resource_type='staff' and exists(select 1 from partner_deployments x where x.id<>d.id and x.assigned_staff_id=pr.id and x.portal_managed
    and x.resource_type='staff' and x.status not in ('completed','returned','cancelled')
    and tstzrange(x.scheduled_at,x.scheduled_end,'[)') && tstzrange(d.scheduled_at,d.scheduled_end,'[)')) then raise exception 'This staff member already has an overlapping shift'; end if;
 elsif p_action='reschedule' then
  if not v_manage or d.status<>'scheduled' then raise exception 'Only a manager can reschedule a planned job'; end if;
  v_when:=(p->>'scheduled_at')::timestamptz;v_end:=nullif(p->>'scheduled_end','')::timestamptz;
  if v_when is null or (v_end is not null and v_end<=v_when) or (d.resource_type='staff' and v_end is null) then raise exception 'Choose a valid scheduled window'; end if;
  if d.assigned_staff_id is not null then perform 1 from profiles where id=d.assigned_staff_id for update; end if;
  if d.resource_type='staff' and exists(select 1 from partner_deployments x where x.id<>d.id and x.portal_managed and x.assigned_staff_id=d.assigned_staff_id
    and x.resource_type='staff' and x.status not in ('completed','returned','cancelled')
    and tstzrange(x.scheduled_at,x.scheduled_end,'[)') && tstzrange(v_when,v_end,'[)')) then raise exception 'This staff member already has an overlapping shift'; end if;
 elsif p_action in ('report_issue','resolve_issue') then
  if p_action='resolve_issue' and not v_manage then raise exception 'A manager must resolve the issue'; end if;
  if nullif(trim(p->>'note'),'') is null then raise exception 'Record the problem or its resolution'; end if;
 elsif p_action='cancelled' then
  if not v_manage or nullif(trim(p->>'note'),'') is null or d.status in ('completed','returned','cancelled') then raise exception 'Manager cancellation needs a reason and an open work order'; end if;
  if d.resource_type='equipment' and d.status not in ('scheduled','dispatched') then raise exception 'Confirm physical equipment return instead of cancelling delivered equipment'; end if;
  if d.status not in ('scheduled','dispatched') and (nullif(trim(p->>'confirmed_by'),'') is null or not coalesce((p->>'handover_confirmed')::boolean,false)) then raise exception 'Confirm safe handover before stopping active care'; end if;
  v_to:='cancelled';
 else
  if not exists(select 1 from profiles worker where worker.id=d.assigned_staff_id and worker.active and worker.role='field_staff' and worker.provider_id=r.provider_id and worker.workspace_id=r.workspace_id) and not (p_action='returned' and v_manage) then raise exception 'Assign field staff from this provider with an active login before dispatch'; end if;
  if d.issue_open then raise exception 'Resolve the reported issue before continuing'; end if;
  if not ((p_action='returned' and d.resource_type='equipment' and d.return_required and (c.stage='cancelled' or r.status='cancelled' or i.excluded) and d.status in ('delivered','installed','active')) or case d.status when 'scheduled' then p_action='dispatched'
     when 'dispatched' then p_action=case when d.resource_type='staff' then 'arrived' else 'delivered' end
     when 'arrived' then p_action='active' when 'delivered' then p_action=case when d.setup_required then 'installed' when d.return_required then 'active' else 'completed' end
     when 'installed' then p_action='active' when 'active' then p_action='completed'
     when 'completed' then d.return_required and p_action='returned' else false end) then raise exception 'That work-order transition is not allowed'; end if;
  if d.resource_type='equipment' and p_action='delivered' and nullif(trim(coalesce(p->>'equipment_serial',d.equipment_serial)),'') is null then raise exception 'Record the equipment serial number at delivery'; end if;
  if p_action in ('completed','returned') and (nullif(trim(p->>'confirmed_by'),'') is null or not coalesce((p->>'handover_confirmed')::boolean,false)) then raise exception 'Record recipient confirmation and completed handover'; end if;
  if p_action='completed' and d.scheduled_end>now() then raise exception 'The scheduled service period has not ended'; end if;
  v_to:=p_action;
 end if;
 perform set_config('app.provider_job',d.id::text,true);
 update partner_deployments set status=v_to,version=version+1,updated_at=now(),
  scheduled_at=case when p_action='reschedule' then v_when else scheduled_at end,scheduled_end=case when p_action='reschedule' then v_end else scheduled_end end,
  assigned_staff_id=case when p_action='assign' then pr.id else assigned_staff_id end,
  staff_name=case when p_action='assign' and resource_type='staff' then pr.full_name else staff_name end,
  staff_ref=case when p_action='assign' and resource_type='staff' then pr.id::text else staff_ref end,
  issue_open=case p_action when 'report_issue' then true when 'resolve_issue' then false else issue_open end,
  issue_note=case when p_action in ('report_issue','resolve_issue') then trim(p->>'note') else issue_note end,
  note=coalesce(nullif(trim(p->>'note'),''),note),
  equipment_serial=case when p_action='delivered' then coalesce(nullif(trim(p->>'equipment_serial'),''),equipment_serial) else equipment_serial end,
  confirmed_by=case when p_action='completed' or (p_action='cancelled' and d.status not in ('scheduled','dispatched')) then trim(p->>'confirmed_by') else confirmed_by end,
  return_confirmed_by=case when p_action='returned' then trim(p->>'confirmed_by') else return_confirmed_by end,
  dispatched_at=case when p_action='dispatched' then now() else dispatched_at end,
  arrived_at=case when p_action in ('arrived','delivered') then now() else arrived_at end,
  delivered_at=case when p_action='delivered' then now() else delivered_at end,
  installed_at=case when p_action='installed' then now() else installed_at end,
  active_from=case when p_action='active' then now() else active_from end,
  completed_at=case when p_action='completed' then now() else completed_at end,
  ended_at=case when p_action in ('returned','cancelled') or (p_action='completed' and not return_required) then now() else ended_at end
 where id=d.id;
 insert into provider_fulfilment_events(workspace_id,deployment_id,event_id,action,from_status,to_status,actor_id,payload_hash,note)
 values(r.workspace_id,d.id,p_event,p_action,d.status,v_to,app_uid(),v_hash,nullif(trim(p->>'note'),''));
 perform log_interaction(r.case_id,'system','internal','Provider fulfilment: '||p_action,nullif(trim(p->>'note'),''),null,
   jsonb_build_object('referral_id',r.id,'deployment_id',d.id,'status',v_to));
 if p_action='report_issue' and c.coordinator_id is null then
  perform notify_role(r.workspace_id,'coordinator','Fulfilment issue '||c.case_no,'Review the provider job','/fulfilment','warn');
 end if;
 if p_action='assign' then perform notify_user(pr.id,'Fulfilment job assigned '||c.case_no,i.service_name,'/fulfilment','info'); end if;
 if c.coordinator_id is not null then perform notify_user(c.coordinator_id,'Provider progress '||c.case_no,p_action,'/fulfilment',case when p_action='report_issue' then 'warn' else 'info' end); end if;
 if c.stage not in ('closed','cancelled') and r.status not in ('completed','declined','cancelled') and p_action not in ('assign','reschedule','report_issue','cancelled') then
  v_aggregate:=case when provider_fulfilment_ready(r.id,true) then 'completed'
    when exists(select 1 from partner_deployments x where x.referral_id=r.id and x.portal_managed and x.status in ('active','completed','returned')) then 'in_progress'
    when exists(select 1 from partner_deployments x where x.referral_id=r.id and x.portal_managed and x.status in ('dispatched','arrived','delivered','installed')) then 'dispatched'
    else 'scheduled' end;
  if v_aggregate<>r.status or (v_aggregate='in_progress' and provider_fulfilment_ready(r.id,false)) then
    perform update_referral(r.id,v_aggregate,null,null);
  end if;
 end if;
 select jsonb_build_object('id',id,'version',version,'status',status,'duplicate',false) into v_result from partner_deployments where id=d.id;
 return v_result;
end $$;
grant execute on function update_provider_job(uuid,uuid,integer,text,jsonb) to caredesk_app;

create or replace function update_referral(p_id uuid, p_status text, p_note text default null, p_when timestamptz default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r record; pv record; c record; v_label text; v_open int; v_done int; v_sm int;
begin
  select * into r from case_referrals where id = p_id for update;
  if not found then raise exception 'Lead not found'; end if;
  select * into pv from providers where id = r.provider_id;
  select * into c from cases where id = r.case_id;
  if c.workspace_id is distinct from me_ws() and not is_service() then raise exception 'Lead not found'; end if;
  if not (is_service() or has_role('supervisor','client_manager')
          or (has_role('provider') and r.provider_id = me_provider())
          or (has_role('coordinator') and (pv.code = 'SM' or (r.fulfilment_managed and can_see_case(r.case_id))))
          or (has_role('field_staff') and r.fulfilment_managed and p_status in ('dispatched','in_progress','completed')
              and exists(select 1 from partner_deployments d join profiles pr on pr.id=app_uid()
                where d.referral_id=r.id and d.id::text=current_setting('app.provider_job',true)
                  and d.portal_managed and d.assigned_staff_id=app_uid() and pr.active and pr.provider_id=r.provider_id))) then
    raise exception 'Not allowed for your role';
  end if;
  if p_status not in ('accepted','scheduled','dispatched','in_progress','completed','declined','cancelled','new') then
    raise exception 'Unknown status %', p_status;
  end if;
  if p_status = 'new' and not has_role('supervisor','client_manager') then raise exception 'Only a supervisor can reopen a lead'; end if;
  if p_status = 'cancelled' and has_role('provider') then raise exception 'Use Decline, with a reason'; end if;
  if p_status = 'declined' and coalesce(trim(p_note), '') = '' then raise exception 'Give a reason for declining'; end if;
  if p_status = 'scheduled' and p_when is null and r.scheduled_at is null then raise exception 'Pick the visit date and time'; end if;
  if r.status in ('completed','declined','cancelled') and p_status <> 'new' and not has_role('supervisor','client_manager') then
    raise exception 'This lead is already %', r.status;
  end if;
  update case_referrals set
    status = p_status,
    accepted_at  = case when p_status in ('accepted','scheduled','dispatched','in_progress','completed') then coalesce(accepted_at, now()) else accepted_at end,
    scheduled_at = case when p_when is not null then p_when else scheduled_at end,
    dispatched_at = case when p_status in ('dispatched','in_progress','completed') then coalesce(dispatched_at, now()) else dispatched_at end,
    started_at   = case when p_status in ('in_progress','completed') then coalesce(started_at, now()) else started_at end,
    completed_at = case when p_status = 'completed' then now() else completed_at end,
    decline_reason = case when p_status = 'declined' then p_note else decline_reason end,
    assigned_to  = case when has_role('provider') then coalesce(assigned_to, app_uid()) else assigned_to end,
    last_note    = coalesce(nullif(trim(p_note), ''), last_note),
    updated_at   = now()
  where id = p_id;
  v_label := pv.name || ': ' || case p_status when 'accepted' then 'lead accepted' when 'scheduled' then 'visit scheduled ' ||
      to_char(coalesce(p_when, r.scheduled_at) at time zone 'Asia/Kolkata', 'DD Mon HH24:MI')
    when 'dispatched' then 'staff / equipment dispatched'
    when 'in_progress' then 'deployed, service started' when 'completed' then 'service completed' when 'declined' then 'lead declined'
    when 'cancelled' then 'lead cancelled' else 'lead reopened' end;
  perform log_interaction(r.case_id, case when nullif(trim(p_note), '') is null then 'system' else 'note' end, 'internal', v_label, nullif(trim(p_note), ''),
    null, jsonb_build_object('referral_id', p_id, 'provider', pv.code, 'status', p_status));
  if p_status in ('accepted','scheduled','dispatched','in_progress','completed') then
    perform sla_meet('provider_accept', r.case_id);
  end if;
  if p_status in ('in_progress','completed') and not exists (
       select 1 from case_referrals x where x.case_id = r.case_id and (x.status not in ('in_progress','completed','declined','cancelled') or (x.fulfilment_managed and not provider_fulfilment_ready(x.id,false)))) then
    perform sla_meet('provider_deploy', r.case_id);
  end if;
  if p_status = 'declined' then
    if c.coordinator_id is not null then
      perform notify_user(c.coordinator_id, pv.name || ' declined ' || c.case_no, p_note, '/cases/' || c.id, 'warn');
    else
      perform notify_role(c.workspace_id, 'coordinator', pv.name || ' declined ' || c.case_no, p_note, '/cases/' || c.id, 'warn');
    end if;
    if c.owner_id is not null and c.owner_id is distinct from c.coordinator_id then
      perform notify_user(c.owner_id, pv.name || ' declined ' || c.case_no, p_note, '/cases/' || c.id, 'warn');
    end if;
  elsif p_status = 'completed' and c.owner_id is not null then
    perform notify_user(c.owner_id, pv.name || ' completed ' || c.case_no, p_note, '/cases/' || c.id, 'ok');
  end if;
  select count(*) filter (where status not in ('completed','declined','cancelled')),
         count(*) filter (where status = 'completed')
    into v_open, v_done from case_referrals where case_id = r.case_id;
  select count(*) into v_sm from case_referrals x join providers y on y.id = x.provider_id
   where x.case_id = r.case_id and y.code = 'SM' and x.status <> 'cancelled';
  if v_open = 0 and v_done > 0 and v_sm = 0 and c.stage not in ('closed','cancelled') and not exists(select 1 from case_referrals x where x.case_id=r.case_id and x.fulfilment_managed and x.status='declined') then
    perform rpc_on();
    update cases set stage = 'closed', closed_at = now(), closed_by = app_uid(), service_completed_at = coalesce(service_completed_at, now()),
      sla_state = 'ok' where id = r.case_id;
    insert into case_stage_history(case_id, from_stage, to_stage, changed_by, note)
    values (r.case_id, c.stage, 'closed', app_uid(), 'All provider services completed');
    perform log_interaction(r.case_id, 'system', 'internal', 'Case closed: all provider services completed', null);
  end if;
  return (select to_jsonb(x) from case_referrals x where id = p_id);
end $$;
grant execute on function update_referral(uuid, text, text, timestamptz) to caredesk_app;

-- =========================================================
-- 22. doctor_raise_requirement: drop supervisor fallback notification, keep coordinator
-- =========================================================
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
    'service_location', 'hospital',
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
    'hospital_location_id', nullif(p->>'location_id', '')::uuid,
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
    service_location = 'hospital',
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

  v_body := coalesce(v_branch, 'Mahim') || ' · ' || coalesce(v_ward, '') || ' · bed ' || v_bed || ' · ' || v_priority;
  v_coord := assign_ward_coordinator(v_case_id);
  if v_coord is not null then
    update notifications set kind = 'doctor_request', title = 'New ward request · ' || v_case_no, body = v_body
     where user_id = v_coord and link = '/cases/' || v_case_id and kind in ('case_assignment', 'info');
  else
    insert into notifications(workspace_id, user_id, role, kind, title, body, link)
    values
      (me_ws(), null, 'coordinator', 'doctor_request', 'New ward request · ' || v_case_no, v_body, '/cases/' || v_case_id);
  end if;

  return jsonb_build_object(
    'case_id', v_case_id,
    'case_no', v_case_no,
    'patient_id', v_pat_id,
    'coordinator_id', v_coord,
    'location_line', coalesce(v_branch, 'Mahim') || ' · ' ||
      coalesce(nullif(v_building, '') || ' · ', '') ||
      coalesce(nullif(v_floor, '') || ' · ', '') ||
      coalesce(v_ward, '') || ' · Bed ' || v_bed
  );
end $$;
grant execute on function doctor_raise_requirement(jsonb) to caredesk_app;

-- =========================================================
-- 23. route_incoming_call: never notify admin, administrator or supervisor
-- =========================================================
create or replace function route_incoming_call(p_call uuid) returns int
language plpgsql security definer set search_path = public as $$
declare
  c calls; k cases; v_name text; v_kind text; v_head text; v_when text; v_link text; v_existing boolean := false; v_n int := 0; r record;
begin
  if not is_service() then raise exception 'System only'; end if;
  select * into c from calls where id = p_call for update;
  if c.id is null or c.direction <> 'inbound' or c.raw ? 'routed_at' or c.started_at < now() - interval '2 hours' then return 0; end if;

  select * into k from cases where id = c.case_id;
  if k.id is null and c.patient_id is not null then
    select * into k from cases where patient_id = c.patient_id and workspace_id = c.workspace_id
      order by (stage in ('closed','cancelled')), created_at desc limit 1;
  end if;
  v_existing := k.id is not null and exists (select 1 from profiles p where p.id in (k.owner_id, k.coordinator_id) and p.active);

  select full_name into v_name from patients where id = c.patient_id;
  v_kind := case when c.status in ('missed','abandoned') then 'Missed call' when c.status = 'completed' then 'Answered call' else 'Incoming call' end;
  v_head := v_kind || ' · '
    || coalesce(v_name, case when c.patient_id is null then 'New caller' else 'Patient' end);
  v_when := to_char(c.started_at at time zone 'Asia/Kolkata', 'HH24:MI');
  v_link := case when k.id is not null then '/cases/' || k.id when c.patient_id is not null then '/patients/' || c.patient_id
                 else '/console?call=' || c.id end;

  for r in
    select distinct on (p.id) p.id, p.role::text as role from profiles p
    where p.workspace_id = c.workspace_id and p.active and (
      (v_existing and p.id in (k.owner_id, k.coordinator_id))
      or (not v_existing and p.role::text in ('agent','telecaller','coordinator')))
  loop
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (c.workspace_id, r.id, 'incoming_call', v_head,
      concat_ws(' · ',
        case when r.role in ('agent','telecaller') then mask_mobile(c.customer_number) else c.customer_number end,
        k.case_no, 'at ' || v_when || ' IST',
        case when c.status = 'completed' and c.agent_name is not null then 'answered by ' || c.agent_name end,
        case when not v_existing then 'new caller: open an enquiry' end),
      v_link);
    v_n := v_n + 1;
  end loop;

  update calls set raw = coalesce(raw, '{}'::jsonb) || jsonb_build_object('routed_at', now(), 'routed_to', v_n,
    'routed_as', case when v_existing then 'existing' else 'new' end) where id = c.id;
  return v_n;
end $$;
revoke all on function route_incoming_call(uuid) from public;

-- =========================================================
-- 24. cron_minute: replace to include renewal with updated service_renewal_scan
-- =========================================================
create or replace function public.cron_minute(p_autodial boolean, p_feedback_email boolean) returns jsonb
language plpgsql set search_path = public, extensions, pg_temp as $$
declare v_out jsonb := '{}'::jsonb; v_err jsonb := '{}'::jsonb;
begin
  if not is_service() then raise exception 'System only'; end if;
  begin v_out := v_out || jsonb_build_object('swept', sweep_missed_callbacks());
  exception when others then v_err := v_err || jsonb_build_object('sweep', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('silence', webhook_silence_check());
  exception when others then v_err := v_err || jsonb_build_object('silence', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('sla', sla_scan());
  exception when others then v_err := v_err || jsonb_build_object('sla', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('prices', activate_due_prices());
  exception when others then v_err := v_err || jsonb_build_object('prices', sqlerrm); end;
  if p_autodial then
    begin v_out := v_out || jsonb_build_object('claims', coalesce(autodial_claim(), '[]'::jsonb));
    exception when others then v_err := v_err || jsonb_build_object('autodial', sqlerrm); end;
  end if;
  begin
    with s as (update calls set status = case when direction = 'inbound' then 'missed' else 'failed' end,
        ended_at = now(), raw = coalesce(raw, '{}'::jsonb) || '{"sweep":"stale_ringing_expired"}'::jsonb
      where status = 'ringing' and started_at < now() - interval '2 minutes' returning 1)
    select v_out || jsonb_build_object('stale_calls', count(*)) into v_out from s;
  exception when others then v_err := v_err || jsonb_build_object('stale_calls', sqlerrm); end;
  if p_feedback_email then
    begin v_out := v_out || jsonb_build_object('feedback_email', feedback_email_claim());
    exception when others then v_err := v_err || jsonb_build_object('feedback_email', 'Feedback claim failed'); end;
  end if;
  begin v_out := v_out || jsonb_build_object('patient_followup', case when patient_followup_hours() then patient_followup_claim() end);
  exception when others then v_err := v_err || jsonb_build_object('patient_followup', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('service_end', case when patient_followup_hours() then service_end_scan() end);
  exception when others then v_err := v_err || jsonb_build_object('service_end', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('renewal', case when patient_followup_hours() then service_renewal_scan() end);
  exception when others then v_err := v_err || jsonb_build_object('renewal', sqlerrm); end;
  return v_out || jsonb_build_object('claims', coalesce(v_out -> 'claims', '[]'::jsonb), 'errors', v_err);
end $$;
revoke all on function public.cron_minute(boolean,boolean) from public;

select public.track_changes();
