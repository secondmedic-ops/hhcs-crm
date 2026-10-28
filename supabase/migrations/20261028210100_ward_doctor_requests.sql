-- =====================================================================
-- CareDesk CRM  |  Hospital doctor requests from the ward
--   Doctor logs in from the hospital ward, enters patient location (branch, building,
--   floor, ward, bed), patient details (MRN), family contact and required home care services.
--   Case is created unowned via create_enquiry (post_discharge referral), desk notified.
-- =====================================================================

-- ---------- 2a. Location master hospital_locations ----------
create table if not exists hospital_locations (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  branch       text not null,
  building     text not null,
  floor        text not null,
  ward         text not null,
  sort_order   int not null default 0,
  active       boolean not null default true,
  created_at   timestamptz not null default now(),
  unique (workspace_id, branch, building, floor, ward)
);

create index if not exists idx_hospital_locations_branch on hospital_locations(workspace_id, branch, active);

alter table hospital_locations enable row level security;

drop policy if exists hospital_locations_read on hospital_locations;
create policy hospital_locations_read on hospital_locations for select using (
  workspace_id = me_ws() and has_role('ward_doctor','agent','telecaller','coordinator','supervisor','medical_desk','client_manager','client_clinical','admin')
);

drop policy if exists hospital_locations_insert on hospital_locations;
create policy hospital_locations_insert on hospital_locations for insert with check (
  workspace_id = me_ws() and has_role('admin','supervisor','client_manager')
);

drop policy if exists hospital_locations_update on hospital_locations;
create policy hospital_locations_update on hospital_locations for update using (
  workspace_id = me_ws() and has_role('admin','supervisor','client_manager')
);

grant select, insert, update on hospital_locations to caredesk_app;

-- Seed default locations idempotently for workspace code 'HHC'
-- Floors and wards beyond these are entered in Settings > Hospital locations; Mahim's real buildings must be confirmed with Hinduja.
insert into hospital_locations(workspace_id, branch, building, floor, ward, sort_order)
select w.id, v.branch, v.building, v.floor, v.ward, v.sort_order
from workspaces w
cross join (values
  ('Khar', 'Building 1', '2nd floor', 'General Ward', 10),
  ('Khar', 'Building 1', 'Ground floor', 'General Ward', 20),
  ('Khar', 'Building 2', 'Ground floor', 'General Ward', 30),
  ('Mahim', 'Main building', 'Ground floor', 'General Ward', 40)
) as v(branch, building, floor, ward, sort_order)
where w.code = 'HHC'
on conflict (workspace_id, branch, building, floor, ward) do nothing;

-- ---------- 2b. Columns on cases ----------
alter table cases add column if not exists hospital_building text;
alter table cases add column if not exists hospital_floor text;
alter table cases add column if not exists hospital_bed text;
alter table cases add column if not exists hospital_location_id uuid references hospital_locations(id);
alter table cases add column if not exists referring_doctor_id uuid references profiles(id);

create index if not exists cases_referring_doctor on cases(referring_doctor_id, created_at desc) where referring_doctor_id is not null;

-- ---------- 2c. Update upsert_patient, trg_case_before_insert, and create_enquiry ----------
create or replace function trg_case_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_code text;
  v_tz text;
  v_day date;
  v_seq int;
  v_candidate text;
  v_prefix text;
  p record;
