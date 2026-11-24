-- =====================================================================
-- 20261124234500_case_service_location.sql
-- Service location: Home vs Hospital
-- - cases.service_location check in ('home', 'hospital')
-- - workspaces.settings.branch_addresses
-- - create_enquiry: validates home requires address, hospital requires branch;
--   for hospital: sets branch and hospital_* columns, address & pincode from branch_addresses;
--   for home: sets branch = null (no IVR fallback)
-- - doctor_raise_requirement: sets service_location = 'hospital'
-- - set_case_requirements: updates service_location, branch and hospital details with matching validation
-- - v_cases: exposes service_location
-- =====================================================================

-- ---------- 1. cases: service_location column & check ----------
alter table cases add column if not exists service_location text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'cases_service_location_check'
  ) then
    alter table cases add constraint cases_service_location_check check (service_location in ('home', 'hospital'));
  end if;
end $$;

-- Backfill: cases with hospital location or ward -> 'hospital', else 'home'
do $$
begin
  perform rpc_on();
  update cases
  set service_location = case
    when hospital_location_id is not null or hospital_ward is not null then 'hospital'
    else 'home'
  end
  where service_location is null;
end $$;

-- ---------- 2. workspaces.settings: branch_addresses config ----------
update workspaces
set settings = jsonb_set(
  settings,
  '{branch_addresses}',
  coalesce(settings->'branch_addresses', '{"Mahim": {"address": "", "pincode": ""}, "Khar": {"address": "", "pincode": ""}}'::jsonb),
  true
)
where settings->'branch_addresses' is null;

-- ---------- 3. trg_case_before_insert: keep service_location clean & null branch for home ----------
create or replace function trg_case_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_code text;
  v_tz text;
  v_day date;
  v_seq int;
  v_max_existing int;
  v_prefix text;
  p record;
begin
  select code, timezone into v_code, v_tz from workspaces where id = new.workspace_id;
  v_tz := coalesce(nullif(v_tz, ''), 'Asia/Kolkata');
  v_day := (now() at time zone v_tz)::date;
  v_prefix := coalesce(nullif(v_code, ''), 'HHC') || '-' || to_char(v_day, 'YYMMDD') || '-';

  if new.case_no is null then
    -- Find highest sequence already used for this prefix on this day
    select coalesce(max(nullif(substring(case_no from '[0-9]+$'), '')::int), 0)
    into v_max_existing
    from cases
    where workspace_id = new.workspace_id
      and case_no like v_prefix || '%';

    -- Row-locked atomic increment on case_counters per (workspace_id, day)
    insert into case_counters(workspace_id, day, last_value)
    values (new.workspace_id, v_day, greatest(v_max_existing + 1, 1))
    on conflict (workspace_id, day)
    do update set last_value = greatest(case_counters.last_value + 1, v_max_existing + 1)
    returning last_value into v_seq;

    new.case_no := v_prefix || lpad(v_seq::text, 5, '0');
  end if;

  new.stage := coalesce(new.stage, 'enquiry');
  new.quote_status := coalesce(new.quote_status, 'draft');
  new.subtotal := coalesce(new.subtotal, 0);
  new.total := coalesce(new.total, 0);
  new.discount_amount := coalesce(new.discount_amount, 0);
  new.discount_pct := coalesce(new.discount_pct, 0);
  new.tax_amount := coalesce(new.tax_amount, 0);
  new.amount_collected := coalesce(new.amount_collected, 0);
  new.payment_status := coalesce(new.payment_status, 'unpaid');
  select * into p from patients where id = new.patient_id;
  if found then
    new.address := coalesce(new.address, p.address);
    new.pincode := coalesce(new.pincode, p.pincode);
    new.zone_id := coalesce(new.zone_id, p.zone_id, zone_for_pincode(new.workspace_id, coalesce(new.pincode, p.pincode)));
  end if;
  new.created_by := coalesce(new.created_by, app_uid());
  if current_setting('app.doctor_intake', true) = 'on' then
    new.owner_id := null;
  else
    new.owner_id := coalesce(new.owner_id, app_uid());
  end if;

  new.service_location := coalesce(new.service_location, case when new.hospital_location_id is not null or new.hospital_ward is not null or new.branch is not null then 'hospital' else 'home' end);
  if new.service_location = 'home' then
    new.branch := null;
  end if;

  return new;
end $$;

