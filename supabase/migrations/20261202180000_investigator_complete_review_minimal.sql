-- Minimal investigator_complete_review: validate role/ownership, mark the case reviewed and
-- hand it back to the intake agent (next bucket). No call/assessment gate, no case_handoffs
-- insert (its kind CHECK rejects 'review_outcome'), no extra JSON writes.

create or replace function public.investigator_complete_review(p_case uuid, p jsonb default '{}'::jsonb)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  c       record;
  v_agent uuid;
  v_agent_name text;
  v_note text;
  v_assessment_diagnosis text;
  v_outcome text;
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
  elsif c.investigator_id is distinct from app_uid() then
    raise exception 'You are not the investigator for this case';
  end if;

  -- Hand back to the intake agent (or the least-loaded agent)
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

  return jsonb_build_object('ok', true, 'case_id', p_case, 'outcome', v_outcome, 'owner_id', v_agent, 'reviewed_at', now());
end $$;
grant execute on function investigator_complete_review(uuid, jsonb) to caredesk_app;
revoke execute on function investigator_complete_review(uuid, jsonb) from public;