begin
  select code, timezone into v_code, v_tz from workspaces where id = new.workspace_id;
  v_day := (coalesce(new.created_at, now()) at time zone coalesce(v_tz, 'Asia/Kolkata'))::date;
  v_prefix := coalesce(v_code, 'HHC') || '-' || to_char(v_day, 'YYMMDD') || '-';

  if new.case_no is null then
    loop
      insert into case_counters(workspace_id, day, last_value)
      values (new.workspace_id, v_day, 1)
      on conflict (workspace_id, day)
      do update set last_value = case_counters.last_value + 1
      returning last_value into v_seq;

      v_candidate := v_prefix || lpad(v_seq::text, 5, '0');
      if not exists (select 1 from cases where case_no = v_candidate) then
        new.case_no := v_candidate;
        exit;
      end if;
    end loop;
  end if;

  new.stage := coalesce(new.stage, 'enquiry');
  new.quote_status := coalesce(new.quote_status, 'draft');
  new.subtotal := coalesce(new.subtotal, 0);
  new.total := coalesce(new.total, 0);
  new.discount_amount := coalesce(new.discount_amount, 0);
  new.discount_pct := coalesce(new.discount_pct, 0);
  new.amount_collected := coalesce(new.amount_collected, 0);
  new.payment_status := coalesce(new.payment_status, 'unpaid');
  select * into p from patients where id = new.patient_id;
  new.address := coalesce(new.address, p.address);
  new.pincode := coalesce(new.pincode, p.pincode);
  new.zone_id := coalesce(new.zone_id, p.zone_id, zone_for_pincode(new.workspace_id, coalesce(new.pincode, p.pincode)));
  new.created_by := coalesce(new.created_by, app_uid());
  if current_setting('app.doctor_intake', true) = 'on' then
    new.owner_id := null;
  else
    new.owner_id := coalesce(new.owner_id, app_uid());
  end if;
  return new;
end $$;

