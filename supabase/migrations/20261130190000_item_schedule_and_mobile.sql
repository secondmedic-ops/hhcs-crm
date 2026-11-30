-- Migration: 20261130190000_item_schedule_and_mobile.sql
-- Point 8 (Doctor Visit) + Point 9 (Diagnostics): a per-item scheduled date & time
--   (case_items.scheduled_at) required before the case can be priced / booked when a
--   doctor-visit or diagnostic service is on the case. One column serves both; the item's
--   category decides the label (Visit date & time vs Sample collection / test date & time).
-- Point 12: allow channel 'mobile' on interactions so an investigator's dialer attempt is logged.

-- 1. Per-item scheduled date & time (doctor visit / sample collection / test appointment)
alter table case_items add column if not exists scheduled_at timestamptz;

-- 2. set_item_schedule(p_item, p_at): set the scheduled date & time on a doctor-visit or
--    diagnostic line. Other categories are refused (they use period_days / shift instead).
create or replace function set_item_schedule(p_item uuid, p_at timestamptz) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  i case_items;
  c cases;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  select * into i from case_items where id = p_item;
  if not found then raise exception 'Item not found'; end if;
  select * into c from cases where id = i.case_id;
  if not can_see_case(i.case_id) then raise exception 'Case not found'; end if;
  if c.stage in ('closed','cancelled') then raise exception 'Case is %; reopen it first.', c.stage; end if;

  -- Only doctor-visit and diagnostic lines carry a scheduled date & time.
  if not exists (
    select 1 from services s
    where s.id = i.service_id
      and (s.category in ('visit','doctor_visit','lab','ecg','xray','diagnostics')
           or s.name ~* 'doctor|physician|intensivist|telemonitor|holter|abpm|sleep study|\becg\b|x[- ]?ray')
  ) then
    raise exception 'A visit / sample date & time only applies to doctor visit or diagnostic services';
  end if;

  if p_at is not null and (p_at < (now() - interval '30 days') or p_at > (now() + interval '400 days')) then
    raise exception 'Enter a visit / sample date & time within a sensible range';
  end if;

  update case_items set scheduled_at = p_at where id = p_item;

  perform log_interaction(i.case_id, 'system', 'internal',
    'Visit / sample date & time ' || coalesce(to_char(p_at at time zone 'Asia/Kolkata', 'DD Mon YYYY HH24:MI'), 'cleared')
      || ' · ' || i.service_name, null);

  return jsonb_build_object('id', p_item, 'scheduled_at', p_at);
end $$;
revoke all on function set_item_schedule(uuid, timestamptz) from public;
grant execute on function set_item_schedule(uuid, timestamptz) to caredesk_app;

