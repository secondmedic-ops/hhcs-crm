-- Security mail for hospital-pickup caretaker on Home cases
-- Adds duty_location to case_items, security mail fields to partner_deployments,
-- creates security_mail_log table, and updates create_enquiry to accept new fields.

-- 1. Add duty_location and pickup fields to case_items
alter table case_items add column if not exists duty_location text check (duty_location in ('home','hospital'));
alter table case_items add column if not exists pickup_hospital_location_id uuid references hospital_locations(id);
alter table case_items add column if not exists pickup_ward text;
alter table case_items add column if not exists pickup_room text;
alter table case_items add column if not exists pickup_bed text;
alter table case_items add column if not exists discharge_at timestamptz;

comment on column case_items.duty_location is 'Where the caretaker performs duty: home or hospital (for pickup)';
comment on column case_items.pickup_hospital_location_id is 'Hospital location for hospital-pickup duty';
comment on column case_items.pickup_ward is 'Hospital ward for hospital-pickup duty';
comment on column case_items.pickup_room is 'Hospital room for hospital-pickup duty';
comment on column case_items.pickup_bed is 'Hospital bed for hospital-pickup duty';
comment on column case_items.discharge_at is 'Expected discharge date-time for hospital-pickup duty';

-- 2. Add security mail fields to partner_deployments
alter table partner_deployments add column if not exists security_mail_sent_at timestamptz;
alter table partner_deployments add column if not exists security_mail_to text;

comment on column partner_deployments.security_mail_sent_at is 'When the security mail was sent for this deployment';
comment on column partner_deployments.security_mail_to is 'Recipient address the security mail was sent to';

-- 3. Create security_mail_log table
create table if not exists security_mail_log (
  id              uuid primary key default gen_random_uuid(),
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  case_id         uuid not null references cases(id) on delete cascade,
  deployment_id   uuid not null references partner_deployments(id) on delete cascade,
  to_address      text not null,
  subject         text not null,
  body            text not null,
  status          text not null check (status in ('sent','failed')),
  error           text,
  created_at      timestamptz not null default now()
);
create index if not exists security_mail_log_case on security_mail_log(case_id, created_at desc);
create index if not exists security_mail_log_deployment on security_mail_log(deployment_id);

alter table security_mail_log enable row level security;

drop policy if exists security_mail_log_read on security_mail_log;
create policy security_mail_log_read on security_mail_log for select using (
  workspace_id = me_ws() and has_role('agent','telecaller','investigator','supervisor','medical_desk','client_manager','client_clinical','admin','administrator')
);

drop policy if exists security_mail_log_insert on security_mail_log;
create policy security_mail_log_insert on security_mail_log for insert with check (
  workspace_id = me_ws() and has_role('admin','supervisor','investigator','agent')
);

grant select, insert on security_mail_log to caredesk_app;

-- Track changes for live updates
do $$ begin
  if exists (select 1 from pg_proc where proname = 'track_changes') then
    perform track_changes('security_mail_log');
  end if;
end $$;

-- 4. Add security_email to hospital_locations
alter table hospital_locations add column if not exists security_email text;
comment on column hospital_locations.security_email is 'Email address for hospital security desk (for caretaker handover mails)';

-- 5. Update create_enquiry to accept duty_location, pickup_*, discharge_at in items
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
      insert into case_items(case_id, service_id, shift, staff_count, period_days, qty,
                             duty_location, pickup_hospital_location_id, pickup_ward, pickup_room, pickup_bed, discharge_at)
      values (
        v_case,
        (v_it->>'service_id')::uuid,
        nullif(v_it->>'shift', ''),
        greatest(1, coalesce((v_it->>'staff_count')::int, (v_it->>'qty')::int, 1)),
        (v_it->>'period_days')::int,
        coalesce((v_it->>'qty')::int, 1),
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

-- 6. resend_security_mail RPC
create or replace function resend_security_mail(p_deployment uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  d partner_deployments;
  c cases;
  i case_items;
begin
  select * into d from partner_deployments where id = p_deployment and workspace_id = me_ws() for update;
  if not found then raise exception 'Deployment not found'; end if;
  select * into c from cases where id = d.case_id;
  if not found or not can_see_case(c.id) then raise exception 'Case not found'; end if;
  select * into i from case_items where id = d.case_item_id;
  if not found or i.duty_location <> 'hospital' then raise exception 'Not a hospital-pickup duty'; end if;

  -- Reset the sent flag
  update partner_deployments set
    security_mail_sent_at = null,
    security_mail_to = null,
    updated_at = now()
  where id = d.id;

  -- The actual mail sending will be handled by the Worker (fire-and-forget from RPC)
  -- Return info needed by the Worker
  return jsonb_build_object(
    'ok', true,
    'deployment_id', d.id,
    'case_id', c.id,
    'case_item_id', d.case_item_id,
    'workflow', 'sendSecurityMail'
  );
end $$;
grant execute on function resend_security_mail(uuid) to caredesk_app;

select public.track_changes();