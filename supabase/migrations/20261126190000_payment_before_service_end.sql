-- Migration: 20261126190000_payment_before_service_end.sql
-- Ship 5: Pending payment alerts before service ends (inside cron_minute -> service_end_scan),
-- 'payment' callbacks to the owning agent, record_payment for owning agent, and closure guard.

-- =========================================================
-- 1. Payment due alert ledger & callback constraints
-- =========================================================
create table if not exists service_payment_alerts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  case_id uuid not null references cases(id) on delete cascade,
  end_on date not null,
  lead_days int not null,
  callback_id uuid references callbacks(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (case_id, end_on, lead_days)
);
alter table service_payment_alerts enable row level security;
drop policy if exists service_payment_alerts_read on service_payment_alerts;
create policy service_payment_alerts_read on service_payment_alerts for select to caredesk_app
  using (workspace_id = me_ws() and has_role('agent', 'coordinator', 'supervisor') and can_see_case(case_id));
grant select on service_payment_alerts to caredesk_app;

alter table callbacks drop constraint if exists callbacks_reason_check;
alter table callbacks add constraint callbacks_reason_check
  check (reason in ('missed', 'abandoned', 'requested', 'followup', 'renewal', 'persuade', 'payment'));

alter table callbacks drop constraint if exists callbacks_outcome_check;
alter table callbacks add constraint callbacks_outcome_check
  check (outcome in ('resolved', 'follow_up', 'wrong_number', 'not_needed', 'accepted', 'still_declined', 'collected', 'override_requested'));

-- =========================================================
-- 2. Workspace setting payment_due_alert_days (default [2,1,0])
-- =========================================================
update workspaces
set settings = coalesce(settings, '{}'::jsonb)
  || '{"payment_due_alert_days":[2,1,0]}'::jsonb
where not (coalesce(settings, '{}'::jsonb) ? 'payment_due_alert_days');

create or replace function payment_due_leads(p_ws uuid) returns int[]
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select array_agg(distinct (e.val)::numeric::int order by (e.val)::numeric::int desc)
     from workspaces w, jsonb_array_elements_text(w.settings -> 'payment_due_alert_days') e(val)
     where w.id = p_ws
       and jsonb_typeof(w.settings -> 'payment_due_alert_days') = 'array'
       and e.val ~ '^[0-9]+$'
       and (e.val)::int between 0 and 30),
    array[2, 1, 0])
$$;
revoke all on function payment_due_leads(uuid) from public, caredesk_app;

