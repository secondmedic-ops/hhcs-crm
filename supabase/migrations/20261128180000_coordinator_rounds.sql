-- Migration: 20261128180000_coordinator_rounds.sql
-- Agent and coordinator review rounds: send back to coordinator, round limits, supervisor overrides, and quote gating.

alter table cases add column if not exists coordinator_rounds int not null default 1;
alter table cases add column if not exists extra_rounds int not null default 0;

update workspaces
set settings = coalesce(settings, '{}'::jsonb)
  || case when coalesce(settings, '{}'::jsonb) ? 'coordinator_round_limit' then '{}'::jsonb else '{"coordinator_round_limit":3}'::jsonb end
where true;

-- send_back_to_coordinator(p_case, p_note)
create or replace function send_back_to_coordinator(p_case uuid, p_note text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_limit int;
  v_started boolean;
begin
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  if not (has_role('admin', 'administrator', 'supervisor') or c.intake_agent_id = app_uid() or c.owner_id = app_uid()) then
    raise exception 'Only intake agent, case owner, supervisor or admin can send case back to coordinator';
  end if;

  if nullif(trim(p_note), '') is null then
    raise exception 'Agent note is required when sending back to coordinator';
  end if;

  if c.requirements_reviewed_at is null then
    raise exception 'Case requirements have not been reviewed by coordinator yet';
  end if;

  if c.stage in ('booking', 'deployment', 'completion', 'payment', 'closure', 'closed', 'cancelled') then
    raise exception 'Cannot send back to coordinator once service starts';
  end if;

  select exists (
    select 1 from partner_deployments pd where pd.case_id = p_case and pd.reached_patient_at is not null
  ) into v_started;

  if v_started then
    raise exception 'Cannot send back to coordinator once service deployment has reached patient';
  end if;

  select coalesce((w.settings->>'coordinator_round_limit')::int, 3) into v_limit
  from workspaces w where w.id = c.workspace_id;

  if c.coordinator_rounds >= v_limit + c.extra_rounds then
    raise exception 'Round limit reached. A supervisor must allow another round.';
  end if;

  perform rpc_on();
  update cases set
    coordinator_rounds = coordinator_rounds + 1,
    requirements_reviewed_at = null,
    requirements_reviewed_by = null,
    review_note = null,
    owner_id = coalesce(coordinator_id, owner_id)
  where id = p_case;

  insert into case_handoffs (workspace_id, case_id, kind, from_user, to_user, note)
  values (c.workspace_id, p_case, 'sent_back', app_uid(), c.coordinator_id, p_note);

  if c.coordinator_id is not null then
    perform notify_user(c.coordinator_id, 'Case sent back by agent', 'Agent sent case back for review (Round ' || (c.coordinator_rounds + 1) || '): ' || p_note, '/cases/' || p_case, 'warning');
  end if;

  perform log_interaction(p_case, 'system', 'internal',
    'Case sent back to coordinator (Round ' || (c.coordinator_rounds + 1) || '): ' || p_note, null, null,
    jsonb_build_object('round', c.coordinator_rounds + 1, 'note', p_note));

  return jsonb_build_object('ok', true, 'coordinator_rounds', c.coordinator_rounds + 1);
end $$;
grant execute on function send_back_to_coordinator(uuid, text) to caredesk_app;
revoke execute on function send_back_to_coordinator(uuid, text) from public;

-- allow_extra_coordinator_round(p_case, p_reason)
create or replace function allow_extra_coordinator_round(p_case uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
begin
  if not has_role('admin', 'administrator', 'supervisor') then
    raise exception 'Only supervisors and admins can allow extra review rounds';
  end if;

  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  if nullif(trim(p_reason), '') is null then
    raise exception 'Reason is required to allow an extra round';
  end if;

  perform rpc_on();
  update cases set
    extra_rounds = extra_rounds + 1
  where id = p_case;

  insert into case_handoffs (workspace_id, case_id, kind, from_user, note)
  values (c.workspace_id, p_case, 'extra_round', app_uid(), p_reason);

  perform log_interaction(p_case, 'system', 'internal',
    'Supervisor allowed extra review round: ' || p_reason, null, null,
    jsonb_build_object('extra_rounds', c.extra_rounds + 1, 'reason', p_reason));

  return jsonb_build_object('ok', true, 'extra_rounds', c.extra_rounds + 1);
end $$;
grant execute on function allow_extra_coordinator_round(uuid, text) to caredesk_app;
revoke execute on function allow_extra_coordinator_round(uuid, text) from public;

-- Update record_quote_response to check requirements_reviewed_at when sent back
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

  if c.coordinator_rounds > 1 and c.requirements_reviewed_at is null then
    raise exception 'Waiting for coordinator review';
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

    update callbacks set
      status = 'done',
      outcome = coalesce(outcome, 'accepted'),
      outcome_note = coalesce(outcome_note, nullif(trim(p_note), '')),
      completed_at = coalesce(completed_at, now()),
      completed_by = coalesce(completed_by, v_uid),
      next_attempt_at = null
    where case_id = p_case and reason = 'persuade' and status in ('pending', 'in_progress', 'reached');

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
    ) returning id into v_cb;
  end if;

  return jsonb_build_object(
    'case_id', p_case,
    'quote_response', 'declined',
    'persuade_count', v_new_count,
    'callback_id', v_cb,
    'stage', c.stage
  );
end $$;
grant execute on function record_quote_response(uuid, text, text, text) to caredesk_app;

select public.track_changes();
