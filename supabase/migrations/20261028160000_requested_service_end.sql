-- =====================================================================
-- CareDesk CRM  |  Requested service end date on cases
--   Agents record, on the page where the requirement is captured (Agent console > New enquiry):
--   * expected discharge date     reuses cases.expected_discharge_on
--   * requested service start     cases.requested_service_start_on: when family wants care to begin
--   * requested service end       new cases.requested_service_end_on: when family wants care to end
--   All three are dates (no time, no time zone), nullable, never defaulted.
--   Independent of callbacks (callbacks.due_at), preferred_slot and booked_slot.
--   When both start and end are provided, end cannot precede start.
--   Corrections go through set_case_requirements (the case page's Requirements > Edit).
-- Expand only: one nullable column, replaced functions, views extended with the new column at the end.
-- =====================================================================

alter table cases add column if not exists requested_service_end_on date;
comment on column cases.requested_service_end_on is
  'Date the patient / family asked home care to end (requested, not confirmed). Independent of callbacks, preferred_slot and booked_slot.';

-- ---------- enquiry capture: same as 20261016150000 plus requested_service_end_on ----------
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
begin
  if not (is_ops() or is_service()) then raise exception 'Not allowed for your role'; end if;
  v_discharge := parse_day(p->>'expected_discharge_on', 'Expected discharge date');
  v_start := parse_day(p->>'requested_service_start_on', 'Requested service start date');
  v_end := parse_day(p->>'requested_service_end_on', 'Requested service end date');

  if v_start is not null and v_end is not null and v_end < v_start then
    raise exception 'Requested service end date cannot be before start date';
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
          nullif(p->'patient'->>'address',''), nullif(p->'patient'->>'pincode',''), coalesce(nullif(p->>'owner_id','')::uuid, app_uid()),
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
    insert into case_items(case_id, service_id)
    select distinct v_case, x::uuid from jsonb_array_elements_text(p->'service_ids') x;
  end if;
  perform set_config('app.routing', 'on', true);
  perform route_case(v_case);
  return jsonb_build_object('case_id', v_case, 'case_no', v_no, 'patient_id', v_pat);
end $$;

-- ---------- correct the captured requirement on the case page ----------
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

  update cases set
    branch = case when p ? 'branch' then nullif(trim(p->>'branch'), '') else branch end,
    services_requested = case when p ? 'services_requested' then nullif(trim(p->>'services_requested'), '') else services_requested end,
    additional_info = case when p ? 'additional_info' then nullif(trim(p->>'additional_info'), '') else additional_info end,
    expected_discharge_on = v_dis,
    requested_service_start_on = v_start,
    requested_service_end_on = v_end,
    source_channel = v_source,
    referral_subtype = v_subtype
  where id = p_case;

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
    'expected_discharge_on', v_dis,
    'requested_service_start_on', v_start,
    'requested_service_end_on', v_end,
    'source_channel', v_source,
    'referral_subtype', v_subtype
  );
end $$;

-- ---------- views: append the new column without changing any existing column order ----------
do $$
declare v_def text;
begin
  if not exists (select 1 from pg_attribute where attrelid = 'v_cases'::regclass and attname = 'requested_service_end_on' and not attisdropped) then
    v_def := rtrim(trim(pg_get_viewdef('v_cases'::regclass, true)), ';');
    execute 'create or replace view v_cases with (security_invoker = true) as select previous.*, x.requested_service_end_on from ('
      || v_def || ') previous left join cases x on x.id = previous.id';
  end if;
  if not exists (select 1 from pg_attribute where attrelid = 'v_referrals'::regclass and attname = 'requested_service_end_on' and not attisdropped) then
    v_def := rtrim(trim(pg_get_viewdef('v_referrals'::regclass, true)), ';');
    execute 'create or replace view v_referrals with (security_invoker = true) as select previous.*, x.requested_service_end_on from ('
      || v_def || ') previous left join cases x on x.id = previous.case_id';
  end if;
end $$;

grant execute on function create_enquiry(jsonb), set_case_requirements(uuid, jsonb) to caredesk_app;
grant select on v_cases, v_referrals to caredesk_app;