-- =========================================================
-- 3. service_end_scan: existing reminders + payment-due alerts & callbacks
--    Runs inside cron_minute() (no extra query round trip).
-- =========================================================
create or replace function service_end_scan(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path = public as $$
declare
  g record;
  pg record;
  v_to uuid;
  v_note uuid;
  v_items uuid[];
  v_n int := 0;
  v_count int;
  v_when text;
  v_date text;
  v_due numeric;
  v_cb uuid;
  v_cb_to uuid;
begin
  if not is_service() then raise exception 'System only'; end if;

  -- Part A: existing service-ending reminders (count returned for cron/test continuity)
  for g in
    with t as (
      select i.id as item_id, i.service_name, i.service_end_on as end_on, c.id as case_id, c.workspace_id, c.case_no,
             c.coordinator_id, c.owner_id,
             i.service_end_on - (p_now at time zone coalesce(w.timezone, 'Asia/Kolkata'))::date as days_left,
             service_end_leads(c.workspace_id) as leads
      from case_items i
      join cases c on c.id = i.case_id
      join workspaces w on w.id = c.workspace_id
      where i.service_end_on is not null and not i.excluded and not is_product_category(i.category)
        and c.stage not in ('enquiry', 'pricing', 'closed', 'cancelled')
        and i.service_end_on between (p_now at time zone 'UTC')::date - 1 and (p_now at time zone 'UTC')::date + 31
    ), d as (
      select t.*, (select min(l) from unnest(t.leads) l where t.days_left <= l) as lead_days
      from t where t.days_left >= 0
    )
    select d.case_id, d.workspace_id, d.case_no, d.coordinator_id, d.owner_id, d.end_on, d.lead_days, d.days_left,
           array_agg(d.item_id order by d.service_name, d.item_id) as items,
           array_agg(d.service_name order by d.service_name, d.item_id) as names
    from d
    where d.lead_days is not null
      and not exists (select 1 from service_end_reminders r
                      where r.case_item_id = d.item_id and r.end_on = d.end_on and r.lead_days = d.lead_days)
    group by d.case_id, d.workspace_id, d.case_no, d.coordinator_id, d.owner_id, d.end_on, d.lead_days, d.days_left
    order by d.end_on, d.case_no
  loop
    with ins as (
      insert into service_end_reminders(workspace_id, case_id, case_item_id, end_on, lead_days)
      select g.workspace_id, g.case_id, x, g.end_on, g.lead_days from unnest(g.items) x
      on conflict (case_item_id, end_on, lead_days) do nothing
      returning case_item_id)
    select array_agg(case_item_id) into v_items from ins;
    continue when v_items is null;

    v_count := cardinality(v_items);
    v_when := case g.days_left when 0 then 'today' when 1 then 'tomorrow' else 'in ' || g.days_left || ' days' end;
    v_date := to_char(g.end_on, 'DD Mon YYYY');
    v_to := coalesce(g.coordinator_id, g.owner_id);

    insert into notifications(workspace_id, user_id, role, kind, title, body, link)
    values (g.workspace_id, v_to, case when v_to is null then 'coordinator'::app_role end, 'service_ending',
            'Service ending · ' || g.case_no,
            v_count || case when v_count = 1 then ' service ends ' else ' services end ' end || v_when || ' (' || v_date
              || '). Plan an extension or closure with the family.',
            '/cases/' || g.case_id)
    returning id into v_note;

    update service_end_reminders set notification_id = v_note
    where case_item_id = any(v_items) and end_on = g.end_on and lead_days = g.lead_days;

    perform log_interaction(g.case_id, 'system', 'internal',
      'Service ending reminder · '
        || (select string_agg(n, ', ' order by o) from unnest(g.names, g.items) with ordinality u(n, i, o) where i = any(v_items))
        || case when v_count = 1 then ' ends ' else ' end ' end || v_when || ' (' || v_date || ')', null);
    v_n := v_n + 1;
  end loop;

  -- Part B: Pending payment alerts before service ends (same cron_minute step, no extra DB round trip)
  for pg in
    with pt as (
      select distinct c.id as case_id, c.workspace_id, c.case_no, c.owner_id, c.coordinator_id, c.patient_id,
             i.service_end_on as end_on,
             coalesce(w.timezone, 'Asia/Kolkata') as tz,
             (p_now at time zone coalesce(w.timezone, 'Asia/Kolkata'))::date as today,
             i.service_end_on - (p_now at time zone coalesce(w.timezone, 'Asia/Kolkata'))::date as days_left,
             payment_due_leads(c.workspace_id) as leads,
             coalesce(c.decision_maker_mobile, c.caller_mobile, p.mobile) as number
      from case_items i
      join cases c on c.id = i.case_id
      join workspaces w on w.id = c.workspace_id
      left join patients p on p.id = c.patient_id
      where i.service_end_on is not null and not i.excluded
        and c.stage not in ('enquiry', 'pricing', 'closed', 'cancelled')
        and case_amount_due(c.id) > 0
        and i.service_end_on between (p_now at time zone 'UTC')::date - 1 and (p_now at time zone 'UTC')::date + 31
    ), pd as (
      select pt.*, (select min(l) from unnest(pt.leads) l where pt.days_left <= l) as lead_days
      from pt where pt.days_left >= 0
    )
    select pd.*
    from pd
    where pd.lead_days is not null
      and not exists (
        select 1 from service_payment_alerts a
        where a.case_id = pd.case_id and a.end_on = pd.end_on and a.lead_days = pd.lead_days
      )
    order by pd.end_on, pd.case_no
  loop
    v_due := case_amount_due(pg.case_id);
    continue when v_due <= 0;

    insert into service_payment_alerts(workspace_id, case_id, end_on, lead_days)
    values (pg.workspace_id, pg.case_id, pg.end_on, pg.lead_days)
    on conflict (case_id, end_on, lead_days) do nothing;
    continue when not found;

    v_when := case pg.days_left when 0 then 'today' when 1 then 'tomorrow' else 'in ' || pg.days_left || ' days' end;
    v_date := to_char(pg.end_on, 'DD Mon YYYY');

    if pg.owner_id is not null then
      insert into notifications(workspace_id, user_id, kind, title, body, link)
      values (
        pg.workspace_id,
        pg.owner_id,
        'payment_due',
        'Payment due · ' || pg.case_no,
        'Amount due ₹' || round(v_due, 0) || ' · service ends ' || v_when || ' (' || v_date || '). Collect payment before service end.',
        '/cases/' || pg.case_id
      );
    end if;

    if pg.coordinator_id is not null and pg.coordinator_id is distinct from pg.owner_id then
      insert into notifications(workspace_id, user_id, kind, title, body, link)
      values (
        pg.workspace_id,
        pg.coordinator_id,
        'payment_due',
        'Payment due · ' || pg.case_no,
        'Amount due ₹' || round(v_due, 0) || ' · service ends ' || v_when || ' (' || v_date || '). Coordinate collection or override.',
        '/cases/' || pg.case_id
      );
    end if;

    if pg.owner_id is null and pg.coordinator_id is null then
      insert into notifications(workspace_id, role, kind, title, body, link)
      values (
        pg.workspace_id,
        'agent',
        'payment_due',
        'Payment due · ' || pg.case_no,
        'Amount due ₹' || round(v_due, 0) || ' · service ends ' || v_when || ' (' || v_date || '). Collect payment before service end.',
        '/cases/' || pg.case_id
      );
    end if;

    v_cb_to := coalesce(pg.owner_id, pg.coordinator_id);
    v_cb := null;
    if pg.number is not null then
      insert into callbacks(workspace_id, number, patient_id, case_id, reason, due_at, assigned_to, notes)
      values (
        pg.workspace_id,
        pg.number,
        pg.patient_id,
        pg.case_id,
        'payment',
        ((pg.today + 1)::timestamp at time zone pg.tz),
        v_cb_to,
        'Payment due · ' || pg.case_no || ' · ₹' || round(v_due, 0) || ' pending · service ends ' || v_when || ' (' || v_date || ').'
      )
      returning id into v_cb;

      update service_payment_alerts set callback_id = v_cb
      where case_id = pg.case_id and end_on = pg.end_on and lead_days = pg.lead_days;
    end if;

    perform log_interaction(
      pg.case_id,
      'payment',
      'internal',
      'Payment due alert · ₹' || round(v_due, 0) || ' · service ends ' || v_when || ' (' || v_date || ')',
      case when v_cb is not null then 'Payment callback scheduled for owning agent' else 'No mobile number for payment callback' end
    );
  end loop;

  return v_n;
end $$;
revoke all on function service_end_scan(timestamptz) from public, caredesk_app;

-- =========================================================
-- 4. record_payment: allow owning agent (and coordinator / legacy ops / field / accounts)
-- =========================================================
create or replace function record_payment(p_case uuid, p_amount numeric, p_mode text, p_txn text, p_account text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v uuid;
  v_rcpt text;
  v_uid uuid := app_uid();
begin
  if not (is_ops() or has_role('field_staff', 'accounts') or is_service()) then
    raise exception 'Not allowed';
  end if;
  if p_account is null or p_account not in ('HHC_HINDUJA', 'HHC_SECONDMEDIC') then
    raise exception 'Choose a valid bank account';
  end if;
  select * into c from cases where id = p_case;
  if not found then raise exception 'Case not found'; end if;

  if has_role('agent') and not has_role('coordinator', 'supervisor') and not is_service() then
    if c.owner_id is distinct from v_uid then
      raise exception 'Only the owning agent or coordinator can record payment';
    end if;
  end if;

  if p_mode = 'cash' and not coalesce((select (settings->>'allow_cash')::boolean from workspaces where id = c.workspace_id), false) then
    raise exception 'Cash collection is not enabled for this workspace';
  end if;
  v_rcpt := 'RCPT-' || replace(c.case_no, '-', '') || '-' || (select count(*) + 1 from payments where case_id = p_case);
  insert into payments(workspace_id, case_id, amount, mode, txn_ref, receipt_no, collected_by, destination_account)
  values (c.workspace_id, p_case, p_amount, p_mode, p_txn, v_rcpt, v_uid, p_account) returning id into v;
  perform refresh_payment_status(p_case);
  perform log_interaction(p_case, 'payment', 'internal', 'Payment ₹' || p_amount || ' via ' || upper(p_mode) || ' · receipt ' || v_rcpt, null, coalesce('Txn ' || p_txn, 'Receipt'));
  return v;
end $$;
revoke all on function record_payment(uuid, numeric, text, text, text) from public;
grant execute on function record_payment(uuid, numeric, text, text, text) to caredesk_app;

-- =========================================================
-- 5. case_gates: block closure while amount_due > 0 (unblocked by coordinator override_payment_guard)
-- =========================================================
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
  checks jsonb := '[]'::jsonb;
begin
  select * into c from cases where id = p_case;
  if not found then raise exception 'Case not found'; end if;
  select * into p from patients where id = c.patient_id;
  v_to := next_stage(c.stage);
  v_due := case_amount_due(p_case);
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
    v_has_manpower := exists (
      select 1 from case_items i
      where i.case_id = p_case and not i.excluded and is_manpower_category(i.category)
    );
    checks := jsonb_build_array(
      jsonb_build_object('label','Slot booked', 'ok', c.booked_slot is not null),
      jsonb_build_object('label','Address verified', 'ok', coalesce(c.address,'') <> ''),
      jsonb_build_object('label','Confirmation sent to patient', 'ok', c.booking_confirmed_at is not null),
      jsonb_build_object('label','Coordinator assigned', 'ok', c.coordinator_id is not null));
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
        and rp.role in ('coordinator', 'supervisor', 'client_manager', 'administrator')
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

-- =========================================================
-- 6. callback_close: handle 'payment' callback outcomes
-- =========================================================
create or replace function callback_close(p_id uuid, p_outcome text, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  cb callbacks;
  v_case uuid;
  c cases;
  v_decline_reason text;
  v_label text;
  v_names constant jsonb := '{"resolved":"Resolved","follow_up":"Follow-up needed","wrong_number":"Wrong number","not_needed":"No longer needed","accepted":"Accepted","still_declined":"Still declined","collected":"Payment collected","override_requested":"Coordinator override requested"}';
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
  elsif cb.reason = 'payment' then
    if p_outcome is null or p_outcome not in ('collected', 'follow_up', 'override_requested', 'not_needed', 'wrong_number') then
      raise exception 'Choose a payment callback outcome';
    end if;
    if p_outcome in ('follow_up', 'override_requested') and coalesce(btrim(p_note), '') = '' then
      raise exception 'Add a note for follow-up or coordinator override';
    end if;
  else
    if p_outcome is null or not (v_names ? p_outcome) or p_outcome in ('accepted', 'still_declined', 'collected', 'override_requested') then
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
    select id into v_case from cases where patient_id = cb.patient_id and stage not in ('closed','cancelled')
    order by created_at desc limit 1;
  end if;

  if cb.patient_id is not null then
    select coalesce(agent_code, full_name) into v_label from profiles where id = app_uid();
    insert into interactions (workspace_id, case_id, patient_id, channel, direction, actor_id, actor_label, summary, body, call_id)
    values (cb.workspace_id, v_case, cb.patient_id, 'note', 'internal', app_uid(), v_label,
      'Callback closed: ' || (v_names->>p_outcome), cb.outcome_note, cb.reached_call_id);
  end if;

  if cb.reason = 'persuade' and v_case is not null then
    select * into c from cases where id = v_case;
    v_decline_reason := c.quote_decline_reason;
    if c.stage = 'pricing' then
      v_res := record_quote_response(
        v_case,
        case when p_outcome = 'accepted' then 'accepted' else 'declined' end,
        case when p_outcome = 'accepted' then null else coalesce(v_decline_reason, 'other') end,
        p_note
      );
      return jsonb_build_object('id', cb.id, 'status', cb.status, 'outcome', cb.outcome, 'quote_result', v_res);
    end if;
  end if;

  if cb.reason = 'payment' and p_outcome = 'override_requested' and v_case is not null then
    select * into c from cases where id = v_case;
    if c.coordinator_id is not null then
      insert into notifications(workspace_id, user_id, kind, title, body, link)
      values (
        c.workspace_id,
        c.coordinator_id,
        'payment_override_request',
        'Payment override requested · ' || c.case_no,
        coalesce(cb.outcome_note, 'Agent requested coordinator override for pending balance.'),
        '/cases/' || c.id
      );
    end if;
  end if;

  return jsonb_build_object('id', cb.id, 'status', cb.status, 'outcome', cb.outcome);
end $$;
grant execute on function callback_close(uuid, text, text) to caredesk_app;

select public.track_changes();