create or replace function upsert_patient(p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
  v_ws uuid := coalesce(me_ws(), (p->>'workspace_id')::uuid);
  v_mob text := norm_mobile(p->>'mobile');
  v_mrn text := nullif(trim(p->>'mrn'), '');
  v_gen text := case upper(left(trim(coalesce(p->>'gender', '')), 1)) when 'M' then 'M' when 'F' then 'F' when 'O' then 'O' else null end;
begin
  if not (is_ops() or is_service() or (current_setting('app.doctor_intake', true) = 'on' and has_role('ward_doctor'))) then
    raise exception 'Not allowed for your role';
  end if;
  -- an existing patient can be referenced directly (agents never see full numbers)
  if nullif(p->>'patient_id','') is not null then
    select id into v_id from patients where id = (p->>'patient_id')::uuid and workspace_id = v_ws;
    if v_id is null then raise exception 'Patient not found'; end if;
  end if;
  if v_id is null then
    select id into v_id from patients where workspace_id = v_ws and (
      (v_mob is not null and mobile = v_mob) or
      (v_mob is null and nullif(p->>'email','') is not null and lower(email) = lower(p->>'email'))) limit 1;
  end if;
  if v_id is null then
    begin
      insert into patients(workspace_id, full_name, age, gender, mobile, alt_mobile, email, address, landmark, locality, pincode, city, lat, lng, created_by, mrn)
      values (v_ws, coalesce(nullif(p->>'full_name',''),'Unknown caller'), nullif(p->>'age','')::int, v_gen, v_mob,
              norm_mobile(nullif(p->>'alt_mobile','')), nullif(p->>'email',''), nullif(p->>'address',''), nullif(p->>'landmark',''),
              nullif(p->>'locality',''), nullif(p->>'pincode',''), coalesce(nullif(p->>'city',''),'Mumbai'),
              nullif(p->>'lat','')::float8, nullif(p->>'lng','')::float8, app_uid(), v_mrn)
      returning id into v_id;
    exception when unique_violation then
      if v_mob is not null then
        select id into v_id from patients where workspace_id = v_ws and mobile = v_mob;
      end if;
      if v_id is null and nullif(p->>'email','') is not null then
        select id into v_id from patients where workspace_id = v_ws and lower(email) = lower(p->>'email');
      end if;
      if v_id is null then raise; end if;
      update patients set
        full_name = coalesce(nullif(p->>'full_name',''), full_name),
        age = coalesce(nullif(p->>'age','')::int, age),
        gender = coalesce(v_gen, gender),
        email = coalesce(nullif(p->>'email',''), email),
        address = coalesce(nullif(p->>'address',''), address),
        landmark = coalesce(nullif(p->>'landmark',''), landmark),
        locality = coalesce(nullif(p->>'locality',''), locality),
        pincode = coalesce(nullif(p->>'pincode',''), pincode),
        lat = coalesce(nullif(p->>'lat','')::float8, lat),
        lng = coalesce(nullif(p->>'lng','')::float8, lng),
        mrn = coalesce(mrn, v_mrn)
      where id = v_id;
    end;
  else
    update patients set
      full_name = coalesce(nullif(p->>'full_name',''), full_name),
      age = coalesce(nullif(p->>'age','')::int, age),
      gender = coalesce(v_gen, gender),
      email = coalesce(nullif(p->>'email',''), email),
      address = coalesce(nullif(p->>'address',''), address),
      landmark = coalesce(nullif(p->>'landmark',''), landmark),
      locality = coalesce(nullif(p->>'locality',''), locality),
      pincode = coalesce(nullif(p->>'pincode',''), pincode),
      lat = coalesce(nullif(p->>'lat','')::float8, lat),
      lng = coalesce(nullif(p->>'lng','')::float8, lng),
      mrn = coalesce(mrn, v_mrn)
    where id = v_id;
  end if;
  return v_id;
end $$;

grant execute on function upsert_patient(jsonb) to caredesk_app;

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
  v_dm_mobile text;
  v_spoke_with text;
  v_val_status text;
  v_days jsonb := coalesce(p->'service_days', '{}'::jsonb);
begin
  if not (is_ops() or is_service() or (current_setting('app.doctor_intake', true) = 'on' and has_role('ward_doctor'))) then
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

  v_source := coalesce(nullif(p->>'source_channel',''), 'phone');
  v_subtype := case when v_source = 'referral' then nullif(trim(p->>'referral_subtype'), '') else null end;
  v_care_type := coalesce(nullif(trim(p->>'care_type'), ''), 'standard');
  v_disp := coalesce(nullif(trim(p->>'intake_disposition'), ''), case when v_care_type = 'post_discharge' then 'requirement_captured' else null end);
  v_act := coalesce(nullif(trim(p->>'action_taken'), ''), 'Case created');
  v_dm_name := coalesce(nullif(trim(p->>'decision_maker_name'), ''), nullif(trim(p->>'caller_name'), ''));
  v_dm_rel := coalesce(nullif(trim(p->>'decision_maker_relation'), ''), nullif(trim(p->>'caller_relation'), ''));
  v_dm_mobile := coalesce(norm_mobile(nullif(p->>'decision_maker_mobile', '')), norm_mobile(nullif(p->>'caller_mobile', '')));
  v_spoke_with := nullif(trim(p->>'spoke_with'), '');
  v_val_status := case when v_care_type = 'post_discharge' then 'pending' else 'not_required' end;

  -- Only link patient from call if agent did not supply explicit patient name/details
  if nullif(p->'patient'->>'patient_id','') is null
     and nullif(p->'patient'->>'mobile','') is null
     and nullif(trim(p->'patient'->>'full_name'),'') is null
     and nullif(p->>'call_id','') is not null then
    p := jsonb_set(p, '{patient,patient_id}', coalesce(to_jsonb((select patient_id from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws)), 'null'::jsonb));
  end if;

  -- new caller on a linked call: take the number from the call record when no mobile is typed. Not when a different
  -- patient is entered on a known caller's call (that number belongs to the known patient).
  if nullif(p->'patient'->>'patient_id','') is null
     and nullif(p->'patient'->>'mobile','') is null
     and nullif(p->>'call_id','') is not null
     and (nullif(trim(p->'patient'->>'full_name'),'') is null
          or (select patient_id from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws) is null) then
    p := jsonb_set(p, '{patient,mobile}', coalesce(to_jsonb((select customer_number from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws)), 'null'::jsonb));
  end if;

  if nullif(p->>'caller_mobile','') is null and nullif(p->>'call_id','') is not null then
    p := p || jsonb_build_object('caller_mobile', (select customer_number from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws));
  end if;

  -- branch: as chosen, else the IVR department of the call when it names a branch
  v_branch := nullif(trim(p->>'branch'), '');
  if v_branch is null and nullif(p->>'call_id','') is not null then
    select b into v_branch from calls cl, workspaces w, jsonb_array_elements_text(coalesce(w.settings->'branches', '[]'::jsonb)) b
     where cl.id = (p->>'call_id')::uuid and w.id = cl.workspace_id and cl.department ilike '%' || b || '%' limit 1;
  end if;

  v_pat := upsert_patient(p->'patient' || jsonb_build_object('workspace_id', v_ws));
  if (p->>'consent')::boolean then
    update patients set consent_verbal_at = coalesce(consent_verbal_at, now()),
                        consent_verbal_call_id = coalesce(nullif(p->>'call_id','')::uuid, consent_verbal_call_id)
    where id = v_pat;
  end if;

  perform set_config('app.routing', 'off', true);
  insert into cases(workspace_id, patient_id, caller_name, caller_relation, caller_mobile, source_channel, referral_subtype, priority,
                    services_requested, clinical_notes, additional_info, branch, preferred_slot, address, pincode, owner_id,
                    expected_discharge_on, requested_service_start_on, requested_service_end_on, intake_disposition, action_taken,
                    care_type, decision_maker_name, decision_maker_relation, decision_maker_mobile, spoke_with,
                    hospital_name, hospital_ward, treating_doctor, validation_status)
  values (v_ws, v_pat, nullif(p->>'caller_name',''), nullif(p->>'caller_relation',''), norm_mobile(nullif(p->>'caller_mobile','')),
          v_source, v_subtype, coalesce(nullif(p->>'priority',''),'routine'),
          nullif(p->>'services_requested',''), nullif(p->>'clinical_notes',''), nullif(p->>'additional_info',''), v_branch,
          nullif(p->>'preferred_slot','')::timestamptz,
          nullif(p->'patient'->>'address',''), nullif(p->'patient'->>'pincode',''),
          case when current_setting('app.doctor_intake', true) = 'on' then null else coalesce(nullif(p->>'owner_id','')::uuid, app_uid()) end,
          v_discharge, v_start, v_end, v_disp, v_act,
          v_care_type, v_dm_name, v_dm_rel, v_dm_mobile, v_spoke_with,
          nullif(trim(p->>'hospital_name'),''), nullif(trim(p->>'hospital_ward'),''), nullif(trim(p->>'treating_doctor'),''), v_val_status)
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
    perform log_interaction(v_case, v_source, 'inbound', 'Enquiry captured · case ID generated', p->>'services_requested');
  end if;
  if (p->>'consent')::boolean then
    perform log_interaction(v_case, 'system', 'internal', 'Consent recorded (verbal)', null);
  end if;
  if (select array_length(array(select jsonb_array_elements_text(coalesce(p->'service_ids','[]'::jsonb))),1)) > 0 then
    -- service days only on items charged by time; the item trigger prices the line and works out qty from the days
    insert into case_items(case_id, service_id, period_days)
    select v_case, ids.sid,
           case when period_qty(s.unit, s.category, (v_days->>ids.sid::text)::int, 1) is not null then (v_days->>ids.sid::text)::int end
    from (select distinct x::uuid sid from jsonb_array_elements_text(p->'service_ids') x) ids
    left join services s on s.id = ids.sid;
  end if;
  perform set_config('app.routing', 'on', true);
  perform route_case(v_case);
  return jsonb_build_object('case_id', v_case, 'case_no', v_no, 'patient_id', v_pat);
end $$;

grant execute on function create_enquiry(jsonb) to caredesk_app;

-- ---------- 2d. RPC doctor_raise_requirement ----------
create or replace function doctor_raise_requirement(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_loc record;
  v_bed text;
  v_pat_name text;
  v_mrn text;
  v_dm_name text;
  v_dm_mobile text;
  v_dm_rel text;
  v_req_text text;
  v_valid_sids uuid[];
  v_priority text;
  v_dup_no text;
  v_doc_name text;
  v_doc_phone text;
  v_services_requested text;
  v_payload jsonb;
  v_res jsonb;
  v_case_id uuid;
  v_case_no text;
  v_pat_id uuid;
begin
  perform set_config('app.rpc', 'on', true);
  if not has_role('ward_doctor') then
    raise exception 'Only hospital doctors can raise ward requests';
  end if;

  -- 1. Location
  if nullif(p->>'location_id', '') is null then
    raise exception 'Pick the patient''s ward';
  end if;
  select * into v_loc from hospital_locations
  where id = (p->>'location_id')::uuid and workspace_id = me_ws() and active;
  if not found then
    raise exception 'Pick the patient''s ward';
  end if;

  -- 2. Bed
  v_bed := trim(coalesce(p->>'bed', ''));
  if length(v_bed) < 1 or length(v_bed) > 20 or v_bed !~ '^[A-Za-z0-9 /-]+$' then
    raise exception 'Enter the bed number';
  end if;

  -- 3. Patient details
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

  -- 4. Family contact
  v_dm_name := trim(coalesce(p->>'decision_maker_name', ''));
  v_dm_mobile := norm_mobile(p->>'decision_maker_mobile');
  if v_dm_name = '' or v_dm_mobile is null or length(v_dm_mobile) <> 13 or left(v_dm_mobile, 3) <> '+91' then
    raise exception 'Enter a valid 10-digit family mobile';
  end if;
  v_dm_rel := nullif(trim(coalesce(p->>'decision_maker_relation', '')), '');

  -- 5. Family agreement
  if coalesce((p->>'family_agreed')::boolean, false) is not true then
    raise exception 'Confirm the family agrees to be called by HHCS';
  end if;

  -- 6. Requirements
  v_req_text := nullif(trim(coalesce(p->>'requirements', '')), '');
  select array_agg(id) into v_valid_sids from services
  where workspace_id = me_ws() and active
    and id in (select (jsonb_array_elements_text(coalesce(p->'service_ids', '[]'::jsonb)))::uuid);

  if (v_valid_sids is null or array_length(v_valid_sids, 1) = 0) and v_req_text is null then
    raise exception 'Add at least one requirement';
  end if;

  -- 7. Priority
  v_priority := lower(trim(coalesce(p->>'priority', 'routine')));
  if v_priority not in ('routine', 'urgent') then
    v_priority := 'routine';
  end if;

  -- Duplicate guard: open case in last 24h for same MRN by same doctor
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

  -- Build payload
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
    'decision_maker_mobile', v_dm_mobile,
    'source_channel', 'referral',
    'referral_subtype', 'Doctor',
    'care_type', 'post_discharge',
    'intake_disposition', 'requirement_captured',
    'action_taken', 'Requirement raised by hospital doctor from the ward',
    'priority', v_priority,
    'branch', v_loc.branch,
    'hospital_name', 'P. D. Hinduja Hospital, ' || v_loc.branch,
    'hospital_ward', v_loc.ward,
    'treating_doctor', v_doc_name,
    'services_requested', v_services_requested,
    'clinical_notes', nullif(trim(coalesce(p->>'clinical_notes', '')), ''),
    'additional_info', nullif(trim(coalesce(p->>'additional_info', '')), ''),
    'service_ids', coalesce(p->'service_ids', '[]'::jsonb),
    'service_days', coalesce(p->'service_days', '{}'::jsonb),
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

  -- Ensure patient MRN is preserved
  update patients set mrn = v_mrn where id = v_pat_id and (mrn is null or mrn like 'P-%');

  -- Update case details
  update cases set
    owner_id = null,
    hospital_building = v_loc.building,
    hospital_floor = v_loc.floor,
    hospital_bed = v_bed,
    hospital_location_id = v_loc.id,
    referring_doctor_id = app_uid(),
    hospital_room = null
  where id = v_case_id;

  -- Log interactions
  perform log_interaction(
    v_case_id,
    'referral',
    'inbound',
    'Ward request from Dr ' || coalesce(v_doc_name, 'Doctor') || ' · ' || v_loc.branch || ', ' || v_loc.building || ', ' || v_loc.floor || ', ' || v_loc.ward || ', bed ' || v_bed,
    null
  );
  perform log_interaction(
    v_case_id,
    'note',
    'internal',
    'Family agreed to be called (doctor confirmed)',
    null
  );

  -- Notify the desk (agent and coordinator)
  insert into notifications(workspace_id, user_id, role, kind, title, body, link)
  values
    (me_ws(), null, 'agent', 'doctor_request', 'New ward request · ' || v_case_no, v_loc.branch || ' · ' || v_loc.ward || ' · bed ' || v_bed || ' · ' || v_priority, '/cases/' || v_case_id),
    (me_ws(), null, 'coordinator', 'doctor_request', 'New ward request · ' || v_case_no, v_loc.branch || ' · ' || v_loc.ward || ' · bed ' || v_bed || ' · ' || v_priority, '/cases/' || v_case_id);

  return jsonb_build_object('case_id', v_case_id, 'case_no', v_case_no);
end $$;

grant execute on function doctor_raise_requirement(jsonb) to caredesk_app;

-- ---------- 2e. Read RPCs for the doctor ----------
create or replace function doctor_form_options() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_branches jsonb;
  v_locations jsonb;
  v_services jsonb;
begin
  if not has_role('ward_doctor') then
    raise exception 'Only hospital doctors can access doctor form options';
  end if;

  select coalesce(settings->'branches', '[]'::jsonb) into v_branches from workspaces where id = me_ws();

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', id,
    'branch', branch,
    'building', building,
    'floor', floor,
    'ward', ward,
    'sort_order', sort_order
  ) order by branch, sort_order, building, floor, ward), '[]'::jsonb)
  into v_locations
  from hospital_locations
  where workspace_id = me_ws() and active;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', id,
    'code', code,
    'name', name,
    'category', category,
    'unit', unit
  ) order by category, name), '[]'::jsonb)
  into v_services
  from services
  where workspace_id = me_ws() and active;

  return jsonb_build_object(
    'branches', v_branches,
    'locations', v_locations,
    'services', v_services
  );