-- 3. case_gates: a doctor-visit / diagnostic line must have its date & time before pricing / booking.
create or replace function case_gates(p_case uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  c cases;
  p patients;
  v_to case_stage;
  v_items int;
  v_lab int;
  v_has_manpower boolean;
  v_manpower_confirmed boolean;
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
  v_due numeric;
  v_unscheduled int;
  checks jsonb := '[]'::jsonb;
begin
  select * into c from cases where id = p_case;
  if not found then raise exception 'Case not found'; end if;
  select * into p from patients where id = c.patient_id;
  v_to := next_stage(c.stage);
  v_due := case_amount_due(p_case);
  select count(*) filter (where not excluded), count(*) filter (where not excluded and category in ('lab','ecg','xray')) into v_items, v_lab from case_items where case_id = p_case;
  -- doctor-visit / diagnostic lines still missing a scheduled date & time
  select count(*) into v_unscheduled from case_items i
  where i.case_id = p_case and not i.excluded and i.scheduled_at is null
    and exists (
      select 1 from services s where s.id = i.service_id
        and (s.category in ('visit','doctor_visit','lab','ecg','xray','diagnostics')
             or s.name ~* 'doctor|physician|intensivist|telemonitor|holter|abpm|sleep study|\becg\b|x[- ]?ray')
    );

  if c.stage = 'enquiry' then
    checks := jsonb_build_array(
      jsonb_build_object('label','Patient name and mobile', 'ok', p.full_name is not null and p.mobile is not null),
      jsonb_build_object('label','Services requested noted', 'ok', coalesce(c.services_requested,'') <> '' or v_items > 0),
      jsonb_build_object('label','Consent recorded', 'ok', p.consent_verbal_at is not null or p.consent_digital_at is not null),
      jsonb_build_object('label','Requirements reviewed by investigator', 'ok', c.requirements_reviewed_at is not null));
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
      jsonb_build_object('label','Visit / sample date & time set', 'ok', v_unscheduled = 0),
      jsonb_build_object('label','Discount approved (if above band)', 'ok', c.quote_status in ('approved','sent')),
      jsonb_build_object('label','Quote sent on approved template', 'ok', coalesce(c.quote_status = 'sent', false)),
      jsonb_build_object('label','Customer accepted', 'ok', coalesce(c.quote_response = 'accepted', false)));
    if c.care_type = 'post_discharge' then
      checks := checks || jsonb_build_array(
        jsonb_build_object('label','Family commercial sign-off', 'ok', c.signoff_at is not null));
    end if;
  elsif c.stage = 'booking' then
    v_has_manpower := exists (
      select 1 from case_items i
      where i.case_id = p_case and not i.excluded and is_manpower_category(i.category)
    );
    checks := jsonb_build_array(
      jsonb_build_object('label','Slot booked', 'ok', c.booked_slot is not null),
      jsonb_build_object('label','Address verified', 'ok', coalesce(c.address,'') <> ''),
      jsonb_build_object('label','Confirmation sent to patient', 'ok', c.booking_confirmed_at is not null),
      jsonb_build_object('label','investigator assigned', 'ok', c.investigator_id is not null));
    if v_has_manpower then
      v_manpower_confirmed := not exists (
        select 1 from case_items i
        where i.case_id = p_case and not i.excluded and is_manpower_category(i.category)
          and not exists (
            select 1 from partner_deployments d
            where d.case_id = p_case and d.case_item_id = i.id
              and d.status <> 'cancelled' and d.assigned_confirmed_at is not null
          )
      );
      checks := checks || jsonb_build_array(
        jsonb_build_object('label','Assigned person confirmed', 'ok', v_manpower_confirmed));
    end if;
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
      jsonb_build_object('label','Amount collected', 'ok', c.amount_collected >= c.total or c.payment_status = 'waived' or c.payment_override_at is not null or v_due = 0),
      jsonb_build_object('label','Reconciled against gateway / bank', 'ok', c.payment_status in ('reconciled','waived') or c.total = 0 or c.payment_override_at is not null));
  elsif c.stage = 'closure' then
    select count(*) into v_open_cmp from complaints where case_id = p_case and status in ('open','acknowledged');

    v_svc_done := (c.service_completed_at is not null);
    v_pay_done := (v_due = 0) or (c.payment_status in ('reconciled', 'waived')) or (c.total <= c.amount_collected) or (c.payment_override_at is not null);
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
        and rp.role in ('investigator', 'supervisor', 'client_manager', 'administrator')
        and e.resolved_by is distinct from e.raised_by
    );

    v_needs_esc := (not v_svc_done) or (v_due > 0 and c.total > c.amount_collected and c.payment_status not in ('reconciled', 'waived') and c.payment_override_at is null);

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

-- 4. Point 12: allow the 'mobile' channel on interactions (investigator dialer attempts, no recording).
alter table interactions drop constraint if exists interactions_channel_check;
alter table interactions add constraint interactions_channel_check
  check (channel in ('phone','whatsapp','sms','email','chat','note','system','crm_edit','field','lab','payment','walkin','referral','mobile'));

select public.track_changes();