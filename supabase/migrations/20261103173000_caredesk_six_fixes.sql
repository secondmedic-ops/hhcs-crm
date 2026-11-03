-- Migration: 20261103173000_caredesk_six_fixes.sql
-- Fixes:
-- 1. Coordinator creator access & backfill created_by
-- 2. Atomic, unique, non-resetting case numbers in IST
-- 3. caller_relation_other column and display in v_cases
-- 4. doctor_form_options service deduplication
-- 5. doctor_raise_requirement manpower staff_count forwarding

-- ---------- 1. Schema additions ----------
alter table cases add column if not exists caller_relation_other text;
alter table cases add column if not exists decision_maker_relation_other text;

-- Ensure unique constraint on cases.case_no exists
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'cases'::regclass and contype = 'u'
      and conname = 'cases_case_no_key'
  ) then
    alter table cases add constraint cases_case_no_key unique (case_no);
  end if;
end $$;

-- ---------- 2. Backfill historical cases missing created_by ----------
update cases c
set created_by = coalesce(c.owner_id, (
  select h.changed_by from case_stage_history h
  where h.case_id = c.id
  order by h.changed_at asc limit 1
))
where c.created_by is null;

-- ---------- 3. Visibility: can_see_case() ----------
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
      or (me.role::text in ('agent','telecaller') and (c.owner_id = me.id or c.created_by = me.id or c.owner_id is null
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

-- Ensure RLS on cases and case_items uses can_see_case
drop policy if exists cases_read on cases;
create policy cases_read on cases for select using (can_see_case(id));

drop policy if exists items_read on case_items;
create policy items_read on case_items for select using (
  can_see_case(case_id) and (
    not (has_role('provider') or (has_role('field_staff') and me_provider() is not null))
    or (category = any(me_provider_categories()) and category not in ('lab','xray','ecg','visit'))
  )
);

-- ---------- 4. Atomic, non-resetting case numbers in IST ----------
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
  new.owner_id := coalesce(new.owner_id, app_uid());
  return new;
end $$;

-- ---------- 5. create_enquiry: caller_relation_other & structured items ----------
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
begin
  if not (is_ops() or is_service() or (current_setting('app.doctor_intake', true) = 'on' and has_role('ward_doctor')) or current_setting('app.email_intake', true) = 'on') then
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
  insert into cases(workspace_id, patient_id, caller_name, caller_relation, caller_relation_other, caller_mobile, source_channel, referral_subtype, priority,
                    services_requested, clinical_notes, additional_info, branch, preferred_slot, address, pincode, owner_id,
                    expected_discharge_on, requested_service_start_on, requested_service_end_on, intake_disposition, action_taken,
                    care_type, decision_maker_name, decision_maker_relation, decision_maker_relation_other, decision_maker_mobile, spoke_with,
                    hospital_name, hospital_building, hospital_floor, hospital_block, hospital_ward, hospital_room, hospital_bed,
                    treating_doctor, validation_status, created_by)
  values (v_ws, v_pat, nullif(p->>'caller_name',''), v_rel, case when lower(coalesce(v_rel,'')) = 'other' then v_rel_other else null end, norm_mobile(nullif(p->>'caller_mobile','')),
          v_source, v_subtype, coalesce(nullif(p->>'priority',''),'routine'),
          nullif(p->>'services_requested',''), nullif(p->>'clinical_notes',''), nullif(p->>'additional_info',''), v_branch,
          nullif(p->>'preferred_slot','')::timestamptz,
          nullif(p->'patient'->>'address',''), nullif(p->'patient'->>'pincode',''),
          case when current_setting('app.doctor_intake', true) = 'on' then null else coalesce(nullif(p->>'owner_id','')::uuid, app_uid()) end,
          v_discharge, v_start, v_end, v_disp, v_act,
          v_care_type, v_dm_name, v_dm_rel, case when lower(coalesce(v_dm_rel,'')) = 'other' then v_dm_rel_other else null end, v_dm_mobile, v_spoke_with,
          nullif(trim(p->>'hospital_name'),''), nullif(trim(p->>'hospital_building'),''), nullif(trim(p->>'hospital_floor'),''),
          nullif(trim(p->>'hospital_block'),''), nullif(trim(p->>'hospital_ward'),''), nullif(trim(p->>'hospital_room'),''),
          nullif(trim(p->>'hospital_bed'),''), nullif(trim(p->>'treating_doctor'),''), v_val_status, app_uid())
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

-- ---------- 6. doctor_raise_requirement: support staff_count & items ----------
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

  -- Notify the desk (agent and coordinator)
  insert into notifications(workspace_id, user_id, role, kind, title, body, link)
  values
    (me_ws(), null, 'agent', 'doctor_request', 'New ward request · ' || v_case_no, coalesce(v_branch, 'Mahim') || ' · ' || coalesce(v_ward, '') || ' · bed ' || v_bed || ' · ' || v_priority, '/cases/' || v_case_id),
    (me_ws(), null, 'coordinator', 'doctor_request', 'New ward request · ' || v_case_no, coalesce(v_branch, 'Mahim') || ' · ' || coalesce(v_ward, '') || ' · bed ' || v_bed || ' · ' || v_priority, '/cases/' || v_case_id);

  return jsonb_build_object(
    'case_id', v_case_id,
    'case_no', v_case_no,
    'patient_id', v_pat_id
  );
end $$;
grant execute on function doctor_raise_requirement(jsonb) to caredesk_app;

-- ---------- 7. doctor_form_options: deduplicate services by category & name ----------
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
  from (
    select distinct on (workspace_id, category, name) id, code, name, category, unit
    from services
    where workspace_id = me_ws() and active
    order by workspace_id, category, name, code
  ) s;

  return jsonb_build_object(
    'branches', v_branches,
    'locations', v_locations,
    'services', v_services
  );
end $$;
grant execute on function doctor_form_options() to caredesk_app;

-- ---------- 8. v_cases view update with caller_relation_other ----------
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
  doc.full_name as referring_doctor_name
from cases c
join patients p on p.id = c.patient_id
left join zones z on z.id = c.zone_id
left join profiles o on o.id = c.owner_id
left join profiles co on co.id = c.coordinator_id
left join profiles doc on doc.id = c.referring_doctor_id;

grant select on v_cases to caredesk_app;

-- Reinstall change tracking
select public.track_changes();