end $$;

grant execute on function doctor_form_options() to caredesk_app;

create or replace function my_ward_requests(p_limit int default 50) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_limit int := greatest(1, least(coalesce(p_limit, 50), 200));
  v_out jsonb;
begin
  if not has_role('ward_doctor') then
    raise exception 'Only hospital doctors can view ward requests';
  end if;

  select coalesce(jsonb_agg(t.row), '[]'::jsonb) into v_out
  from (
    select jsonb_build_object(
      'id', c.id,
      'case_no', c.case_no,
      'created_at', c.created_at,
      'patient_name', pt.full_name,
      'mrn', pt.mrn,
      'branch', c.branch,
      'hospital_building', c.hospital_building,
      'hospital_floor', c.hospital_floor,
      'hospital_ward', c.hospital_ward,
      'hospital_bed', c.hospital_bed,
      'priority', c.priority,
      'services_requested', c.services_requested,
      'stage', c.stage,
      'journey_state', c.journey_state,
      'validation_status', c.validation_status,
      'desk_contacted_at', (
        select min(i.occurred_at)
        from interactions i
        where i.case_id = c.id and (i.direction = 'outbound' or i.call_id is not null)
      ),
      'cancel_reason', c.cancel_reason
    ) as row
    from cases c
    left join patients pt on pt.id = c.patient_id
    where c.workspace_id = me_ws()
      and c.referring_doctor_id = app_uid()
    order by c.created_at desc
    limit v_limit
  ) t;

  return v_out;