-- ---------- 4. create_enquiry: support service_location ----------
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
begin
  if not (is_ops() or is_service() or (coalesce(current_setting('app.doctor_intake', true), '') = 'on' and has_role('ward_doctor')) or coalesce(current_setting('app.email_intake', true), '') = 'on') then
    raise exception 'Not allowed for your role';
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

  -- Validate service_location
  if p ? 'service_location' then
    v_service_location := lower(nullif(trim(p->>'service_location'), ''));
    if v_service_location is null or v_service_location not in ('home', 'hospital') then
      raise exception 'Select service location: Home or Hospital';
    end if;

    if v_service_location = 'home' then
      if nullif(trim(p->'patient'->>'address'), '') is null then
        raise exception 'Enter the patient''s home address';
      end if;
      v_branch := null;
      v_case_address := nullif(trim(p->'patient'->>'address'), '');
      v_case_pincode := nullif(trim(p->'patient'->>'pincode'), '');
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
      select w.settings->'branch_addresses'->v_branch into v_branch_addr
      from workspaces w where w.id = v_ws;

      v_case_address := coalesce(nullif(trim(v_branch_addr->>'address'), ''), case when v_branch is not null then 'P. D. Hinduja Hospital, ' || v_branch else null end, nullif(trim(p->'patient'->>'address'), ''));
      v_case_pincode := coalesce(nullif(trim(v_branch_addr->>'pincode'), ''), nullif(trim(p->'patient'->>'pincode'), ''));
      v_hosp_name := coalesce(nullif(trim(p->>'hospital_name'), ''), case when v_branch is not null then 'P. D. Hinduja Hospital, ' || v_branch else null end);
      v_hosp_building := nullif(trim(p->>'hospital_building'), '');
      v_hosp_floor := nullif(trim(p->>'hospital_floor'), '');
      v_hosp_block := nullif(trim(p->>'hospital_block'), '');
      v_hosp_ward := nullif(trim(p->>'hospital_ward'), '');
      v_hosp_room := nullif(trim(p->>'hospital_room'), '');
      v_hosp_bed := nullif(trim(p->>'hospital_bed'), '');
      v_hosp_loc_id := nullif(p->>'hospital_location_id', '')::uuid;
    else
      v_branch := null;
      v_case_address := nullif(trim(p->'patient'->>'address'), '');
      v_case_pincode := nullif(trim(p->'patient'->>'pincode'), '');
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

  v_pat := upsert_patient(p->'patient' || jsonb_build_object('workspace_id', v_ws));
  if (p->>'consent')::boolean then
    update patients set consent_verbal_at = coalesce(consent_verbal_at, now()),
                        consent_verbal_call_id = coalesce(nullif(p->>'call_id','')::uuid, consent_verbal_call_id)
    where id = v_pat;
  end if;

  perform set_config('app.routing', 'off', true);
  insert into cases(workspace_id, patient_id, caller_name, caller_relation, caller_relation_other, caller_mobile, source_channel, referral_subtype, priority,
                    services_requested, clinical_notes, additional_info, branch, preferred_slot, address, pincode, owner_id,
                    expected_discharge_on, requested_service_start_on, requested_service_end_on, intake_disposition, action_taken,
                    care_type, decision_maker_name, decision_maker_relation, decision_maker_relation_other, decision_maker_mobile, spoke_with,
                    hospital_name, hospital_building, hospital_floor, hospital_block, hospital_ward, hospital_room, hospital_bed, hospital_location_id,
                    treating_doctor, validation_status, created_by, service_location)
  values (v_ws, v_pat, nullif(p->>'caller_name',''), v_rel, case when lower(coalesce(v_rel,'')) = 'other' then v_rel_other else null end, norm_mobile(nullif(p->>'caller_mobile','')),
          v_source, v_subtype, coalesce(nullif(p->>'priority',''),'routine'),
          nullif(p->>'services_requested',''), nullif(p->>'clinical_notes',''), nullif(p->>'additional_info',''), v_branch,
          nullif(p->>'preferred_slot','')::timestamptz,
          v_case_address, v_case_pincode,
          case when current_setting('app.doctor_intake', true) = 'on' then null else coalesce(nullif(p->>'owner_id','')::uuid, app_uid()) end,
          v_discharge, v_start, v_end, v_disp, v_act,
          v_care_type, v_dm_name, v_dm_rel, case when lower(coalesce(v_dm_rel,'')) = 'other' then v_dm_rel_other else null end, v_dm_mobile, v_spoke_with,
          v_hosp_name, v_hosp_building, v_hosp_floor,
          v_hosp_block, v_hosp_ward, v_hosp_room,
          v_hosp_bed, v_hosp_loc_id, nullif(trim(p->>'treating_doctor'),''), v_val_status, app_uid(), v_service_location)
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

  return jsonb_build_object('case_id', v_case, 'case_no', v_no, 'patient_id', v_pat);
end $$;
grant execute on function create_enquiry(jsonb) to caredesk_app;

-- ---------- 5. doctor_raise_requirement: service_location = 'hospital' ----------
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
    'coordinator_id', v_coord,
    'location_line', coalesce(v_branch, 'Mahim') || ' · ' ||
      coalesce(nullif(v_building, '') || ' · ', '') ||
      coalesce(nullif(v_floor, '') || ' · ', '') ||
      coalesce(v_ward, '') || ' · Bed ' || v_bed
  );
end $$;
grant execute on function doctor_raise_requirement(jsonb) to caredesk_app;

-- ---------- 6. set_case_requirements: support service_location ----------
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
    v_addr := coalesce(nullif(trim(v_branch_addr->>'address'), ''), 'P. D. Hinduja Hospital, ' || v_branch);
    v_pin := nullif(trim(v_branch_addr->>'pincode'), '');
    v_hosp_loc_id := case when p ? 'hospital_location_id' then nullif(p->>'hospital_location_id', '')::uuid else c.hospital_location_id end;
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

  update cases set
    service_location = coalesce(v_srv_loc, 'home'),
    branch = v_branch,
    address = coalesce(v_addr, address),
    pincode = coalesce(v_pin, pincode),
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
    referral_subtype = v_subtype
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
    'referral_subtype', v_subtype
  );
end $$;
grant execute on function set_case_requirements(uuid, jsonb) to caredesk_app;

-- ---------- 7. v_cases: append service_location ----------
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
  c.service_location
from cases c
join patients p on p.id = c.patient_id
left join zones z on z.id = c.zone_id
left join profiles o on o.id = c.owner_id
left join profiles co on co.id = c.coordinator_id
left join profiles doc on doc.id = c.referring_doctor_id;

grant select on v_cases to caredesk_app;

-- ---------- 8. track changes ----------
select public.track_changes();
