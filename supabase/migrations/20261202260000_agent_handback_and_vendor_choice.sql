-- Migration: 20261202260000_agent_handback_and_vendor_choice.sql
-- User, 2 Dec 2026 (case HHC-261202-00001):
-- 1. "Flowed only to the Investigator, never passed to the Agent." investigator_complete_review (minimal version,
--    20261202180000) set owner_id but left no timeline entry, no notification and no re-check callback, so the agent had
--    nothing to act on. Restored: timeline entry, notification to the agent, and for recheck_with_patient a callback due
--    now assigned to the agent. Same rules otherwise (no case_handoffs insert: its kind CHECK rejects this kind).
--    Repair: reviewed recheck cases in enquiry / pricing owned by an agent with no re-check callback get one now.
-- 2. "Only agent can select vendors." choose_item_vendor / clear_item_vendor / refer_case: agent only (supervisor keeps
--    the existing amend-after-agreement and outside-zone approval powers; administrator passes has_role('supervisor')).
--    The investigator and other ops roles can no longer pick a vendor or send a lead.
--    Patched in place from the live definitions (raises if a pattern is not found exactly once).

-- ---------- 1. investigator_complete_review: hand back to the agent with a trail ----------
create or replace function public.investigator_complete_review(p_case uuid, p jsonb default '{}'::jsonb)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  c       record;
  v_agent uuid;
  v_agent_name text;
  v_inv_name text;
  v_note text;
  v_assessment_diagnosis text;
  v_outcome text;
  v_number text;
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

  select full_name into v_inv_name from profiles where id = app_uid();

  -- Auto-claim if no investigator assigned yet
  if c.investigator_id is null then
    perform rpc_on();
    update cases set investigator_id = app_uid() where id = p_case;
  elsif c.investigator_id is distinct from app_uid() then
    raise exception 'You are not the investigator for this case';
  end if;

  -- Hand back to the intake agent, else the case's agent owner, else the least-loaded agent
  if c.intake_agent_id is not null then
    select id, full_name into v_agent, v_agent_name from profiles
    where id = c.intake_agent_id and workspace_id = c.workspace_id and active and role = 'agent';
  end if;
  if v_agent is null and c.owner_id is not null then
    select id, full_name into v_agent, v_agent_name from profiles
    where id = c.owner_id and workspace_id = c.workspace_id and active and role = 'agent';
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
    owner_id = coalesce(v_agent, owner_id)
  where id = p_case;

  perform log_interaction(p_case, 'system', 'internal',
    'Investigator review complete (' || case v_outcome when 'recheck_with_patient' then 'Re-check with patient' else 'Confirm service' end || ')'
      || coalesce(' by ' || v_inv_name, '') || coalesce(' · sent to agent ' || v_agent_name, ' · no active agent to send to'),
    v_note);

  if v_agent is not null then
    if v_outcome = 'recheck_with_patient' then
      select coalesce(nullif(c.decision_maker_mobile, ''), nullif(c.caller_mobile, ''), nullif(pt.mobile, ''), nullif(pt.alt_mobile, ''))
        into v_number from patients pt where pt.id = c.patient_id;
      if v_number is not null then
        insert into callbacks(workspace_id, case_id, number, patient_id, reason, due_at, assigned_to, notes)
        values (c.workspace_id, p_case, v_number, c.patient_id, 'recheck_with_patient', now(), v_agent,
          'Re-check with patient · ' || c.case_no || ' · the investigator asked for re-confirmation with the patient')
        returning id into v_cb;
      end if;
      perform notify_user(v_agent, 'Re-check with patient · ' || c.case_no,
        'The investigator asked you to re-confirm the requirement with the patient. Please call now.',
        '/cases/' || p_case, 'warning');
    else
      perform notify_user(v_agent, 'Back with you · ' || c.case_no,
        'The investigator confirmed the service. Continue to pricing and vendor selection.',
        '/cases/' || p_case, 'info');
    end if;
  end if;

  return jsonb_build_object('ok', true, 'case_id', p_case, 'outcome', v_outcome, 'owner_id', v_agent,
    'callback_id', v_cb, 'reviewed_at', now());
end $$;
grant execute on function investigator_complete_review(uuid, jsonb) to caredesk_app;
revoke execute on function investigator_complete_review(uuid, jsonb) from public;

-- ---------- 2. vendor selection: agent only ----------
do $mig$
declare
  d text;
  e jsonb;
  edits jsonb := jsonb_build_array(
    jsonb_build_array('public.choose_item_vendor(uuid,uuid,text)',
      $a$  if not is_ops() then raise exception 'Not allowed for your role'; end if;$a$,
      $b$  if not has_role('agent','supervisor') then raise exception 'Only the agent selects vendors'; end if;$b$),
    -- single-line patterns only: function bodies may carry CRLF line ends
    jsonb_build_array('public.choose_item_vendor(uuid,uuid,text)',
      $a$  if not v_serves and not has_role('investigator') then$a$,
      $b$  if not v_serves and not has_role('supervisor') then$b$),
    jsonb_build_array('public.choose_item_vendor(uuid,uuid,text)',
      $a$(investigator approval required to assign outside-zone vendor)$a$,
      $b$(supervisor approval required to assign outside-zone vendor)$b$),
    jsonb_build_array('public.clear_item_vendor(uuid,text)',
      $a$  if not is_ops() then raise exception 'Not allowed for your role'; end if;$a$,
      $b$  if not has_role('agent','supervisor') then raise exception 'Only the agent selects vendors'; end if;$b$),
    jsonb_build_array('public.refer_case(uuid,uuid,text)',
      $a$  if not (is_ops() or has_role('client_manager')) then raise exception 'Not allowed for your role'; end if;$a$,
      $b$  if not has_role('agent','supervisor') then raise exception 'Only the agent selects vendors'; end if;$b$));
begin
  for e in select * from jsonb_array_elements(edits) loop
    d := pg_get_functiondef((e->>0)::regprocedure);
    if (length(d) - length(replace(d, e->>1, ''))) / length(e->>1) <> 1 then
      raise exception 'vendor-choice patch: pattern not found exactly once in %', e->>0;
    end if;
    execute replace(d, e->>1, e->>2);
  end loop;
end $mig$;

-- ---------- 3. repair: reviewed re-check cases with an agent owner but no re-check callback ----------
insert into callbacks(workspace_id, case_id, number, patient_id, reason, due_at, assigned_to, notes)
select c.workspace_id, c.id,
       coalesce(nullif(c.decision_maker_mobile, ''), nullif(c.caller_mobile, ''), nullif(pt.mobile, ''), nullif(pt.alt_mobile, '')),
       c.patient_id, 'recheck_with_patient', now(), c.owner_id,
       'Re-check with patient · ' || c.case_no || ' · the investigator asked for re-confirmation with the patient'
from cases c
join patients pt on pt.id = c.patient_id
join profiles ow on ow.id = c.owner_id and ow.role = 'agent' and ow.active
where c.review_outcome = 'recheck_with_patient'
  and c.requirements_reviewed_at is not null
  and c.stage in ('enquiry', 'pricing')
  and coalesce(nullif(c.decision_maker_mobile, ''), nullif(c.caller_mobile, ''), nullif(pt.mobile, ''), nullif(pt.alt_mobile, '')) is not null
  and not exists (select 1 from callbacks cb where cb.case_id = c.id and cb.reason = 'recheck_with_patient');

select public.track_changes();
