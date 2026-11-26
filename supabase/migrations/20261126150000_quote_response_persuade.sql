-- Migration: 20261126150000_quote_response_persuade.sql
-- Ship 2: Customer Yes / No on the quote, commercial sign-off, Booking + routing on Yes,
-- persuade callbacks + auto-cancellation after max attempts on No.

-- =========================================================
-- 1. New columns on cases and callbacks (idempotent)
-- =========================================================
alter table cases add column if not exists quote_response text
  check (quote_response in ('accepted', 'declined'));
alter table cases add column if not exists quote_response_at timestamptz;
alter table cases add column if not exists quote_response_by uuid references profiles(id);
alter table cases add column if not exists quote_decline_reason text
  check (quote_decline_reason in ('price', 'timing', 'chose_other_provider', 'not_needed', 'no_reply', 'other'));
alter table cases add column if not exists persuade_count int not null default 0;

alter table callbacks add column if not exists case_id uuid references cases(id) on delete set null;
create index if not exists idx_callbacks_case on callbacks(case_id) where case_id is not null;

alter table callbacks drop constraint if exists callbacks_reason_check;
alter table callbacks add constraint callbacks_reason_check
  check (reason in ('missed', 'abandoned', 'requested', 'followup', 'renewal', 'persuade'));

alter table callbacks drop constraint if exists callbacks_outcome_check;
alter table callbacks add constraint callbacks_outcome_check
  check (outcome in ('resolved', 'follow_up', 'wrong_number', 'not_needed', 'accepted', 'still_declined'));

-- =========================================================
-- 2. Workspace settings defaults & helpers
-- =========================================================
update workspaces
set settings = coalesce(settings, '{}'::jsonb)
  || case when coalesce(settings, '{}'::jsonb) ? 'persuade_gap_hours' then '{}'::jsonb else '{"persuade_gap_hours":24}'::jsonb end
  || case when coalesce(settings, '{}'::jsonb) ? 'persuade_attempts' then '{}'::jsonb else '{"persuade_attempts":3}'::jsonb end
where true;

create or replace function persuade_gap_hours(p_ws uuid) returns int
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select (w.settings ->> 'persuade_gap_hours')::numeric::int from workspaces w
      where w.id = p_ws and jsonb_typeof(w.settings -> 'persuade_gap_hours') = 'number'
        and (w.settings ->> 'persuade_gap_hours')::numeric = trunc((w.settings ->> 'persuade_gap_hours')::numeric)
        and (w.settings ->> 'persuade_gap_hours')::numeric between 1 and 168),
    24)
$$;
revoke all on function persuade_gap_hours(uuid) from public, caredesk_app;

create or replace function persuade_attempts_limit(p_ws uuid) returns int
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select (w.settings ->> 'persuade_attempts')::numeric::int from workspaces w
      where w.id = p_ws and jsonb_typeof(w.settings -> 'persuade_attempts') = 'number'
        and (w.settings ->> 'persuade_attempts')::numeric = trunc((w.settings ->> 'persuade_attempts')::numeric)
        and (w.settings ->> 'persuade_attempts')::numeric between 1 and 10),
    3)
$$;
revoke all on function persuade_attempts_limit(uuid) from public, caredesk_app;

