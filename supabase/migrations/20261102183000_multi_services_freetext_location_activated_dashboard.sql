-- Migration: 20261102183000_multi_services_freetext_location_activated_dashboard.sql
-- Description:
--   1. Multiple service entries with independent quantity, days, shift and pricing
--   2. Free-text hospital location fields (building, floor, block, ward, bed) across cases and physical assessments
--   3. Dedicated activated cases dashboard RPC for management and operations

-- =====================================================================
-- 1. Multiple Service Entries & Shifts
-- =====================================================================
alter table case_items add column if not exists shift text;
alter table case_items add column if not exists staff_count integer not null default 1 check (staff_count >= 1);

comment on column case_items.shift is 'Duty shift for manpower services (e.g. day, night, 12h_day, 12h_night)';
comment on column case_items.staff_count is 'Number of staff / nurses required for this line item (default 1)';

-- Replace trg_item_price() to calculate qty = staff_count * period_qty(...)
create or replace function trg_item_price() returns trigger
language plpgsql security definer set search_path = public as $$
declare s record; c record;
begin
  select * into c from cases where id = new.case_id;
  if c.stage not in ('enquiry','pricing') and not is_service() then
    raise exception 'Services can only be changed during Enquiry or Pricing';
  end if;
  if tg_op = 'INSERT' or new.service_id is distinct from old.service_id or current_setting('app.price_refresh', true) = 'on' then
    select * into s from services where id = new.service_id and workspace_id = c.workspace_id and active;
    if not found then raise exception 'Service is not on the approved rate card'; end if;
    new.unit_price := s.price;          -- any client-supplied price is ignored
    new.service_code := s.code; new.service_name := s.name; new.category := s.category;
    new.unit := s.unit; new.price_version := s.version; new.price_tax_basis := s.tax_basis; new.priced_at := now();
  else
    new.unit_price := old.unit_price; new.service_code := old.service_code; new.service_name := old.service_name;
    new.category := old.category; new.unit := old.unit; new.price_version := old.price_version;
    new.price_tax_basis := old.price_tax_basis; new.priced_at := old.priced_at;
  end if;

  new.staff_count := greatest(1, coalesce(new.staff_count, 1));
  if new.period_days is not null then
    if new.service_start_on is null then
      new.service_start_on := coalesce(c.requested_service_start_on, c.expected_discharge_on, ws_today(c.workspace_id));
    end if;
    new.qty := new.staff_count * period_qty(new.unit, new.category, new.period_days, new.cover_per_day);
    if new.qty is null then
      raise exception '% is not charged by time: enter a quantity instead of a service period', new.service_name;
    end if;
  else
    new.service_start_on := null;
    new.qty := coalesce(new.qty, new.staff_count, 1);
  end if;
  new.line_total := new.unit_price * new.qty;
  return new;
end $$;

