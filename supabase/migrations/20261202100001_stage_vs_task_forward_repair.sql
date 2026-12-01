-- Forward repair after the recorded Stage vs Task migration.
-- Preserve published migration files and apply the approved idempotent definitions after the recorded history entry.
-- =====================================================================
-- CareDesk CRM  |  Stage vs Task: sub-steps and "Pending with" (MINIMAL)
-- =====================================================================

-- 1. New columns on cases
alter table cases
  add column if not exists current_step text,
  add column if not exists pending_with text check (pending_with in ('agent','investigator','bmm','doctor','field')),
  add column if not exists pending_with_user uuid references profiles(id),
  add column if not exists pending_since timestamptz,
  add column if not exists pending_manual boolean not null default false;

-- Add missing columns to partner_deployments for sub-step tracking
alter table partner_deployments
  add column if not exists reached_patient_at timestamptz,
  add column if not exists confirmed_arrival_at timestamptz;

comment on column cases.current_step is 'Current sub-step code (e.g. E3, P2, B2, D1, C1, Y1, Z1) derived by case_step_fields().';
comment on column cases.pending_with is 'Holder role for the current sub-step: agent, investigator, bmm, doctor, field.';
comment on column cases.pending_with_user is 'Specific user the sub-step is pending with (optional, for manual hand-offs).';
comment on column cases.pending_since is 'When the current pending_with value was set (auto or manual).';
comment on column cases.pending_manual is 'True if pending_with was set manually via hand-off; false = derived from workflow.';

-- 2. Expose new columns in v_cases (recreate view)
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
  -- new sub-step columns
  c.current_step, c.pending_with, c.pending_with_user, c.pending_since, c.pending_manual,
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

-- 3. case_step_fields(): pure derivation of (step, holder, holder_user) from existing data
create or replace function case_step_fields(p_case uuid)
returns table (step text, holder text, holder_user uuid)
language plpgsql stable security definer set search_path = public as $$
declare
  c record;
  v_step text;
  v_holder text;
  v_holder_user uuid;
  v_referral record;
  v_deployment record;
  v_approval record;
  v_quote_resp text;
  v_item_count int;
  v_assignment record;
  v_payment_due numeric;
  v_has_sm_referral boolean;