-- =========================================================
-- 3. case_gates: Pricing adds "Customer accepted"
-- =========================================================
create or replace function case_gates(p_case uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  c cases;
  p patients;
  v_to case_stage;
  v_items int;
  v_lab int;
  v_checked int;
  v_open_asg int;
  v_samples int;
  v_open_cmp int;
  v_ref_done boolean;
  v_dep_done boolean;
  v_svc_done boolean;
  v_pay_done boolean;
  v_has_esc boolean;
  v_needs_esc boolean;
  checks jsonb := '[]'::jsonb;
begin
  select * into c from cases where id = p_case;
  if not found then raise exception 'Case not found'; end if;
  select * into p from patients where id = c.patient_id;
  v_to := next_stage(c.stage);
  select count(*) filter (where not excluded), count(*) filter (where not excluded and category in ('lab','ecg','xray')) into v_items, v_lab from case_items where case_id = p_case;

  if c.stage = 'enquiry' then
    checks := jsonb_build_array(
      jsonb_build_object('label','Patient name and mobile', 'ok', p.full_name is not null and p.mobile is not null),
      jsonb_build_object('label','Services requested noted', 'ok', coalesce(c.services_requested,'') <> '' or v_items > 0),
      jsonb_build_object('label','Consent recorded', 'ok', p.consent_verbal_at is not null or p.consent_digital_at is not null),
      jsonb_build_object('label','Requirements reviewed by coordinator', 'ok', c.requirements_reviewed_at is not null));
    if c.care_type = 'post_discharge' then
      checks := checks || jsonb_build_array(
        jsonb_build_object('label','Interaction reason recorded', 'ok', c.intake_disposition = 'requirement_captured'),
        jsonb_build_object('label','Spoke with patient or decision-maker', 'ok', c.spoke_with in ('patient','decision_maker')),
        jsonb_build_object('label','Expected discharge date', 'ok', c.expected_discharge_on is not null),
        jsonb_build_object('label','On-site validation done, discharge ready', 'ok', c.validation_status = 'done'),
        jsonb_build_object('label','Recommended item list', 'ok', exists (select 1 from case_items i where i.case_id = p_case and i.recommended)));
    end if;
  elsif c.stage = 'pricing' then
    checks := jsonb_build_array(
      jsonb_build_object('label','At least one rate-card service', 'ok', v_items > 0),
      jsonb_build_object('label','Address and pincode', 'ok', coalesce(c.address,'') <> '' and coalesce(c.pincode,'') <> ''),
      jsonb_build_object('label','Discount approved (if above band)', 'ok', c.quote_status in ('approved','sent')),
      jsonb_build_object('label','Quote sent on approved template', 'ok', coalesce(c.quote_status = 'sent', false)),
      jsonb_build_object('label','Customer accepted', 'ok', coalesce(c.quote_response = 'accepted', false)));
    if c.care_type = 'post_discharge' then
      checks := checks || jsonb_build_array(
        jsonb_build_object('label','Family commercial sign-off', 'ok', c.signoff_at is not null));
    end if;
  elsif c.stage = 'booking' then
    checks := jsonb_build_array(
      jsonb_build_object('label','Slot booked', 'ok', c.booked_slot is not null),
      jsonb_build_object('label','Address verified', 'ok', coalesce(c.address,'') <> ''),
      jsonb_build_object('label','Confirmation sent to patient', 'ok', c.booking_confirmed_at is not null),
      jsonb_build_object('label','Coordinator assigned', 'ok', c.coordinator_id is not null));
  elsif c.stage = 'deployment' then
    select count(*) into v_checked from assignments where case_id = p_case and status in ('checked_in', 'reached', 'collected', 'handed_to_lab', 'completed');
    checks := jsonb_build_array(
      jsonb_build_object('label','Field resource assigned', 'ok', exists(select 1 from assignments where case_id = p_case and status not in ('cancelled','reassigned'))),
      jsonb_build_object('label','Geo-tagged check-in at address', 'ok', v_checked > 0));
  elsif c.stage = 'completion' then
    select count(*) into v_open_asg from assignments where case_id = p_case and status not in ('completed','handed_to_lab','cancelled','reassigned');
    select count(*) into v_samples from samples where case_id = p_case and collected_at is not null;
    checks := jsonb_build_array(
      jsonb_build_object('label','All visits completed with patient sign-off', 'ok', v_open_asg = 0 and exists(select 1 from assignments where case_id = p_case and (status = 'completed' or status = 'handed_to_lab') and (patient_signoff or status = 'handed_to_lab'))),
      jsonb_build_object('label','Samples barcoded / ECG / X-ray captured', 'ok', v_samples > 0 or v_lab = 0));
  elsif c.stage = 'payment' then
    checks := jsonb_build_array(
      jsonb_build_object('label','Amount collected', 'ok', c.amount_collected >= c.total or c.payment_status = 'waived'),
      jsonb_build_object('label','Reconciled against gateway / bank', 'ok', c.payment_status in ('reconciled','waived') or c.total = 0));
  elsif c.stage = 'closure' then
    select count(*) into v_open_cmp from complaints where case_id = p_case and status in ('open','acknowledged');

    v_svc_done := (c.service_completed_at is not null);
    v_pay_done := (c.payment_status in ('reconciled', 'waived')) or (c.total <= c.amount_collected);
    v_ref_done := not exists (
      select 1 from case_referrals
      where case_id = p_case
        and (status in ('new', 'accepted', 'scheduled', 'dispatched') or status not in ('completed', 'declined', 'cancelled'))
    );
    v_dep_done := not exists (
      select 1 from partner_deployments
      where case_id = p_case and status = 'dispatched'
    );

    v_has_esc := exists (
      select 1 from escalations e join profiles rp on rp.id = e.resolved_by
      where e.case_id = p_case and e.status = 'resolved'
        and e.type in ('operational', 'billing')
        and e.resolution_notes is not null
        and rp.role in ('coordinator', 'supervisor', 'client_manager', 'administrator')
        and e.resolved_by is distinct from e.raised_by
    );

    v_needs_esc := (not v_svc_done) or (c.total > c.amount_collected and c.payment_status not in ('reconciled', 'waived'));

    checks := jsonb_build_array(
      jsonb_build_object('label','Report delivered', 'ok', c.report_status in ('delivered','na')),
      jsonb_build_object('label','No open complaints', 'ok', v_open_cmp = 0),
      jsonb_build_object('label','Feedback captured', 'ok', c.feedback_rating is not null),
      jsonb_build_object('label','Service completion', 'ok', v_svc_done or v_has_esc),
      jsonb_build_object('label','Zero pending referrals', 'ok', v_ref_done),
      jsonb_build_object('label','Equipment returned / active handover', 'ok', v_dep_done),
      jsonb_build_object('label','Payment settled or waived', 'ok', v_pay_done or v_has_esc)
    );

    if v_needs_esc or v_has_esc then
      checks := checks || jsonb_build_array(
        jsonb_build_object('label','Pending payment/service documented & supervisor approved', 'ok', v_has_esc)
      );
    end if;
  end if;

  return jsonb_build_object('stage', c.stage, 'next', v_to, 'checks', checks,
    'ready', not exists (select 1 from jsonb_array_elements(checks) x where (x->>'ok')::boolean = false));
end $$;
grant execute on function case_gates(uuid) to caredesk_app;

-- =========================================================
-- 4. advance_case: run route_case when entering booking
-- =========================================================
create or replace function advance_case(p_case uuid, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare g jsonb; c record; v_to case_stage;
begin
  if not (is_ops() or is_service()) then raise exception 'Not allowed for your role'; end if;
  select * into c from cases where id = p_case for update;
  g := case_gates(p_case);
  v_to := (g->>'next')::case_stage;
  if v_to is null then raise exception 'Case cannot advance from %', c.stage; end if;
  if not (g->>'ready')::boolean then
    if v_to = 'closed' then
      raise exception 'Stage gate not met: All provider leads must be completed and payment reconciled before closure (or documented via supervisor escalation).';
    end if;
    raise exception 'Stage gate not met: %', (select string_agg(x->>'label', ', ') from jsonb_array_elements(g->'checks') x where (x->>'ok')::boolean = false);
  end if;
  if v_to = 'closed' and not (c.owner_id = app_uid() or c.coordinator_id = app_uid() or has_role('supervisor') or is_service()) then
    raise exception 'Only the case owner or coordinator can close a case';
  end if;
  perform rpc_on();
  update cases set stage = v_to,
    closed_at = case when v_to = 'closed' then now() else closed_at end,
    closed_by = case when v_to = 'closed' then app_uid() else closed_by end,
    sla_state = case when v_to = 'closed' then 'ok' else sla_state end
  where id = p_case;
  insert into case_stage_history(case_id, from_stage, to_stage, changed_by, note) values (p_case, c.stage, v_to, app_uid(), p_note);
  perform log_interaction(p_case, 'system', 'internal', 'Stage: ' || c.stage || ' → ' || v_to, p_note);
  if v_to = 'booking' then
    perform set_config('app.routing', 'on', true);
    perform route_case(p_case);
  end if;
  return case_gates(p_case);
end $$;
grant execute on function advance_case(uuid, text) to caredesk_app;

-- =========================================================
-- 5. record_quote_response(p_case, p_response, p_reason, p_note)
--    Owning agent or coordinator records customer Yes / No.
-- =========================================================
create or replace function record_quote_response(
  p_case uuid,
  p_response text,
  p_reason text default null,
  p_note text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c cases;
  p patients;
  v_uid uuid := app_uid();
  v_signoff jsonb;
  v_signed_by text;
  v_new_count int;
  v_limit int;
  v_gap int;
  v_assignee uuid;
  v_num text;
  v_elig timestamptz;
  v_cb uuid;
begin
  if not (has_role('agent', 'coordinator') or is_service()) then
    raise exception 'Only the owning agent or case coordinator can record customer quote response';
  end if;

  if p_response not in ('accepted', 'declined') then
    raise exception 'Response must be accepted or declined';
  end if;

  select * into c from cases where id = p_case for update;
  if not found or not (is_service() or can_see_case(p_case)) then
    raise exception 'Case not found';
  end if;

  if not is_service() then
    if has_role('coordinator') and not (c.coordinator_id = v_uid or c.owner_id = v_uid) then
      raise exception 'Only the owning agent or case coordinator can record customer quote response';
    elsif has_role('agent') and not has_role('coordinator') and c.owner_id is distinct from v_uid then
      raise exception 'Only the owning agent or case coordinator can record customer quote response';
    end if;
  end if;

  if c.stage <> 'pricing' then
    raise exception 'Case must be in Pricing to record quote response (currently %)', c.stage;
  end if;

  select * into p from patients where id = c.patient_id;

  if p_response = 'accepted' then
    if c.quote_status not in ('approved', 'sent') then
      raise exception 'Quote is %; approval needed before customer can accept', c.quote_status;
    end if;
    if coalesce(trim(c.address), '') = '' or coalesce(trim(c.pincode), '') = '' then
      raise exception 'Address and pincode are required before customer acceptance';
    end if;
    if c.total <= 0 or not exists (select 1 from case_items where case_id = p_case and not excluded) then
      raise exception 'Add services from the rate card before customer acceptance';
    end if;
    if exists (select 1 from vendor_offers where workspace_id = c.workspace_id and status = 'active') then
      if exists (select 1 from case_items where case_id = p_case and not excluded and vendor_id is null) then
        raise exception 'Choose a vendor for every service before customer acceptance';
      end if;
    end if;

    perform rpc_on();
    update cases set
      quote_response = 'accepted',
      quote_response_at = now(),
      quote_response_by = v_uid,
      quote_decline_reason = null
    where id = p_case;

    -- Commercial sign-off for every care type (generalised)
    if c.signoff_at is null then
      v_signed_by := coalesce(
        nullif(trim(c.decision_maker_name), ''),
        nullif(trim(c.caller_name), ''),
        nullif(trim(p.full_name), ''),
        'Customer'
      );
      v_signoff := record_signoff(p_case, jsonb_build_object(
        'signed_by', v_signed_by,
        'mode', 'phone',
        'note', coalesce(nullif(trim(p_note), ''), 'Customer accepted quotation')
      ));
    end if;

    -- Close any remaining open persuade callbacks for this case
    update callbacks set
      status = 'done',
      outcome = coalesce(outcome, 'accepted'),
      outcome_note = coalesce(outcome_note, nullif(trim(p_note), '')),
      completed_at = coalesce(completed_at, now()),
      completed_by = coalesce(completed_by, v_uid),
      next_attempt_at = null
    where case_id = p_case and reason = 'persuade' and status in ('pending', 'in_progress', 'reached');

    -- Move to Booking and route to chosen providers
    perform rpc_on();
    update cases set stage = 'booking' where id = p_case;
    insert into case_stage_history(case_id, from_stage, to_stage, changed_by, note)
    values (p_case, 'pricing', 'booking', v_uid, coalesce(nullif(trim(p_note), ''), 'Customer accepted quotation'));
    perform log_interaction(p_case, 'system', 'internal',
      'Customer accepted quotation · moved to Booking', nullif(trim(p_note), ''));
    perform set_config('app.routing', 'on', true);
    perform route_case(p_case);

    return jsonb_build_object(
      'case_id', p_case,
      'quote_response', 'accepted',
      'stage', 'booking',
      'signoff', v_signoff
    );
  end if;

  -- Declined path
  if coalesce(p_reason, '') not in ('price', 'timing', 'chose_other_provider', 'not_needed', 'no_reply', 'other') then
    raise exception 'Choose a valid decline reason (price, timing, chose_other_provider, not_needed, no_reply, other)';
  end if;

  v_new_count := coalesce(c.persuade_count, 0) + 1;
  v_limit := persuade_attempts_limit(c.workspace_id);
  v_gap := persuade_gap_hours(c.workspace_id);

  perform rpc_on();
  update cases set
    quote_response = 'declined',
    quote_response_at = now(),
    quote_response_by = v_uid,
    quote_decline_reason = p_reason,
    persuade_count = v_new_count
  where id = p_case;

  -- Close any prior pending/reached persuade callbacks on this case before adding the next or cancelling
  update callbacks set
    status = 'done',
    outcome = coalesce(outcome, 'still_declined'),
    completed_at = coalesce(completed_at, now()),
    completed_by = coalesce(completed_by, v_uid),
    next_attempt_at = null
  where case_id = p_case and reason = 'persuade' and status in ('pending', 'in_progress', 'reached');

  perform log_interaction(p_case, 'system', 'internal',
    'Customer declined quotation (' || p_reason || ') · attempt ' || v_new_count || ' of ' || v_limit,
    nullif(trim(p_note), ''));

  if v_new_count >= v_limit then
    perform cancel_case(p_case, 'Lost: ' || p_reason);
    return jsonb_build_object(
      'case_id', p_case,
      'quote_response', 'declined',
      'quote_decline_reason', p_reason,
      'persuade_count', v_new_count,
      'stage', 'cancelled',
      'cancel_reason', 'Lost: ' || p_reason
    );
  end if;

  v_assignee := coalesce(c.owner_id, c.intake_agent_id);
  v_num := coalesce(nullif(c.decision_maker_mobile, ''), nullif(c.caller_mobile, ''), p.mobile);
  v_elig := now() + make_interval(hours => v_gap);

  if v_num is not null then
    insert into callbacks(workspace_id, case_id, number, patient_id, reason, due_at, eligible_at, assigned_to, notes)
    values (
      c.workspace_id, p_case, v_num, c.patient_id, 'persuade',
      v_elig + interval '4 hours', v_elig, v_assignee,
      'Persuade · ' || c.case_no || ' · declined (' || p_reason || ') · attempt ' || v_new_count || ' of ' || v_limit
        || coalesce(' · ' || nullif(trim(p_note), ''), '')
    )
    returning id into v_cb;
  end if;

  return jsonb_build_object(
    'case_id', p_case,
    'quote_response', 'declined',
    'quote_decline_reason', p_reason,
    'persuade_count', v_new_count,
    'stage', 'pricing',
    'callback_id', v_cb,
    'eligible_at', v_elig
  );
end $$;
grant execute on function record_quote_response(uuid, text, text, text) to caredesk_app;

-- =========================================================
-- 6. callback_close: persuade callbacks ask accepted / still_declined
-- =========================================================
create or replace function callback_close(p_id uuid, p_outcome text, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  cb callbacks;
  v_case uuid;
  v_case_stage case_stage;
  v_decline_reason text;
  v_label text;
  v_names constant jsonb := '{"resolved":"Resolved","follow_up":"Follow-up needed","wrong_number":"Wrong number","not_needed":"No longer needed","accepted":"Accepted","still_declined":"Still declined"}';
  v_res jsonb;
begin
  if not is_ops() then raise exception 'Not allowed'; end if;
  select * into cb from callbacks where id = p_id and workspace_id = me_ws() for update;
  if cb.id is null then raise exception 'Callback not found'; end if;
  if cb.status not in ('pending','in_progress','reached') then raise exception 'This callback is already closed'; end if;

  if cb.reason = 'persuade' then
    if p_outcome is null or p_outcome not in ('accepted', 'still_declined') then
      raise exception 'Choose accepted or still_declined for a persuade callback';
    end if;
  else
    if p_outcome is null or not (v_names ? p_outcome) or p_outcome in ('accepted', 'still_declined') then
      raise exception 'Choose an outcome';
    end if;
    if p_outcome = 'follow_up' and coalesce(btrim(p_note), '') = '' then
      raise exception 'Say what follow-up is needed';
    end if;
  end if;

  update callbacks set status = 'done', outcome = p_outcome, outcome_note = nullif(btrim(p_note), ''),
    completed_at = now(), completed_by = app_uid(), assigned_to = coalesce(assigned_to, app_uid()), next_attempt_at = null
  where id = p_id returning * into cb;

  v_case := cb.case_id;
  if v_case is null and cb.patient_id is not null then
    select c.id into v_case from cases c where c.patient_id = cb.patient_id and c.stage not in ('closed','cancelled')
    order by c.created_at desc limit 1;
  end if;

  if cb.patient_id is not null then
    select coalesce(agent_code, full_name) into v_label from profiles where id = app_uid();
    insert into interactions (workspace_id, case_id, patient_id, channel, direction, actor_id, actor_label, summary, body, call_id)
    values (cb.workspace_id, v_case, cb.patient_id, 'note', 'internal', app_uid(), v_label,
      'Callback closed: ' || (v_names->>p_outcome), cb.outcome_note, cb.reached_call_id);
  end if;

  if cb.reason = 'persuade' and v_case is not null then
    select stage, quote_decline_reason into v_case_stage, v_decline_reason from cases where id = v_case;
    if v_case_stage = 'pricing' then
      v_res := record_quote_response(
        v_case,
        case when p_outcome = 'accepted' then 'accepted' else 'declined' end,
        case when p_outcome = 'accepted' then null else coalesce(v_decline_reason, 'other') end,
        p_note
      );
      return jsonb_build_object('id', cb.id, 'status', cb.status, 'outcome', cb.outcome, 'quote_result', v_res);
    end if;
  end if;

  return jsonb_build_object('id', cb.id, 'status', cb.status, 'outcome', cb.outcome);
end $$;
grant execute on function callback_close(uuid, text, text) to caredesk_app;

-- =========================================================
-- 7. Views: v_callbacks & v_cases append Ship 2 fields
-- =========================================================
create or replace view v_callbacks with (security_invoker = true) as
select cb.id, cb.workspace_id, cb.call_id, cb.reason, cb.due_at, cb.status, cb.assigned_to, cb.attempts,
  cb.last_attempt_at, cb.completed_at, cb.created_at, cb.patient_id,
  case when has_role('agent') then mask_mobile(cb.number) else cb.number end as number,
  p.full_name as patient_name, pr.full_name as assignee_name,
  coalesce(cb.case_id, (select c.id from cases c where c.patient_id = cb.patient_id and c.stage not in ('closed','cancelled') order by c.created_at desc limit 1)) as open_case_id,
  cb.next_attempt_at, cb.auto_dialled,
  cb.reached_at, cb.reached_call_id, cb.outcome, cb.outcome_note, cb.notes,
  cb.origin_call_at, cb.eligible_at,
  cb.case_id
from callbacks cb
left join patients p on p.id = cb.patient_id
left join profiles pr on pr.id = cb.assigned_to;
grant select on v_callbacks to caredesk_app;

create or replace view v_cases with (security_invoker = true) as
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
  doc.full_name as referring_doctor_name,
  c.service_location,
  c.intake_agent_id,
  ia.full_name as intake_agent_name,
  c.requirements_reviewed_at,
  c.requirements_reviewed_by,
  rb.full_name as requirements_reviewed_by_name,
  c.review_note,
  (c.coordinator_id is null and c.stage not in ('closed','cancelled')) as needs_coordinator,
  c.quote_response,
  c.quote_response_at,
  c.quote_response_by,
  c.quote_decline_reason,
  c.persuade_count
from cases c
join patients p on p.id = c.patient_id
left join zones z on z.id = c.zone_id
left join profiles o on o.id = c.owner_id
left join profiles co on co.id = c.coordinator_id
left join profiles doc on doc.id = c.referring_doctor_id
left join profiles ia on ia.id = c.intake_agent_id
left join profiles rb on rb.id = c.requirements_reviewed_by;

grant select on v_cases to caredesk_app;

select public.track_changes();
