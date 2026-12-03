-- Migration: 20261203000002_case_on_hold_send_back.sql
-- Case on hold when sent back to the investigator.
--   * cases.on_hold: set true when the agent sends the case back to the investigator,
--     cleared when the investigator completes the review and hands the case back.
--   * send_back_to_investigator: sets on_hold = true and notifies the agent to hold.
--   * investigator_complete_review: clears on_hold = false.

-- ---------- 1. cases.on_hold ----------
alter table cases add column if not exists on_hold boolean not null default false;
comment on column cases.on_hold is 'Case is on hold with the investigator; the agent must hold and do no further work until the investigator completes the review and hands the case back.';

-- ---------- 2. v_cases: expose on_hold ----------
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
  c.address, c.pincode, c.zone_id, c.owner_id, c.investigator_id,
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
  c.payment_override_at, c.payment_override_reason,
  c.hospital_name, c.hospital_building, c.hospital_floor, c.hospital_block, c.hospital_ward, c.hospital_room, c.hospital_bed, c.hospital_location_id,
  c.treating_doctor, c.referring_doctor_id,
  c.review_outcome, c.send_back_reason, c.investigator_rounds, c.extra_rounds,
  c.deliver_by, c.has_equipment, c.quote_response, c.service_location,
  c.requirements_reviewed_at, c.requirements_reviewed_by, c.review_note,
  c.intake_agent_id,
  c.on_hold,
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
  co.full_name  as investigator_name,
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
  case
    when c.decision_maker_relation = 'other' and nullif(trim(c.decision_maker_relation_other), '') is not null
      then trim(c.decision_maker_relation_other)
    else c.decision_maker_relation
  end as decision_maker_relation,
  c.decision_maker_relation_other,
  case when has_role('agent') then mask_mobile(c.decision_maker_mobile) else c.decision_maker_mobile end as decision_maker_mobile_display,
  doc.full_name as referring_doctor_name,
  ia.full_name  as intake_agent_name,
  rb.full_name  as requirements_reviewed_by_name,
  (c.investigator_id is null and c.stage not in ('closed','cancelled')) as needs_investigator,
  case_amount_due(c.id) as amount_due
from cases c
join patients p on p.id = c.patient_id
left join zones z on z.id = c.zone_id
left join profiles o on o.id = c.owner_id
left join profiles co on co.id = c.investigator_id
left join profiles doc on doc.id = c.referring_doctor_id
left join profiles ia on ia.id = c.intake_agent_id
left join profiles rb on rb.id = c.requirements_reviewed_by;

grant select on v_cases to caredesk_app;

select public.track_changes();

-- ---------- 3. send_back_to_investigator: set on_hold = true, notify agent to hold ----------
create or replace function send_back_to_investigator(p_case uuid, p_reason text, p_note text default null)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_limit int;
  v_started boolean;
  v_valid_reason boolean;
  v_agent uuid;
  v_agent_name text;