begin
  select * into c from cases where id = p_case;
  if not found then return; end if;

  -- Default: no sub-step for closed/cancelled
  if c.stage in ('closed', 'cancelled') then
    return;
  end if;

  -- Helper: check if any SM referral exists and is not cancelled
  select exists (
    select 1 from case_referrals r join providers pv on pv.id = r.provider_id
    where r.case_id = p_case and pv.code = 'SM' and r.status <> 'cancelled'
  ) into v_has_sm_referral;

  -- Enquiry stage sub-steps
  if c.stage = 'enquiry' then
    -- E1: Enquiry created - pending with Agent (intake agent or owner)
    if c.requirements_reviewed_at is null and c.investigator_id is null then
      v_step := 'E1';
      v_holder := 'agent';
      v_holder_user := coalesce(c.intake_agent_id, c.owner_id);
    -- E2: Investigator assignment - pending with Investigator
    elsif c.requirements_reviewed_at is null and c.investigator_id is not null then
      v_step := 'E2';
      v_holder := 'investigator';
      v_holder_user := c.investigator_id;
    -- E3: Bedside review - pending with Investigator
    elsif c.requirements_reviewed_at is null then
      v_step := 'E3';
      v_holder := 'investigator';
      v_holder_user := c.investigator_id;
    -- Requirements reviewed, ready for Pricing
    else
      v_step := 'E3_done';
      v_holder := 'agent';
      v_holder_user := c.owner_id;
    end if;

  -- Pricing stage sub-steps
  elsif c.stage = 'pricing' then
    -- P1: Rate-card services + vendor by pincode - pending with Agent
    select count(*) into v_item_count from case_items where case_id = p_case and not excluded;
    if v_item_count = 0 or c.address = '' or c.pincode = '' then
      v_step := 'P1';
      v_holder := 'agent';
      v_holder_user := c.owner_id;
    -- P2: Discount approval pending - pending with Investigator
    elsif c.quote_status = 'pending_approval' then
      v_step := 'P2';
      v_holder := 'investigator';
      v_holder_user := c.investigator_id;
    -- P3: Sent back to investigator (requirements_reviewed_at is null after round 1+) - pending with Investigator
    elsif c.requirements_reviewed_at is null then
      v_step := 'P3';
      v_holder := 'investigator';
      v_holder_user := c.investigator_id;
    -- P4: Quote sent on approved template - pending with Agent (follow-up)
    elsif c.quote_status = 'sent' then
      v_step := 'P4';
      v_holder := 'agent';
      v_holder_user := c.owner_id;
    -- P5: Patient decision - pending with Agent
    elsif c.quote_response = 'declined' then
      v_step := 'P5';
      v_holder := 'agent';
      v_holder_user := c.owner_id;
    -- Quote accepted -> will advance to booking via record_quote_response
    elsif c.quote_response = 'accepted' then
      v_step := 'P5_done';
      v_holder := 'agent';
      v_holder_user := c.owner_id;
    else
      v_step := 'P1';
      v_holder := 'agent';
      v_holder_user := c.owner_id;
    end if;

  -- Booking stage sub-steps
  elsif c.stage = 'booking' then
    -- B1: Leads routed - system, then pending with BMM/Field for acceptance
    select r.*, pv.code as pv_code into v_referral
    from case_referrals r join providers pv on pv.id = r.provider_id
    where r.case_id = p_case and r.status <> 'cancelled'
    order by pv.code desc limit 1;

    if v_referral is null then
      v_step := 'B1';
      v_holder := 'agent';
      v_holder_user := c.owner_id;
    -- B2: Vendor accepts and assigns person - pending with BMM (for BMM) or Field (for SM)
    elsif v_referral.status in ('new', 'accepted') and not exists (
      select 1 from partner_deployments pd where pd.case_id = p_case and pd.staff_name is not null
    ) then
      v_step := 'B2';
      if v_referral.pv_code = 'BMM' then
        v_holder := 'bmm';
        v_holder_user := null; -- provider desk sees via case_referrals
      else
        v_holder := 'field';
        v_holder_user := null; -- assigned person from partner_deployments
      end if;
    -- B3: Confirm assigned person + caregiver_assigned WhatsApp - pending with Agent
    elsif not exists (
      select 1 from partner_deployments pd where pd.case_id = p_case and pd.assigned_confirmed_at is not null
    ) then
      v_step := 'B3';
      v_holder := 'agent';
      v_holder_user := c.owner_id;
    else
      v_step := 'B3_done';
      v_holder := 'agent';
      v_holder_user := c.owner_id;
    end if;

  -- Deployment stage sub-steps
  elsif c.stage = 'deployment' then
    -- D1: Visit at preferred/scheduled time, equipment by deliver_by - pending with Field (Doctor for doctor-visit)
    select pd.*, a.staff_id into v_deployment
    from partner_deployments pd
    left join assignments a on a.case_id = p_case and a.status in ('assigned','en_route','started','checked_in')
    where pd.case_id = p_case
    order by pd.created_at limit 1;

    if v_deployment is null then
      v_step := 'D1';
      v_holder := 'field';
      v_holder_user := null;
    elsif v_deployment.reached_patient_at is null then
      -- Check if any line is doctor_visit
      if exists (select 1 from case_items ci where ci.case_id = p_case and ci.category = 'visit') then
        v_step := 'D1';
        v_holder := 'doctor';
        v_holder_user := v_deployment.staff_id;
      else
        v_step := 'D1';
        v_holder := 'field';
        v_holder_user := v_deployment.staff_id;
      end if;
    -- D2: Vendor marks Reached patient - pending with BMM/Field (same rule as B2)
    elsif v_deployment.confirmed_arrival_at is null then
      if v_has_sm_referral then
        v_step := 'D2';
        v_holder := 'field';
        v_holder_user := v_deployment.staff_id;
      else
        v_step := 'D2';
        v_holder := 'bmm';
        v_holder_user := null;
      end if;
    -- D3: Agent confirms arrival with family - pending with Agent
    else
      v_step := 'D3';
      v_holder := 'agent';
      v_holder_user := c.owner_id;
    end if;

  -- Completion stage sub-steps
  elsif c.stage = 'completion' then
    -- C1: Service running: payment-due alerts, renewal WhatsApp/call, renew decision - pending with Agent
    v_step := 'C1';
    v_holder := 'agent';
    v_holder_user := c.owner_id;

  -- Payment stage sub-steps
  elsif c.stage = 'payment' then
    select case_amount_due(p_case) into v_payment_due;
    -- Y1: Collect payment - pending with Agent
    if v_payment_due > 0 then
      v_step := 'Y1';
      v_holder := 'agent';
      v_holder_user := c.owner_id;
    -- Y2: Payment override - pending with Investigator
    elsif c.payment_override_at is not null then
      v_step := 'Y2';
      v_holder := 'investigator';
      v_holder_user := c.investigator_id;
    else
      v_step := 'Y1_done';
      v_holder := 'agent';
      v_holder_user := c.owner_id;
    end if;

  -- Closure stage sub-steps
  elsif c.stage = 'closure' then
    -- Z1: Equipment pickup - pending with BMM/Field
    if exists (select 1 from partner_deployments pd where pd.case_id = p_case and pd.pickup_requested_at is not null and pd.status <> 'returned') then
      if v_has_sm_referral then
        v_step := 'Z1';
        v_holder := 'bmm';
        v_holder_user := null;
      else
        v_step := 'Z1';
        v_holder := 'field';
        v_holder_user := null;
      end if;
    -- Z2: Final payment - pending with Agent
    elsif (select case_amount_due(p_case)) > 0 then
      v_step := 'Z2';
      v_holder := 'agent';
      v_holder_user := c.owner_id;
    -- Z3: Feedback + close - pending with Agent
    else
      v_step := 'Z3';
      v_holder := 'agent';
      v_holder_user := c.owner_id;
    end if;

  else
    v_step := 'UNKNOWN';
    v_holder := 'agent';
    v_holder_user := c.owner_id;
  end if;

  return query select v_step, v_holder, v_holder_user;
