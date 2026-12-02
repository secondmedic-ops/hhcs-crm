-- =====================================================================
-- CareDesk CRM  |  Visit time (clock time for daily recurring) + assignment time slots
--   * case_items.visit_time: time of day for daily recurring manpower/caretaker/nursing visits
--   * assignments.visit_time: specific clock time for this occurrence (derived from case_items or set directly)
--   * set_item_period() extended to accept p_visit_time
--   * create_enquiry() extended to accept visit_time per service
-- =====================================================================

-- ---------- 1. Add visit_time to case_items ----------
alter table case_items add column if not exists visit_time time;

comment on column case_items.visit_time is 'Clock time of day for daily recurring visits (e.g., 09:00). Null for non-recurring or flexible timing.';

-- ---------- 2. Add visit_time to assignments (for the specific occurrence) ----------
alter table assignments add column if not exists visit_time time;

comment on column assignments.visit_time is 'Specific clock time for this assignment occurrence (e.g., 09:00). Used with window_start/window_end for daily recurring visits.';

-- ---------- 3. Update period_qty to be aware of visit_time (no change needed, just documenting) ----------
-- period_qty() already calculates qty based on period_days and cover_per_day

-- ---------- 4. Update trg_item_price() to handle visit_time ----------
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
    new.unit_price := s.price;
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

-- ---------- 5. Update set_item_period() to accept visit_time ----------
drop function if exists set_item_period(uuid, int, date, int, text, int);

create or replace function set_item_period(
  p_item uuid,
  p_days int,
  p_start date default null,
  p_cover int default null,
  p_shift text default null,
  p_staff_count int default null,
  p_visit_time time default null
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
      staff_count = coalesce(p_staff_count, staff_count),
      visit_time = coalesce(p_visit_time, visit_time)
  where id = p_item;

  select * into i from case_items where id = p_item;
  select * into c from cases where id = i.case_id;

  perform log_interaction(i.case_id, 'system', 'internal',
    'Service period: ' || i.service_name || case
      when p_days is null then ' cleared'
      else ' ' || i.period_days || ' days' || coalesce(', shift ' || i.shift, '') || coalesce(', ' || i.staff_count || ' staff', '')
           || coalesce(', visit ' || to_char(i.visit_time, 'HH24:MI'), '')
           || ', ' || to_char(i.service_start_on, 'DD Mon YYYY') || ' to ' || to_char(i.service_end_on, 'DD Mon YYYY')
    end, null);

  return jsonb_build_object(
    'id', i.id, 'service_name', i.service_name, 'category', i.category, 'unit', i.unit,
    'unit_price', i.unit_price, 'qty', i.qty, 'line_total', i.line_total,
    'period_days', i.period_days, 'service_start_on', i.service_start_on, 'service_end_on', i.service_end_on,
    'cover_per_day', i.cover_per_day, 'shift', i.shift, 'staff_count', i.staff_count, 'visit_time', i.visit_time
  );
end $$;

-- ---------- 6. Update create_enquiry() to accept visit_time per service item ----------
-- The create_enquiry function already accepts items array with shift, staff_count, period_days, etc.
-- We'll extend it to accept visit_time per item.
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

  -- Insert items: supports p->'items' (multiple identical services with different shifts/days/staff/visit_time)
  if p ? 'items' and jsonb_typeof(p->'items') = 'array' then
    for v_it in select * from jsonb_array_elements(p->'items') loop
      insert into case_items(case_id, service_id, shift, staff_count, period_days, qty, visit_time,
                             duty_location, pickup_hospital_location_id, pickup_ward, pickup_room, pickup_bed, discharge_at)
      values (
        v_case,
        (v_it->>'service_id')::uuid,
        nullif(v_it->>'shift', ''),
        greatest(1, coalesce((v_it->>'staff_count')::int, (v_it->>'qty')::int, 1)),
        (v_it->>'period_days')::int,
        coalesce((v_it->>'qty')::int, 1),
        nullif(v_it->>'visit_time', '')::time,
        nullif(v_it->>'duty_location', ''),
        nullif(v_it->>'pickup_hospital_location_id', '')::uuid,
        nullif(v_it->>'pickup_ward', ''),
        nullif(v_it->>'pickup_room', ''),
        nullif(v_it->>'pickup_bed', ''),
        (v_it->>'discharge_at')::timestamptz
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

-- ---------- 7. RLS: visit_time is visible to same roles as case_items ----------
-- No new policies needed; existing case_items policies cover the new column

-- ---------- 8. Live updates ----------
do $$ declare t text; begin
  execute format('drop trigger if exists zz_note_change on public.%I', 'case_items');
  execute format('create trigger zz_note_change after insert or update or delete on public.%I for each statement execute function public.note_change()', 'case_items');
  execute format('drop trigger if exists zz_note_change on public.%I', 'assignments');
  execute format('create trigger zz_note_change after insert or update or delete on public.%I for each statement execute function public.note_change()', 'assignments');
end $$;

-- ---------- 9. Grants ----------
grant execute on function set_item_period(uuid, int, date, int, text, int, time) to caredesk_app;