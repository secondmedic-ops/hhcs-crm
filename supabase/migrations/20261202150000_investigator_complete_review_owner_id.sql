-- Restore owner_id (and reviewed_at) on investigator_complete_review return value.
-- Commit f5f162b (20261201183000_investigator_review_fix_assessment_check.sql) changed the RETURN to
-- {ok, case_id, outcome}, dropping owner_id/reviewed_at that the ship1-intake test (and callers) expect.

create or replace function public.investigator_complete_review(p_case uuid, p jsonb default '{}'::jsonb)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  c       record;
  v_agent uuid;
  v_agent_name text;
  v_has_call boolean;
  v_has_visit boolean;
  v_has_assessment boolean;
  v_note text;
  v_assessment_diagnosis text;
  v_outcome text;
  v_cb uuid;
begin
  if not has_role('investigator') then
    raise exception 'Only investigators can complete a case review';
  end if;

  v_note := nullif(trim(p->>'note'), '');
  if v_note is not null and length(v_note) > 2000 then
    raise exception 'Clinical notes / review note cannot exceed 2000 characters';
  end if;

  v_assessment_diagnosis := nullif(trim(p->>'assessment_diagnosis'), '');
  if v_assessment_diagnosis is not null and length(v_assessment_diagnosis) > 2000 then
    raise exception 'Assessment & diagnosis cannot exceed 2000 characters';
  end if;

  v_outcome := p->>'outcome';
  if v_outcome is null or v_outcome not in ('recheck_with_patient', 'confirm_service') then
    raise exception 'Outcome must be recheck_with_patient or confirm_service';
  end if;

  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  -- Auto-claim if no investigator assigned yet
  if c.investigator_id is null then
    select full_name into v_agent_name from profiles where id = app_uid() and workspace_id = c.workspace_id and active;
    perform rpc_on();
    update cases set investigator_id = app_uid() where id = p_case;
    perform log_interaction(p_case, 'system', 'internal',
      'Investigator auto-claimed on review: ' || coalesce(v_agent_name, 'Investigator'), null, null,
      jsonb_build_object('investigator_id', app_uid(), 'investigator_name', v_agent_name));
  elsif c.investigator_id is distinct from app_uid() then
    raise exception 'You are not the investigator for this case';
  end if;

  -- Check for calls (MyOperator calls - agent activity)
  select exists (select 1 from calls where case_id = p_case) into v_has_call;

  -- Check for discharge assessments (hospital bedside validation visits)
  select exists (select 1 from discharge_assessments where case_id = p_case and visited_at is not null) into v_has_visit;

  -- Check for patient assessments with exam data (investigator home visit with vitals recorded)
  select exists (
    select 1 from patient_assessments
    where case_id = p_case
      and exam is not null
      and exam <> '{}'::jsonb
      and (exam->>'bp_sys' is not null
           or exam->>'bp_dia' is not null
           or exam->>'pulse' is not null
           or exam->>'spo2' is not null
           or exam->>'temp_f' is not null
           or exam->>'resp_rate' is not null
           or exam->>'sugar' is not null
           or exam->>'consciousness' is not null
           or exam->>'mobility' is not null
           or exam->>'pressure_sores' is not null
           or exam->>'lines' is not null)
  ) into v_has_assessment;

  if not (v_has_call or v_has_visit or v_has_assessment) then
    raise exception 'Review requires at least one call, on-site assessment, or home visit with vitals logged for this case';
  end if;

  if c.intake_agent_id is not null then
    select id, full_name into v_agent, v_agent_name
    from profiles
    where id = c.intake_agent_id
      and workspace_id = c.workspace_id
      and active = true
      and role = 'agent';
  end if;

  if v_agent is null then
    select p.id, p.full_name into v_agent, v_agent_name
    from profiles p
    where p.workspace_id = c.workspace_id and p.role = 'agent' and p.active
    order by (
      select count(*) from cases x where x.owner_id = p.id and x.stage not in ('closed','cancelled')
    ), p.full_name, p.id
    limit 1;
  end if;

  perform rpc_on();
  update cases set
    requirements_reviewed_at = now(),
    requirements_reviewed_by = app_uid(),
    review_note = v_note,
    clinical_notes = coalesce(v_note, clinical_notes),
    assessment_diagnosis = coalesce(v_assessment_diagnosis, assessment_diagnosis),
    review_outcome = v_outcome,
    owner_id = v_agent
  where id = p_case;

  insert into case_handoffs(workspace_id, case_id, kind, from_user, to_user, note)
  values (c.workspace_id, p_case, 'review_outcome', app_uid(), v_agent,
    'Outcome: ' || v_outcome || coalesce(' · ' || v_note, ''));

  perform log_interaction(p_case, 'system', 'internal',
    'Investigator review complete · outcome: ' || v_outcome || coalesce(' · ' || v_agent_name, ''), null);

  -- If recheck_with_patient, create high-priority callback for the agent due now
  if v_outcome = 'recheck_with_patient' and v_agent is not null then
    select coalesce(nullif(c.decision_maker_mobile, ''), nullif(c.caller_mobile, ''), p.mobile)
    into v_cb
    from patients p where p.id = c.patient_id;

    if v_cb is not null then
      insert into callbacks(workspace_id, case_id, number, patient_id, reason, due_at, assigned_to, notes)
      values (c.workspace_id, p_case, v_cb, c.patient_id, 'recheck_with_patient', now(), v_agent,
        'Re-check with patient · ' || c.case_no || ' · Investigator requested re-confirmation with patient')
      returning id into v_cb;

      perform log_interaction(p_case, 'system', 'internal',
        'Re-check with patient callback created for agent', null, null,
        jsonb_build_object('callback_id', v_cb));

      perform notify_user(v_agent, 'Re-check with patient · ' || c.case_no,
        'Investigator requested re-confirmation with patient. Please call now.',
        '/cases/' || p_case, 'warning');
    else
      perform log_interaction(p_case, 'system', 'internal',
        'Re-check with patient callback NOT created · no mobile number on case', null);
    end if;
  end if;

  -- If confirm_service, no callback needed; timeline says "Investigator confirmed with patient, no re-call needed"
  if v_outcome = 'confirm_service' then
    perform log_interaction(p_case, 'system', 'internal',
      'Investigator confirmed with patient, no re-call needed', null);
  end if;

  return jsonb_build_object('ok', true, 'case_id', p_case, 'outcome', v_outcome, 'owner_id', v_agent, 'reviewed_at', now());
end $$;
grant execute on function investigator_complete_review(uuid, jsonb) to caredesk_app;
revoke execute on function investigator_complete_review(uuid, jsonb) from public;