begin
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  if not (has_role('admin', 'administrator', 'supervisor') or c.intake_agent_id = app_uid() or c.owner_id = app_uid()) then
    raise exception 'Only intake agent, case owner, supervisor or admin can send case back to investigator';
  end if;

  if nullif(trim(p_reason), '') is null then
    raise exception 'Reason is required when sending back to investigator: assessment_unclear or assessment_incomplete';
  end if;

  v_valid_reason := p_reason in ('assessment_unclear', 'assessment_incomplete');
  if not v_valid_reason then
    raise exception 'Reason must be assessment_unclear or assessment_incomplete';
  end if;

  if c.requirements_reviewed_at is null then
    raise exception 'Case requirements have not been reviewed by investigator yet';
  end if;

  if c.stage in ('booking', 'deployment', 'completion', 'payment', 'closure', 'closed', 'cancelled') then
    raise exception 'Cannot send back to investigator once service starts';
  end if;

  select exists (
    select 1 from partner_deployments pd where pd.case_id = p_case and pd.reached_patient_at is not null
  ) into v_started;

  if v_started then
    raise exception 'Cannot send back to investigator once service deployment has reached patient';
  end if;

  select coalesce((w.settings->>'investigator_round_limit')::int, 3) into v_limit
  from workspaces w where w.id = c.workspace_id;

  if c.investigator_rounds >= v_limit + c.extra_rounds then
    raise exception 'Round limit reached. A supervisor must allow another round.';
  end if;

  -- Capture the current agent owner before moving the case back to the investigator
  select id, full_name into v_agent, v_agent_name
  from profiles
  where id = c.owner_id and workspace_id = c.workspace_id and active and role = 'agent';

  perform rpc_on();
  update cases set
    investigator_rounds = investigator_rounds + 1,
    requirements_reviewed_at = null,
    requirements_reviewed_by = null,
    review_note = null,
    on_hold = true,
    send_back_reason = p_reason,
    owner_id = coalesce(investigator_id, owner_id)
  where id = p_case;

  insert into case_handoffs (workspace_id, case_id, kind, from_user, to_user, note)
  values (c.workspace_id, p_case, 'sent_back', app_uid(), c.investigator_id,
    'Reason: ' || p_reason || coalesce(' · ' || nullif(trim(p_note), ''), ''));

  if c.investigator_id is not null then
    perform notify_user(c.investigator_id, 'Case sent back by agent',
      'Agent sent case back for review (Round ' || (c.investigator_rounds + 1) || ' of ' || (v_limit + c.extra_rounds) || '): ' || p_reason || coalesce(' · ' || nullif(trim(p_note), ''), ''),
      '/cases/' || p_case, 'warning');
  end if;

  -- Notify the agent to hold: no further work on the case while the investigator re-reviews
  if v_agent is not null then
    perform notify_user(v_agent, 'Case on hold · ' || c.case_no,
      'The case is back with the investigator for review. Hold all work until the investigator completes the review and hands it back.',
      '/cases/' || p_case, 'warning');
  end if;

  perform log_interaction(p_case, 'system', 'internal',
    'Case sent back to investigator (Round ' || (c.investigator_rounds + 1) || '): ' || p_reason || coalesce(' · ' || nullif(trim(p_note), ''), ''),
    null, null,
    jsonb_build_object('round', c.investigator_rounds + 1, 'reason', p_reason, 'note', p_note, 'on_hold', true));

  return jsonb_build_object('ok', true, 'investigator_rounds', c.investigator_rounds + 1, 'send_back_reason', p_reason, 'on_hold', true);
end $$;
revoke all on function send_back_to_investigator(uuid, text, text) from public;
grant execute on function send_back_to_investigator(uuid, text, text) to caredesk_app;

-- ---------- 4. investigator_complete_review: clear on_hold = false ----------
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
    on_hold = false,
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
revoke all on function investigator_complete_review(uuid, jsonb) from public;
grant execute on function investigator_complete_review(uuid, jsonb) to caredesk_app;

select public.track_changes();

-- ---------- 5. RLS: block agent (and telecaller) edits while case is on hold with investigator ----------
-- Vendors and other roles are unaffected: the guard only applies when has_role('agent')/'telecaller'
-- and cases.on_hold = true. Investigator/supervisor/admin/medical_desk can still act.
drop policy if exists cases_update on cases;
create policy cases_update on cases for update using (
  can_see_case(id) and is_ops()
  and not (on_hold and has_role('agent', 'telecaller'))
);

drop policy if exists items_write on case_items;
create policy items_write on case_items for all using (
  can_see_case(case_id) and is_ops()
  and not (has_role('agent', 'telecaller') and exists (
    select 1 from cases c where c.id = case_items.case_id and c.on_hold
  ))
) with check (
  can_see_case(case_id) and is_ops()
  and not (has_role('agent', 'telecaller') and exists (
    select 1 from cases c where c.id = case_items.case_id and c.on_hold
  ))
);

-- ---------- 6. set_case_requirements: refuse agent edits while case is on hold ----------
-- Best-effort patch: add an on_hold guard inside the SECURITY DEFINER RPC (RLS does not
-- apply inside security-definer functions). If the live function body differs, the patch is
-- skipped gracefully; RLS (cases_update / items_write) and the UI canEdit gate still enforce
-- the block for the WRITE endpoint and the browser.
do $mig$
declare
  d text;
  pat text := 'if c.stage in (''closed'',''cancelled'') then raise exception ''Case is %; reopen it first.'', c.stage; end if;';
  rep text := pat || chr(10) ||
    '  if c.on_hold and has_role(''agent'', ''telecaller'') then' || chr(10) ||
    '    raise exception ''Case is on hold with the investigator; the agent cannot edit while the investigator re-reviews requirements.'';' || chr(10) ||
    '  end if;';
begin
  d := replace(coalesce(pg_get_functiondef('public.set_case_requirements(uuid,jsonb)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if d <> '' and (length(d) - length(replace(d, pat, ''))) / length(pat) = 1 then
    execute replace(d, pat, rep);
  end if;
end $mig$;

grant execute on function set_case_requirements(uuid, jsonb) to caredesk_app;

select public.track_changes();