end $$;

grant execute on function my_ward_requests(int) to caredesk_app;

create or replace function ward_request_note(p_case uuid, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_note text := trim(coalesce(p_note, ''));
  v_doc_name text;
begin
  if not has_role('ward_doctor') then
    raise exception 'Only hospital doctors can add notes to ward requests';
  end if;

  if length(v_note) < 1 or length(v_note) > 1000 then
    raise exception 'Note must be between 1 and 1000 characters';
  end if;

  select * into c from cases
  where id = p_case and workspace_id = me_ws() and referring_doctor_id = app_uid();
  if not found then
    raise exception 'Case not found or not your request';
  end if;

  if c.stage in ('closed', 'cancelled') then
    raise exception 'Cannot add note to a closed or cancelled request';
  end if;

  select full_name into v_doc_name from profiles where id = app_uid();

  perform log_interaction(p_case, 'note', 'internal', 'Doctor note from Dr ' || coalesce(v_doc_name, 'Doctor'), v_note);

  if c.coordinator_id is not null then
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (c.workspace_id, c.coordinator_id, 'doctor_request', 'Doctor added a note · ' || c.case_no, 'New follow-up note from doctor', '/cases/' || c.id);
  elsif c.owner_id is not null then
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (c.workspace_id, c.owner_id, 'doctor_request', 'Doctor added a note · ' || c.case_no, 'New follow-up note from doctor', '/cases/' || c.id);
  else
    insert into notifications(workspace_id, user_id, role, kind, title, body, link)
    values (c.workspace_id, null, 'agent', 'doctor_request', 'Doctor added a note · ' || c.case_no, 'New follow-up note from doctor', '/cases/' || c.id);
  end if;
end $$;

grant execute on function ward_request_note(uuid, text) to caredesk_app;

create or replace function ward_request_move(p_case uuid, p_location uuid, p_bed text) returns void
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_loc record;
  v_bed text := trim(coalesce(p_bed, ''));
begin
  if not has_role('ward_doctor') then
    raise exception 'Only hospital doctors can update patient bed location';
  end if;

  select * into v_loc from hospital_locations
  where id = p_location and workspace_id = me_ws() and active;
  if not found then
    raise exception 'Pick the patient''s ward';
  end if;

  if length(v_bed) < 1 or length(v_bed) > 20 or v_bed !~ '^[A-Za-z0-9 /-]+$' then
    raise exception 'Enter the bed number';
  end if;

  select * into c from cases
  where id = p_case and workspace_id = me_ws() and referring_doctor_id = app_uid();
  if not found then
    raise exception 'Case not found or not your request';
  end if;

  if c.stage in ('closed', 'cancelled') then
    raise exception 'Cannot update location on a closed or cancelled request';
  end if;

  update cases set
    branch = v_loc.branch,
    hospital_name = 'P. D. Hinduja Hospital, ' || v_loc.branch,
    hospital_building = v_loc.building,
    hospital_floor = v_loc.floor,
    hospital_ward = v_loc.ward,
    hospital_bed = v_bed,
    hospital_location_id = v_loc.id
  where id = p_case;

  perform log_interaction(
    p_case,
    'note',
    'internal',
    'Patient moved to ' || v_loc.branch || ', ' || v_loc.building || ', ' || v_loc.floor || ', ' || v_loc.ward || ', bed ' || v_bed,
    null
  );

  if c.coordinator_id is not null then
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (c.workspace_id, c.coordinator_id, 'doctor_request', 'Patient moved · ' || c.case_no, v_loc.branch || ' · ' || v_loc.ward || ' · bed ' || v_bed, '/cases/' || c.id);
  elsif c.owner_id is not null then
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (c.workspace_id, c.owner_id, 'doctor_request', 'Patient moved · ' || c.case_no, v_loc.branch || ' · ' || v_loc.ward || ' · bed ' || v_bed, '/cases/' || c.id);
  else
    insert into notifications(workspace_id, user_id, role, kind, title, body, link)
    values (c.workspace_id, null, 'agent', 'doctor_request', 'Patient moved · ' || c.case_no, v_loc.branch || ' · ' || v_loc.ward || ' · bed ' || v_bed, '/cases/' || c.id);
  end if;
end $$;

grant execute on function ward_request_move(uuid, uuid, text) to caredesk_app;

-- ---------- 2f. Extend v_cases ----------
do $$
declare v_def text;
begin
  if not exists (select 1 from pg_attribute where attrelid = 'v_cases'::regclass and attname = 'hospital_location_id' and not attisdropped) then
    v_def := rtrim(trim(pg_get_viewdef('v_cases'::regclass, true)), ';');
    execute 'create or replace view v_cases with (security_invoker = true) as select previous.*, x.hospital_building, x.hospital_floor, x.hospital_bed, x.hospital_location_id, x.referring_doctor_id, x.referring_doctor_name from ('
      || v_def || ') previous left join lateral (select c.hospital_building, c.hospital_floor, c.hospital_bed, c.hospital_location_id, c.referring_doctor_id, p.full_name as referring_doctor_name from cases c left join profiles p on p.id = c.referring_doctor_id where c.id = previous.id) x on true';
  end if;
end $$;

grant select on v_cases to caredesk_app;

-- ---------- 2g. Exclude ward_doctor from direct services read (doctors use doctor_form_options) ----------
drop policy if exists services_read on services;
create policy services_read on services for select using (
  workspace_id = me_ws() and not has_role('ward_doctor') and (
    not (has_role('provider') or (has_role('field_staff') and me_provider() is not null))
    or (category = any(me_provider_categories()) and category not in ('lab','xray','ecg','visit'))
  )
);

-- ---------- 2h. Live change tracking ----------
select public.track_changes();