end $$;

grant execute on function case_step_fields(uuid) to caredesk_app;

-- Keep the published case_step_of return type. Production exposes JSONB;
-- older standalone migrations expose rows. New internals use case_step_fields.
do $compat$
declare v_result oid;
begin
  select p.prorettype into v_result
  from pg_proc p where p.oid = to_regprocedure('public.case_step_of(uuid)');
  if v_result = 'jsonb'::regtype then
    execute $definition$
      create or replace function public.case_step_of(p_case uuid) returns jsonb
      language sql stable security definer set search_path = public as $body$
        select coalesce(
          (select jsonb_build_object('step', s.step, 'holder', s.holder, 'user', s.holder_user)
           from public.case_step_fields(p_case) s),
          jsonb_build_object('step', null, 'holder', null, 'user', null))
      $body$;
    $definition$;
  elsif v_result = 'record'::regtype or v_result is null then
    execute $definition$
      create or replace function public.case_step_of(p_case uuid)
      returns table (step text, holder text, holder_user uuid)
      language sql stable security definer set search_path = public as $body$
        select s.step, s.holder, s.holder_user from public.case_step_fields(p_case) s
      $body$;
    $definition$;
  else
    raise exception 'Unsupported case_step_of return type: %', v_result::regtype;
  end if;
end $compat$;
grant execute on function public.case_step_of(uuid) to caredesk_app;


-- 4. Trigger to recompute current_step/pending_with on relevant changes
create or replace function trg_case_step_recompute() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_step text;
  v_holder text;
  v_holder_user uuid;
  v_old_step text;
  v_old_holder text;
  v_old_holder_user uuid;
  v_old_manual boolean;