drop function if exists set_item_period(uuid, int, date, int);
-- Update set_item_period() to allow updating shift and staff_count
create or replace function set_item_period(
  p_item uuid,
  p_days int,
  p_start date default null,
  p_cover int default null,
  p_shift text default null,
  p_staff_count int default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare i record; c record;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  select * into i from case_items where id = p_item;
  if not found or not can_see_case(i.case_id) then raise exception 'Item not found'; end if;
  select * into c from cases where id = i.case_id;
  if c.stage not in ('enquiry','pricing') then raise exception 'Services can only be changed during Enquiry or Pricing'; end if;
  if p_days is not null and (p_days < 1 or p_days > 365) then
    raise exception 'Service period must be 1 to 365 days';
  end if;
  if p_cover is not null and p_cover not in (1, 2) then
    raise exception 'Cover must be 1 or 2 shifts a day';
  end if;
  if p_staff_count is not null and p_staff_count < 1 then
    raise exception 'Quantity must be at least 1';
  end if;

  update case_items
  set period_days = p_days,
      service_start_on = case when p_days is null then null else coalesce(p_start, service_start_on) end,
      cover_per_day = coalesce(p_cover, cover_per_day),
      shift = coalesce(p_shift, shift),
      staff_count = coalesce(p_staff_count, staff_count)
  where id = p_item;

  select * into i from case_items where id = p_item;
  select * into c from cases where id = i.case_id;

  perform log_interaction(i.case_id, 'system', 'internal',
    'Service period: ' || i.service_name || case
      when p_days is null then ' cleared'
      else ' ' || i.period_days || ' days' || coalesce(', shift ' || i.shift, '') || coalesce(', ' || i.staff_count || ' staff', '')
           || ', ' || to_char(i.service_start_on, 'DD Mon YYYY') || ' to ' || to_char(i.service_end_on, 'DD Mon YYYY')
    end, null);

  return jsonb_build_object(
    'item_id', i.id,
    'qty', i.qty,
    'staff_count', i.staff_count,
    'shift', i.shift,
    'line_total', i.line_total,
    'period_days', i.period_days,
    'service_start_on', i.service_start_on,
    'service_end_on', i.service_end_on,
    'cover_per_day', i.cover_per_day,
    'subtotal', c.subtotal,
    'total', c.total
  );
end $$;

grant execute on function set_item_period(uuid, int, date, int, text, int) to caredesk_app;
-- backwards-compatible overload



-- =====================================================================
-- 2. Free-Text Location Fields
-- =====================================================================
alter table cases add column if not exists hospital_block text;
alter table discharge_assessments add column if not exists hospital_building text;
alter table discharge_assessments add column if not exists hospital_floor text;
alter table discharge_assessments add column if not exists hospital_block text;
alter table discharge_assessments add column if not exists hospital_ward text;
alter table discharge_assessments add column if not exists hospital_room text;
alter table discharge_assessments add column if not exists hospital_bed text;

comment on column cases.hospital_block is 'Hospital block / wing (e.g. West, South, North, Khadki buildings)';

-- Add hospital_block to v_cases idempotently
do $$ declare v_def text; begin
  if not exists (select 1 from pg_attribute where attrelid = 'v_cases'::regclass and attname = 'hospital_block' and not attisdropped) then
    v_def := rtrim(trim(pg_get_viewdef('v_cases'::regclass, true)), ';');
    execute 'create or replace view v_cases with (security_invoker = true) as select previous.*, x.hospital_block from ('
      || v_def || ') previous left join lateral (select c.hospital_block from cases c where c.id = previous.id) x on true';
  end if;
end $$;
grant select on v_cases to caredesk_app;

-- Update set_intake to persist free-text location fields
create or replace function set_intake(p_case uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c record; v_type text; v_disp text; v_label text;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then raise exception 'Case not found'; end if;
  if c.stage in ('closed','cancelled') then raise exception 'Case is %; reopen it first.', c.stage; end if;
  v_type := coalesce(nullif(p->>'care_type',''), c.care_type);
  v_disp := coalesce(nullif(p->>'intake_disposition',''), c.intake_disposition);
  if v_disp is null then raise exception 'Choose the interaction reason'; end if;
  if v_type = 'post_discharge' and v_disp = 'requirement_captured' then
    if coalesce(nullif(p->>'spoke_with',''), c.spoke_with) is null then raise exception 'Say who you spoke with'; end if;
    if coalesce(nullif(p->>'expected_discharge_on','')::date, c.expected_discharge_on) is null then raise exception 'Enter the expected discharge date'; end if;
  end if;
  update cases set
    care_type = v_type,
    intake_disposition = v_disp,
    action_taken = coalesce(nullif(p->>'action_taken',''), action_taken),
    hospital_name = coalesce(nullif(p->>'hospital_name',''), hospital_name),
    hospital_building = coalesce(nullif(p->>'hospital_building',''), hospital_building),
    hospital_floor = coalesce(nullif(p->>'hospital_floor',''), hospital_floor),
    hospital_block = coalesce(nullif(p->>'hospital_block',''), hospital_block),
    hospital_ward = coalesce(nullif(p->>'hospital_ward',''), hospital_ward),
    hospital_room = coalesce(nullif(p->>'hospital_room',''), hospital_room),
    hospital_bed = coalesce(nullif(p->>'hospital_bed',''), hospital_bed),
    treating_doctor = coalesce(nullif(p->>'treating_doctor',''), treating_doctor),
    expected_discharge_on = coalesce(nullif(p->>'expected_discharge_on','')::date, expected_discharge_on),
    spoke_with = coalesce(nullif(p->>'spoke_with',''), spoke_with),
    decision_maker_name = coalesce(nullif(p->>'decision_maker_name',''), decision_maker_name),
    decision_maker_relation = coalesce(nullif(p->>'decision_maker_relation',''), decision_maker_relation),
    decision_maker_mobile = coalesce(norm_mobile(nullif(p->>'decision_maker_phone','')), norm_mobile(nullif(p->>'decision_maker_mobile','')), decision_maker_mobile),
    clinical_notes = coalesce(nullif(p->>'clinical_notes',''), nullif(p->>'clinical_status',''), clinical_notes),
    services_requested = coalesce(nullif(p->>'services_requested',''), services_requested),
    plan_days = coalesce(nullif(p->>'plan_days','')::int, plan_days)
  where id = p_case;
  if v_type = 'post_discharge' and c.validation_status = 'not_required' then
    perform rpc_on();
    update cases set validation_status = 'pending' where id = p_case;
    perform sla_start(c.workspace_id, 'validation', p_case, null, null);
  end if;
  if v_type = 'post_discharge' and c.signoff_at is null then
    update case_referrals set status = 'cancelled', updated_at = now()
     where case_id = p_case and auto and status = 'new';
    if found then
      perform log_interaction(p_case, 'system', 'internal', 'Partner leads on hold until the family signs off', null);
    end if;
  end if;
  v_label := initcap(replace(v_disp, '_', ' '));
  perform log_interaction(p_case, 'system', 'internal',
    'Intake' || case when v_type = 'post_discharge' then ' (post-discharge)' else '' end || ': ' || v_label
    || case when nullif(p->>'action_taken','') is not null then ' · ' || (p->>'action_taken') else '' end,
    null, null, jsonb_build_object('disposition', v_disp, 'action_taken', p->>'action_taken'));
  return (select jsonb_build_object('care_type', care_type, 'intake_disposition', intake_disposition,
                                    'action_taken', action_taken,
                                    'validation_status', validation_status) from cases where id = p_case);
end $$;

grant execute on function set_intake(uuid, jsonb) to caredesk_app;

-- Update record_validation to persist free-text location fields
create or replace function record_validation(p_case uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c record; a record; v_ready text; v_items int := 0; x jsonb; v_type text;
begin
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then raise exception 'Case not found'; end if;
  select * into a from discharge_assessments where case_id = p_case and status = 'scheduled' order by created_at desc limit 1 for update;
  if not (has_role('coordinator','supervisor','medical_desk') or (has_role('field_staff') and a.nurse_id = app_uid())) then
    raise exception 'Not allowed for your role';
  end if;
  if c.care_type <> 'post_discharge' then raise exception 'Mark the case as post-discharge first'; end if;
  if c.stage not in ('enquiry','pricing') then raise exception 'Validation is done before the commercials'; end if;
  v_type := coalesce(nullif(p->>'assessment_type',''), a.assessment_type, c.assessment_type, 'hospital_bedside');
  if v_type not in ('hospital_bedside', 'home_visit') then raise exception 'Invalid assessment type %', v_type; end if;
  v_ready := nullif(p->>'readiness','');
  if v_ready is null or v_ready not in ('ready','not_ready','deferred') then raise exception 'Record discharge readiness'; end if;

  if v_type = 'hospital_bedside' and v_ready = 'ready' then
    if not coalesce((p->>'met_doctor')::boolean, false) then
      raise exception 'Meet the treating doctor before confirming discharge readiness';
    end if;
    if not coalesce((p->>'met_ward_staff')::boolean, false) then
      raise exception 'Meet the ward nurse or staff before confirming discharge readiness';
    end if;
    if not coalesce((p->>'met_family')::boolean, false) then
      raise exception 'Meet the family before confirming discharge readiness';
    end if;
  end if;

  if v_type = 'home_visit' and v_ready = 'ready' then
    if not coalesce((p->>'met_family')::boolean, false) then
      raise exception 'Meet the family before confirming discharge readiness';
    end if;
  end if;

  if a.id is null then
    insert into discharge_assessments (workspace_id, case_id, nurse_id, status, scheduled_at, assessment_type, created_by)
    values (c.workspace_id, p_case, app_uid(), 'scheduled', now(), v_type, app_uid()) returning * into a;
  end if;
  update discharge_assessments set status = 'done', visited_at = coalesce(nullif(p->>'visited_at','')::timestamptz, now()),
    assessment_type = v_type,
    met_doctor = coalesce((p->>'met_doctor')::boolean, false), doctor_name = nullif(p->>'doctor_name',''),
    met_ward_staff = coalesce((p->>'met_ward_staff')::boolean, false), met_family = coalesce((p->>'met_family')::boolean, false),
    readiness = v_ready, revised_discharge_on = nullif(p->>'revised_discharge_on','')::date,
    home_setup_notes = nullif(p->>'home_setup_notes',''), clinical_summary = nullif(p->>'clinical_summary',''),
    doctor_recommendations = nullif(p->>'doctor_recommendations',''),
    hospital_building = coalesce(nullif(p->>'hospital_building',''), hospital_building),
    hospital_floor = coalesce(nullif(p->>'hospital_floor',''), hospital_floor),
    hospital_block = coalesce(nullif(p->>'hospital_block',''), hospital_block),
    hospital_ward = coalesce(nullif(p->>'hospital_ward',''), hospital_ward),
    hospital_room = coalesce(nullif(p->>'hospital_room',''), hospital_room),
    hospital_bed = coalesce(nullif(p->>'hospital_bed',''), hospital_bed),
    updated_at = now()
  where id = a.id;

  -- the recommended list replaces the earlier recommended list; items added by hand stay
  if jsonb_typeof(p->'items') = 'array' then
    delete from case_items where case_id = p_case and recommended;
    for x in select * from jsonb_array_elements(p->'items') loop
      if coalesce((x->>'qty')::int, 0) < 1 then raise exception 'Quantity must be greater than or equal to 1'; end if;
      insert into case_items (case_id, service_id, qty, recommended, shift, staff_count, period_days)
      values (
        p_case,
        (x->>'service_id')::uuid,
        coalesce((x->>'qty')::int, 1),
        true,
        nullif(x->>'shift', ''),
        greatest(1, coalesce((x->>'staff_count')::int, 1)),
        (x->>'period_days')::int
      );
      v_items := v_items + 1;
    end loop;
  end if;
  perform rpc_on();
  update cases set validation_status = case when v_ready = 'ready' then 'done' else 'not_ready' end,
    assessment_type = v_type,
    expected_discharge_on = coalesce(nullif(p->>'revised_discharge_on','')::date, expected_discharge_on),
    treating_doctor = coalesce(nullif(p->>'doctor_name',''), treating_doctor),
    hospital_building = coalesce(nullif(p->>'hospital_building',''), hospital_building),
    hospital_floor = coalesce(nullif(p->>'hospital_floor',''), hospital_floor),
    hospital_block = coalesce(nullif(p->>'hospital_block',''), hospital_block),
    hospital_ward = coalesce(nullif(p->>'hospital_ward',''), hospital_ward),
    hospital_room = coalesce(nullif(p->>'hospital_room',''), hospital_room),
    hospital_bed = coalesce(nullif(p->>'hospital_bed',''), hospital_bed)
  where id = p_case;
  if v_ready = 'ready' then
    perform sla_meet('validation', p_case);
    perform sla_start(c.workspace_id, 'signoff', p_case, null, null);
  end if;
  perform log_interaction(p_case, 'field', 'internal',
    (case when v_type = 'home_visit' then 'Home assessment: ' else 'Hospital validation: ' end)
    || case v_ready when 'ready' then 'discharge ready'
       when 'not_ready' then 'not ready for discharge' else 'discharge deferred' end
    || case when v_items > 0 then ' · ' || v_items || ' items recommended' else '' end,
    concat_ws(' · ', case when (p->>'met_doctor')::boolean then 'Doctor met' end,
                    case when (p->>'met_ward_staff')::boolean then 'Ward staff met' end,
                    case when (p->>'met_family')::boolean then 'Family met' end),
    case when v_type = 'home_visit' then 'Home assessment record' else 'Validation record' end);
  return jsonb_build_object('validation_status', case when v_ready = 'ready' then 'done' else 'not_ready' end, 'items', v_items, 'assessment_type', v_type);
end $$;

grant execute on function record_validation(uuid, jsonb) to caredesk_app;

-- Update create_enquiry to accept items array (with multiple services, shifts, staff counts) and free-text location fields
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

  -- new caller on a linked call: take the number from the call record when no mobile is typed.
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
                    hospital_name, hospital_building, hospital_floor, hospital_block, hospital_ward, hospital_room, hospital_bed,
                    treating_doctor, validation_status)
  values (v_ws, v_pat, nullif(p->>'caller_name',''), nullif(p->>'caller_relation',''), norm_mobile(nullif(p->>'caller_mobile','')),
          v_source, v_subtype, coalesce(nullif(p->>'priority',''),'routine'),
          nullif(p->>'services_requested',''), nullif(p->>'clinical_notes',''), nullif(p->>'additional_info',''), v_branch,
          nullif(p->>'preferred_slot','')::timestamptz,
          nullif(p->'patient'->>'address',''), nullif(p->'patient'->>'pincode',''),
          case when current_setting('app.doctor_intake', true) = 'on' then null else coalesce(nullif(p->>'owner_id','')::uuid, app_uid()) end,
          v_discharge, v_start, v_end, v_disp, v_act,
          v_care_type, v_dm_name, v_dm_rel, v_dm_mobile, v_spoke_with,
          nullif(trim(p->>'hospital_name'),''), nullif(trim(p->>'hospital_building'),''), nullif(trim(p->>'hospital_floor'),''),
          nullif(trim(p->>'hospital_block'),''), nullif(trim(p->>'hospital_ward'),''), nullif(trim(p->>'hospital_room'),''),
          nullif(trim(p->>'hospital_bed'),''), nullif(trim(p->>'treating_doctor'),''), v_val_status)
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

  -- Insert items: supports p->'items' (multiple identical services with different shifts/days/staff)
  if p ? 'items' and jsonb_typeof(p->'items') = 'array' then
    for v_it in select * from jsonb_array_elements(p->'items') loop
      insert into case_items(case_id, service_id, shift, staff_count, period_days, qty)
      values (
        v_case,
        (v_it->>'service_id')::uuid,
        nullif(v_it->>'shift', ''),
        greatest(1, coalesce((v_it->>'staff_count')::int, (v_it->>'qty')::int, 1)),
        (v_it->>'period_days')::int,
        coalesce((v_it->>'qty')::int, 1)
      );
    end loop;
  elsif (select array_length(array(select jsonb_array_elements_text(coalesce(p->'service_ids','[]'::jsonb))),1)) > 0 then
    -- Legacy array: support duplicate services if passed
    insert into case_items(case_id, service_id, period_days)
    select v_case, ids.sid,
           case when period_qty(s.unit, s.category, (v_days->>ids.sid::text)::int, 1) is not null then (v_days->>ids.sid::text)::int end
    from (select (x)::uuid sid from jsonb_array_elements_text(p->'service_ids') x) ids
    left join services s on s.id = ids.sid;
  end if;

  perform set_config('app.routing', 'on', true);
  perform route_case(v_case);
  return jsonb_build_object('case_id', v_case, 'case_no', v_no, 'patient_id', v_pat);
end $$;

grant execute on function create_enquiry(jsonb) to caredesk_app;

-- Update doctor_raise_requirement to accept free-text location (optional location_id) and hospital_block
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

  -- 1. Location: Allow either pre-defined location_id or free text building/floor/ward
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

  -- Free-text overrides/direct entry
  v_building := coalesce(nullif(trim(p->>'building'), ''), nullif(trim(p->>'hospital_building'), ''), v_building);
  v_floor := coalesce(nullif(trim(p->>'floor'), ''), nullif(trim(p->>'hospital_floor'), ''), v_floor);
  v_ward := coalesce(nullif(trim(p->>'ward'), ''), nullif(trim(p->>'hospital_ward'), ''), v_ward);
  v_block := coalesce(nullif(trim(p->>'block'), ''), nullif(trim(p->>'hospital_block'), ''), v_block);
  v_branch := coalesce(nullif(trim(p->>'branch'), ''), v_branch, 'Mahim');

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
  v_req_text := coalesce(nullif(trim(coalesce(p->>'requirements', '')), ''), nullif(trim(coalesce(p->>'other_requirements', '')), ''), nullif(trim(coalesce(p->>'clinical_notes', '')), ''));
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

  -- Log interactions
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
    (me_ws(), null, 'agent', 'doctor_request', 'New ward request · ' || v_case_no, coalesce(v_branch, 'Mahim') || ' · ' || coalesce(v_ward, 'Ward') || ' · bed ' || v_bed || ' · ' || v_priority, '/cases/' || v_case_id),
    (me_ws(), null, 'coordinator', 'doctor_request', 'New ward request · ' || v_case_no, coalesce(v_branch, 'Mahim') || ' · ' || coalesce(v_ward, 'Ward') || ' · bed ' || v_bed || ' · ' || v_priority, '/cases/' || v_case_id);

  return jsonb_build_object('case_id', v_case_id, 'case_no', v_case_no);
end $$;

grant execute on function doctor_raise_requirement(jsonb) to caredesk_app;

drop function if exists ward_request_move(uuid, uuid, text);
-- Update ward_request_move to accept free-text location fields
create or replace function ward_request_move(
  p_case uuid,
  p_location uuid default null,
  p_bed text default null,
  p_branch text default null,
  p_building text default null,
  p_floor text default null,
  p_block text default null,
  p_ward text default null
) returns void
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_loc record;
  v_bed text := trim(coalesce(p_bed, ''));
  v_doc_name text;
  v_branch text := trim(coalesce(p_branch, ''));
  v_building text := trim(coalesce(p_building, ''));
  v_floor text := trim(coalesce(p_floor, ''));
  v_block text := trim(coalesce(p_block, ''));
  v_ward text := trim(coalesce(p_ward, ''));
  v_loc_line text;
begin
  if not has_role('ward_doctor') then
    raise exception 'Only hospital doctors can update patient bed location';
  end if;

  if p_location is not null then
    select * into v_loc from hospital_locations
    where id = p_location and workspace_id = me_ws() and active;
    if found then
      if v_branch = '' then v_branch := v_loc.branch; end if;
      if v_building = '' then v_building := v_loc.building; end if;
      if v_floor = '' then v_floor := v_loc.floor; end if;
      if v_ward = '' then v_ward := v_loc.ward; end if;
    end if;
  end if;

  if length(v_bed) < 1 or length(v_bed) > 30 then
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

  select full_name into v_doc_name from profiles where id = app_uid();

  v_loc_line := concat_ws(', ', coalesce(nullif(v_branch,''), c.branch), nullif(v_building,''), nullif(v_floor,''), nullif(v_block,''), nullif(v_ward,''), 'bed ' || v_bed);

  update cases set
    branch = coalesce(nullif(v_branch, ''), branch),
    hospital_location_id = p_location,
    hospital_building = nullif(v_building, ''),
    hospital_floor = nullif(v_floor, ''),
    hospital_block = nullif(v_block, ''),
    hospital_ward = nullif(v_ward, ''),
    hospital_bed = v_bed,
    updated_at = now()
  where id = p_case;

  perform log_interaction(
    p_case,
    'referral',
    'internal',
    'Patient moved by Dr ' || coalesce(v_doc_name, 'Doctor') || ' to ' || v_loc_line,
    null,
    null,
    jsonb_build_object(
      'action', 'move',
      'location_id', p_location,
      'branch', coalesce(nullif(v_branch, ''), c.branch),
      'building', v_building,
      'floor', v_floor,
      'block', v_block,
      'ward', v_ward,
      'bed', v_bed
    )
  );
end $$;

grant execute on function ward_request_move(uuid, uuid, text, text, text, text, text, text) to caredesk_app;
-- overload for backward compatibility



-- =====================================================================
-- 3. Dedicated Activated Cases Dashboard
-- =====================================================================

-- Helper: identify the actual service activation timestamp
create or replace function case_activation_time(p_case uuid) returns timestamptz
language sql stable security definer set search_path = public as $$
  select least(
    (select min(coalesce(r.started_at, r.dispatched_at)) from case_referrals r where r.case_id = p_case and r.status in ('in_progress','completed','dispatched')),
    (select min(coalesce(d.active_from, d.installed_at, d.delivered_at, d.dispatched_at)) from partner_deployments d where d.case_id = p_case and d.status in ('installed','active','returned','dispatched')),
    (select min(h.changed_at) from case_journey_history h where h.case_id = p_case and h.to_state in ('partner_dispatched','setup_installed','active_care')),
    (select min(s.changed_at) from case_stage_history s where s.case_id = p_case and s.to_stage in ('deployment','completion','payment','closure')),
    (select min(ci.service_start_on::timestamptz) from case_items ci join cases cs on cs.id = ci.case_id where ci.case_id = p_case and ci.service_start_on is not null and (cs.stage in ('deployment','completion','payment','closure','closed') or cs.journey_state in ('partner_dispatched','setup_installed','active_care')))
  );
$$;

grant execute on function case_activation_time(uuid) to caredesk_app;

-- RPC: activated_cases_dashboard
create or replace function activated_cases_dashboard(
  p_from timestamptz default null,
  p_to timestamptz default null,
  p_range text default null
) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  v_tz text;
  v_from timestamptz;
  v_to timestamptz;
  v_can_margin boolean;
  v_res jsonb;
begin
  if not (has_role('coordinator','supervisor','administrator','client_manager','client_clinical','admin')) then
    raise exception 'Not allowed for your role';
  end if;

  select coalesce(timezone, 'Asia/Kolkata') into v_tz from workspaces where id = v_ws;
  v_can_margin := has_role('coordinator','supervisor','administrator','admin');

  -- Resolve time bounds
  if p_from is not null and p_to is not null then
    v_from := p_from;
    v_to := p_to;
  elsif p_range = 'week' then
    v_from := date_trunc('week', now() at time zone v_tz) at time zone v_tz;
    v_to := now();
  elsif p_range = 'last_month' then
    v_from := (date_trunc('month', now() at time zone v_tz) - interval '1 month') at time zone v_tz;
    v_to := (date_trunc('month', now() at time zone v_tz) - interval '1 second') at time zone v_tz;
  else
    v_from := coalesce(p_from, date_trunc('month', now() at time zone v_tz) at time zone v_tz);
    v_to := coalesce(p_to, now());
  end if;

  with activated as (
    select
      c.id,
      c.case_no,
      c.stage,
      c.journey_state,
      c.total,
      c.subtotal,
      c.discount_amount,
      c.service_completed_at,
      c.created_at,
      c.branch,
      c.hospital_name,
      c.hospital_building,
      c.hospital_floor,
      c.hospital_block,
      c.hospital_ward,
      c.hospital_bed,
      c.hospital_room,
      c.treating_doctor,
      pt.full_name as patient_name,
      case when has_role('agent') then mask_mobile(pt.mobile) else pt.mobile end as patient_mobile,
      case_activation_time(c.id) as activated_at,
      case
        when c.stage in ('closed', 'cancelled') or (c.service_completed_at is not null and c.service_completed_at <= now())
          then 'ended'
        else 'running'
      end as status_category
    from cases c
    join patients pt on pt.id = c.patient_id
    where c.workspace_id = v_ws
      and can_see_case(c.id)
  ),
  filtered as (
    select * from activated
    where activated_at is not null
      and activated_at >= v_from
      and activated_at <= v_to
  ),
  case_margins_calc as (
    select
      f.id as case_id,
      case when v_can_margin then
        coalesce((select sum(ml.margin) filter (where ml.cost_status = 'ok') from margin_lines(f.id) ml where ml.included), 0)
      else null end as case_margin,
      case when v_can_margin then
        coalesce((select sum(ml.net_selling) filter (where ml.cost_status = 'ok') from margin_lines(f.id) ml where ml.included), 0)
      else null end as costed_net
    from filtered f
  ),
  totals as (
    select
      count(*)::int as total_activated,
      count(*) filter (where status_category = 'running')::int as running_cases,
      count(*) filter (where status_category = 'ended')::int as ended_cases,
      coalesce(sum(f.total), 0)::numeric as total_revenue,
      case when v_can_margin then coalesce(sum(cm.case_margin), 0)::numeric else null end as total_margin,
      case when v_can_margin then
        case when coalesce(sum(cm.costed_net), 0) > 0
          then round(coalesce(sum(cm.case_margin), 0) * 100 / sum(cm.costed_net), 2)
          else null end
      else null end as margin_pct
    from filtered f
    left join case_margins_calc cm on cm.case_id = f.id
  ),
  case_list as (
    select
      f.id,
      f.case_no,
      f.patient_name,
      f.patient_mobile,
      f.branch,
      f.hospital_name,
      f.hospital_building,
      f.hospital_floor,
      f.hospital_block,
      f.hospital_ward,
      f.hospital_room,
      f.hospital_bed,
      f.treating_doctor,
      f.stage,
      f.journey_state,
      f.status_category,
      f.activated_at,
      f.service_completed_at,
      f.total,
      cm.case_margin as margin,
      (select string_agg(
        i.service_name || coalesce(' (' || i.shift || ')', '') || coalesce(' x' || i.staff_count, '') || coalesce(' [' || i.period_days || 'd]', ''),
        ', ' order by i.created_at
      ) from case_items i where i.case_id = f.id and not i.excluded) as services_summary
    from filtered f
    left join case_margins_calc cm on cm.case_id = f.id
    order by f.activated_at desc
    limit 200
  )
  select jsonb_build_object(
    'from', v_from,
    'to', v_to,
    'timezone', v_tz,
    'can_see_margin', v_can_margin,
    'summary', (select to_jsonb(t.*) from totals t) || jsonb_build_object('can_see_margin', v_can_margin),
    'cases', coalesce((select jsonb_agg(to_jsonb(cl.*)) from case_list cl), '[]'::jsonb)
  ) into v_res;

  return v_res;
end $$;

grant execute on function activated_cases_dashboard(timestamptz, timestamptz, text) to caredesk_app;