begin
  -- Only recompute if not manual, or if manual but the underlying workflow state changed
  -- (we'll always recompute and only write if different; manual flag is preserved until auto takes over)

  select current_step, pending_with, pending_with_user, pending_manual
  into v_old_step, v_old_holder, v_old_holder_user, v_old_manual
  from cases where id = new.id;

  -- Get derived values
  select step, holder, holder_user into v_step, v_holder, v_holder_user
  from case_step_fields(new.id);

  -- If manual hand-off is active, keep it unless the derived holder changed (workflow progressed)
  if v_old_manual and v_old_holder = v_holder then
    -- Manual hand-off stays; don't overwrite
    new.current_step := v_old_step;
    new.pending_with := v_old_holder;
    new.pending_with_user := v_old_holder_user;
    new.pending_manual := true;
    new.pending_since := coalesce(new.pending_since, now());
    return new;
  end if;

  -- Auto mode: update if derived values changed
  if v_step is distinct from v_old_step
     or v_holder is distinct from v_old_holder
     or v_holder_user is distinct from v_old_holder_user then
    new.current_step := v_step;
    new.pending_with := v_holder;
    new.pending_with_user := v_holder_user;
    new.pending_manual := false;
    new.pending_since := now();
  end if;

  return new;
end $$;

drop trigger if exists trg_case_step on cases;
create trigger trg_case_step
before update on cases
for each row execute function trg_case_step_recompute();

-- Tables that affect sub-step derivation (per spec):
-- cases, approvals, case_referrals, partner_deployments, assignments, payments, case_handoffs
-- The trigger on cases covers most; we also need triggers on the other tables to touch cases.updated_at

-- Helper functions (must be created before triggers that reference them)
create or replace function touch_case_updated_from_approvals() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update cases set updated_at = now() where id = coalesce(NEW.case_id, OLD.case_id);
  return null;
end $$;

create or replace function touch_case_updated_from_case_referrals() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update cases set updated_at = now() where id = coalesce(NEW.case_id, OLD.case_id);
  return null;
end $$;

create or replace function touch_case_updated_from_partner_deployments() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update cases set updated_at = now() where id = coalesce(NEW.case_id, OLD.case_id);
  return null;
end $$;

create or replace function touch_case_updated_from_assignments() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update cases set updated_at = now() where id = coalesce(NEW.case_id, OLD.case_id);
  return null;
end $$;

create or replace function touch_case_updated_from_payments() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update cases set updated_at = now() where id = coalesce(NEW.case_id, OLD.case_id);
  return null;
end $$;

create or replace function touch_case_updated_from_case_handoffs() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update cases set updated_at = now() where id = coalesce(NEW.case_id, OLD.case_id);
  return null;
end $$;

-- approvals
drop trigger if exists trg_approvals_touch_case on approvals;
create trigger trg_approvals_touch_case
after insert or update or delete on approvals
for each row execute function touch_case_updated_from_approvals();

-- case_referrals
drop trigger if exists trg_case_referrals_touch_case on case_referrals;
create trigger trg_case_referrals_touch_case
after insert or update or delete on case_referrals
for each row execute function touch_case_updated_from_case_referrals();

-- partner_deployments
drop trigger if exists trg_partner_deployments_touch_case on partner_deployments;
create trigger trg_partner_deployments_touch_case
after insert or update or delete on partner_deployments
for each row execute function touch_case_updated_from_partner_deployments();

-- assignments
drop trigger if exists trg_assignments_touch_case on assignments;
create trigger trg_assignments_touch_case
after insert or update or delete on assignments
for each row execute function touch_case_updated_from_assignments();

-- payments
drop trigger if exists trg_payments_touch_case on payments;
create trigger trg_payments_touch_case
after insert or update or delete on payments
for each row execute function touch_case_updated_from_payments();

-- case_handoffs
drop trigger if exists trg_case_handoffs_touch_case on case_handoffs;
create trigger trg_case_handoffs_touch_case
after insert or update or delete on case_handoffs
for each row execute function touch_case_updated_from_case_handoffs();

-- 5. Rewrite set_case_task: NEVER touches cases.stage
--    Sets pending_with (manual hand-off), records case_handoffs, notifies
create or replace function set_case_task(p_case uuid, p_task text, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_task text := p_task;
  v_holder text;
begin
  select * into c from cases where id = p_case for update;
  if not found then
    return ('{"error": "Case not found"}')::jsonb;
  end if;

  -- Map task value to holder role
  v_holder := case v_task
    when 'agent_task' then 'agent'
    when 'investigator_task' then 'investigator'
    when 'bmm_task' then 'bmm'
    when 'doctor_task' then 'doctor'
    when 'field_task' then 'field'
    else
      return ('{"error": "Invalid task value: ' || v_task || '"}')::jsonb
  end;

  perform rpc_on();

  -- Update pending_with (manual hand-off), do NOT touch cases.stage
  update cases set
    pending_with = v_holder,
    pending_manual = true,
    pending_since = now()
  where id = p_case;

  -- Record handoff
  insert into case_handoffs(workspace_id, case_id, kind, from_user, to_user, note)
  values (c.workspace_id, p_case, 'manual_hand_off', app_uid(), null, 'Handed to ' || v_holder || coalesce(': ' || p_note, ''));

  -- Timeline entry
  perform log_interaction(p_case, 'system', 'internal', 'Handed to ' || v_holder, p_note);

  -- Notify the new holder role (or specific user if we had one)
  -- Map holder roles to valid app_role enum values
  if v_holder = 'agent' then
    perform notify_role(c.workspace_id, 'agent'::app_role,
      'Case ' || c.case_no || ' handed to agent',
      coalesce(p_note, 'Manual hand-off from ' || (select coalesce(agent_code, full_name) from profiles where id = app_uid())),
      '/cases/' || p_case, 'info');
  elsif v_holder = 'investigator' then
    perform notify_role(c.workspace_id, 'coordinator'::app_role,
      'Case ' || c.case_no || ' handed to investigator',
      coalesce(p_note, 'Manual hand-off from ' || (select coalesce(agent_code, full_name) from profiles where id = app_uid())),
      '/cases/' || p_case, 'info');
  elsif v_holder = 'bmm' then
    perform notify_role(c.workspace_id, 'coordinator'::app_role,
      'Case ' || c.case_no || ' handed to BMM',
      coalesce(p_note, 'Manual hand-off from ' || (select coalesce(agent_code, full_name) from profiles where id = app_uid())),
      '/cases/' || p_case, 'info');
  elsif v_holder = 'doctor' then
    perform notify_role(c.workspace_id, 'medical_desk'::app_role,
      'Case ' || c.case_no || ' handed to doctor',
      coalesce(p_note, 'Manual hand-off from ' || (select coalesce(agent_code, full_name) from profiles where id = app_uid())),
      '/cases/' || p_case, 'info');
  elsif v_holder = 'field' then
    perform notify_role(c.workspace_id, 'field_staff'::app_role,
      'Case ' || c.case_no || ' handed to field',
      coalesce(p_note, 'Manual hand-off from ' || (select coalesce(agent_code, full_name) from profiles where id = app_uid())),
      '/cases/' || p_case, 'info');
  end if;

  -- Return current gates (stage unchanged)
  return jsonb_build_object('stage', c.stage, 'step', v_holder);
end $$;

grant execute on function set_case_task(uuid, text, text) to caredesk_app;

-- 6. Data repair: cases whose stage is a task value -> restore real stage
do $$
declare
  c record;
  v_last_stage case_stage;
  v_holder text;
begin
  for c in
    select id, case_no, stage from cases
    where stage in ('agent_task','investigator_task','bmm_task','doctor_task','field_task')
  loop
    -- Get last real stage from history (excluding task values)
    select from_stage into v_last_stage
    from case_stage_history
    where case_id = c.id
      and from_stage not in ('agent_task','investigator_task','bmm_task','doctor_task','field_task')
      and to_stage not in ('agent_task','investigator_task','bmm_task','doctor_task','field_task')
    order by changed_at desc limit 1;

    if v_last_stage is null then
      -- Fallback: find any non-task to_stage
      select to_stage into v_last_stage
      from case_stage_history
      where case_id = c.id
        and to_stage not in ('agent_task','investigator_task','bmm_task','doctor_task','field_task')
      order by changed_at desc limit 1;
    end if;

    if v_last_stage is null then
      v_last_stage := 'enquiry';
    end if;

    -- Map task to holder
    v_holder := case c.stage
      when 'agent_task' then 'agent'
      when 'investigator_task' then 'investigator'
      when 'bmm_task' then 'bmm'
      when 'doctor_task' then 'doctor'
      when 'field_task' then 'field'
    end;

    -- Update case: restore real stage, set pending_with from task, mark manual
    update cases set
      stage = v_last_stage,
      pending_with = v_holder,
      pending_manual = true,
      pending_since = now()
    where id = c.id;

    -- Record repair in history
    insert into case_stage_history(case_id, from_stage, to_stage, changed_by, note)
    values (c.id, c.stage, v_last_stage, '00000000-0000-0000-0000-000000000000'::uuid,
            'Repair: task was stored as stage (was ' || c.stage || ')');

    -- Record handoff
    insert into case_handoffs(workspace_id, case_id, kind, from_user, note)
    values ((select workspace_id from cases where id = c.id), c.id, 'repair_task_stage', '00000000-0000-0000-0000-000000000000'::uuid,
            'Repair: task ' || c.stage || ' was stored as stage; restored to ' || v_last_stage || ', pending_with set to ' || v_holder);
  end loop;
end $$;

-- 7. Backfill current_step/pending_with for ALL open cases from case_step_fields()
do $$
declare
  c record;
  v_step text;
  v_holder text;
  v_holder_user uuid;
begin
  for c in select id from cases where stage not in ('closed','cancelled') loop
    select step, holder, holder_user into v_step, v_holder, v_holder_user
    from case_step_fields(c.id);

    update cases set
      current_step = v_step,
      pending_with = v_holder,
      pending_with_user = v_holder_user,
      pending_manual = false,
      pending_since = now()
    where id = c.id;
  end loop;
end $$;

-- 8. Guard: prevent cases.stage from ever being set to a task value again
alter table cases drop constraint if exists cases_stage_no_task_check;
alter table cases add constraint cases_stage_no_task_check
  check (stage not in ('agent_task','investigator_task','bmm_task','doctor_task','field_task'));

-- Also guard via trigger (defense in depth)
create or replace function trg_case_stage_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.stage in ('agent_task','investigator_task','bmm_task','doctor_task','field_task') then
    raise exception 'cases.stage cannot be set to a task value. Use set_case_task for hand-offs.';
  end if;
  return new;
end $$;

drop trigger if exists trg_case_stage_guard on cases;
create trigger trg_case_stage_guard
before insert or update on cases
for each row execute function trg_case_stage_guard();

-- 9. Fix can_see_case: restore normal role rules + add pending_with_user clause
create or replace function can_see_case(p_case uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from profiles me join cases c on c.id = p_case and c.workspace_id = me.workspace_id
    where me.id = app_uid() and me.active and (
      -- Senior roles always see everything
      me.role::text in ('supervisor','medical_desk','client_manager','client_clinical','administrator')
      -- Agent/telecaller: own created/owned cases, or recent unassigned
      or (me.role::text in ('agent','telecaller') and (
            c.created_by = me.id
            or c.owner_id = me.id
            or c.intake_agent_id = me.id
            or c.owner_id is null
            or (c.stage not in ('closed','cancelled') and c.created_at > now() - interval '2 days')))
      -- Investigator: cases they created + all SM cases + cases they investigate + discharge assessments
      or (me.role::text = 'investigator' and (
            c.created_by = me.id
            or not exists (select 1 from case_referrals r where r.case_id = c.id and r.status <> 'cancelled')
            or exists (select 1 from case_referrals r join providers pv on pv.id = r.provider_id
                        where r.case_id = c.id and pv.code = 'SM' and r.status <> 'cancelled')
            or c.investigator_id = me.id
            or exists (select 1 from discharge_assessments d where d.case_id = c.id and d.nurse_id = me.id and d.status <> 'cancelled')))
      -- Field staff: assigned visits (assignments OR discharge_assessments)
      or (me.role::text in ('field_staff','phlebotomist','nurse','physiotherapist','icu_nurse','eldercare_attendant','delivery_executive','doctor')
          and (
              exists (select 1 from assignments a where a.case_id = c.id and a.staff_id = me.id
                      and (a.status in ('assigned','en_route','started','checked_in','reached','collected','handed_to_lab')
                           or (a.status = 'completed' and a.checkout_at > now() - interval '12 hours')))
              or exists (select 1 from discharge_assessments d where d.case_id = c.id and d.nurse_id = me.id and d.status <> 'cancelled')
          ))
      -- Provider: their leads
      or (me.role::text = 'provider' and exists (select 1 from case_referrals r where r.case_id = c.id and r.provider_id = me.provider_id
                                                                       and r.status <> 'cancelled'))
      -- Accounts: cases with payments
      or (me.role::text = 'accounts' and (
            exists (select 1 from payments py where py.case_id = c.id)
            or c.payment_status in ('paid', 'partial', 'unpaid', 'reconciled')))
      -- Lab staff: cases with samples
      or (me.role::text = 'lab_staff' and exists (select 1 from samples sm where sm.case_id = c.id))
      -- Manual hand-off: the specific user it was handed to
      or (c.pending_manual and c.pending_with_user = me.id)
    )
  )
$$;

grant execute on function can_see_case(uuid) to caredesk_app;