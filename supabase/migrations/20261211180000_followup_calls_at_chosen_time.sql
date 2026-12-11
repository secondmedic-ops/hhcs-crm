-- A follow-up scheduled in the call wrap-up is called back at the time the agent chose (user's decision of 11 Dec 2026).
-- Before: with the auto-dialer on, trg_callback_schedule() replaced the chosen time with "now".
--   * trg_callback_schedule: a 'followup' callback is first eligible at its chosen time (working hours still apply)
--   * wrap_up_call: saving the wrap-up again moves the waiting follow-up instead of adding a second one
--   * queue_missed_callback: a new missed call is no longer merged into a callback planned for later (a follow-up
--     tomorrow would have swallowed a call missed today); it merges only into one that is already due to be called
-- Auto-dialer off: the follow-up is due at the chosen time, as before. Replaces functions only.

-- As 20261211160000, plus the follow-up's chosen time.
create or replace function trg_callback_schedule() returns trigger
language plpgsql security definer set search_path = public as $$
declare cfg jsonb := autodial_cfg(new.workspace_id);
        v_origin timestamptz;
begin
  if (cfg->>'enabled')::boolean and new.status = 'pending' then
    -- a follow-up starts at the time the agent chose, never before the callback exists
    if new.reason = 'followup' and new.due_at > new.created_at then
      new.eligible_at := coalesce(new.eligible_at, new.due_at);
    end if;
    -- original missed/abandoned call end time
    select k.ended_at into v_origin from calls k where k.id = new.call_id;
    if v_origin is not null then
      new.origin_call_at := coalesce(new.origin_call_at, v_origin);
      -- first eligibility: original call end + initial delay, never before the callback exists
      -- (a late import whose delay has already passed becomes eligible immediately)
      new.eligible_at := coalesce(new.eligible_at,
        greatest(new.origin_call_at + make_interval(mins => (cfg->>'initial_delay_minutes')::int), new.created_at));
    else
      -- the original call's end time is unavailable: no delay can be anchored, so eligible at creation
      new.origin_call_at := null;
      new.eligible_at := coalesce(new.eligible_at, new.created_at);
    end if;
    new.eligible_at := callback_open_at(new.eligible_at);
    -- the retry window starts at first eligibility, so neither the delay nor the night consumes it
    new.due_at := new.eligible_at + make_interval(mins => (cfg->>'buffer_minutes')::int);
    new.next_attempt_at := callback_open_at(coalesce(new.next_attempt_at, new.eligible_at));
  end if;
  return new;
end $$;

-- As 20261019180100, plus: one follow-up per call, moved when the agent changes its time.
create or replace function wrap_up_call(p_call uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  cl record;
  v_disp text;
  v_act text;
  v_notes text;
  v_fo_at timestamptz;
  v_fo_owner uuid;
  v_case uuid;
  v_cb uuid;
  cfg jsonb;
  v_start timestamptz;
  v_due timestamptz;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  select * into cl from calls where id = p_call and workspace_id = me_ws() for update;
  if not found then raise exception 'Call not found'; end if;

  v_disp := nullif(trim(p->>'disposition'), '');
  v_act := nullif(trim(p->>'action_taken'), '');
  v_notes := nullif(trim(p->>'notes'), '');
  v_fo_at := nullif(trim(p->>'followup_at'), '')::timestamptz;
  v_fo_owner := coalesce(nullif(p->>'followup_owner', '')::uuid, nullif(p->>'followup_owner_id', '')::uuid, app_uid());
  v_case := coalesce(nullif(p->>'case_id', '')::uuid, cl.case_id);

  if v_disp is not null and v_disp is distinct from cl.disposition and not (v_disp = any(call_outcomes())) then
    raise exception 'Choose an outcome from the list';
  end if;
  if v_disp is null and v_act is null and v_notes is null and v_fo_at is null and v_case is null then
    raise exception 'Nothing to save for call wrap-up';
  end if;
  if cl.status = 'completed' and v_disp is null and cl.disposition is null then
    raise exception 'Choose the call outcome';
  end if;

  update calls set
    disposition = coalesce(v_disp, disposition),
    disposition_auto = case when v_disp is not null then false else disposition_auto end,
    disposition_at = case when v_disp is not null and v_disp is distinct from cl.disposition then now() else disposition_at end,
    disposition_by = case when v_disp is not null and v_disp is distinct from cl.disposition then app_uid() else disposition_by end,
    action_taken = coalesce(v_act, action_taken),
    notes = coalesce(v_notes, notes),
    case_id = v_case,
    followup_at = v_fo_at,
    followup_owner_id = case when v_fo_at is not null then v_fo_owner else followup_owner_id end
  where id = p_call;

  if v_fo_at is not null then
    -- the follow-up this call already has: still waiting, or already handled for this very time
    select id into v_cb from callbacks
      where call_id = p_call and reason = 'followup' and (status = 'pending' or v_fo_at is not distinct from cl.followup_at)
      order by (status = 'pending') desc, created_at desc limit 1 for update;
    if v_cb is null then
      insert into callbacks (workspace_id, call_id, number, patient_id, reason, due_at, assigned_to, notes)
      values (cl.workspace_id, p_call, cl.customer_number, cl.patient_id, 'followup', v_fo_at, v_fo_owner,
              concat_ws(' · ', 'Follow-up requested from call', v_act, v_notes))
      returning id into v_cb;
    elsif v_fo_at is distinct from cl.followup_at then
      cfg := autodial_cfg(cl.workspace_id);
      v_due := v_fo_at;
      if (cfg->>'enabled')::boolean then
        v_start := callback_open_at(greatest(v_fo_at, now()));
        v_due := v_start + make_interval(mins => (cfg->>'buffer_minutes')::int);
      end if;
      update callbacks set eligible_at = coalesce(v_start, eligible_at), next_attempt_at = v_start, due_at = v_due,
        assigned_to = v_fo_owner where id = v_cb;
      update sla_timers set due_at = v_due
        where policy_key = 'missed_callback' and callback_id = v_cb and status = 'running';
    end if;
  end if;

  if v_case is not null then
    perform log_interaction(v_case, 'phone', cl.direction,
      'Call wrap-up: ' || coalesce(v_disp, 'handled') || case when v_act is not null then ' · ' || v_act else '' end,
      v_notes, null, jsonb_build_object('call_id', p_call, 'disposition', v_disp, 'action_taken', v_act, 'followup_at', v_fo_at));
  end if;

  return jsonb_build_object(
    'call_id', p_call,
    'disposition', coalesce(v_disp, cl.disposition),
    'action_taken', coalesce(v_act, cl.action_taken),
    'followup_at', v_fo_at,
    'followup_owner_id', v_fo_owner,
    'callback_id', v_cb,
    'case_id', v_case
  );
end $$;

-- As 20261019180000, plus: never merge into a callback planned for later.
create or replace function queue_missed_callback(p_call uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare c calls; v_cb uuid; v_min int; cfg jsonb;
begin
  select * into c from calls where id = p_call;
  if c.id is null or c.direction <> 'inbound' or c.status not in ('missed','abandoned') then return null; end if;
  -- exactly once per call: its own callback, or the live callback it was merged into
  select id into v_cb from callbacks where call_id = c.id and reason in ('missed','abandoned') limit 1;
  if v_cb is not null then return v_cb; end if;
  select id into v_cb from callbacks where c.id = any(merged_call_ids) limit 1;
  if v_cb is not null then return v_cb; end if;

  if nullif(btrim(coalesce(c.customer_number, '')), '') is null then
    update calls set callback_note = 'No caller number: cannot call back'
      where id = c.id and callback_note is distinct from 'No caller number: cannot call back';
    return null;
  end if;

  -- same lock key the Worker used, so two end events for one number never queue twice
  perform pg_advisory_xact_lock(hashtextextended(c.workspace_id::text || ':' || c.customer_number, 0));
  select id into v_cb from callbacks where call_id = c.id and reason in ('missed','abandoned') limit 1;
  if v_cb is not null then return v_cb; end if;

  cfg := autodial_cfg(c.workspace_id);
  -- live = being dialled, or waiting inside its window (auto-dialer) / in the manual queue (auto-dialer off). With the
  -- auto-dialer on it must start no later than a callback for this call would: one planned for later is not an answer.
  select b.id into v_cb from callbacks b
   where b.workspace_id = c.workspace_id and b.number = c.customer_number
     and (b.status = 'in_progress'
          or (b.status = 'pending' and b.due_at > now()
              and (not coalesce((cfg->>'enabled')::boolean, false)
                   or (b.next_attempt_at is not null and coalesce(b.eligible_at, b.created_at)
                       <= callback_open_at(now() + make_interval(mins => (cfg->>'initial_delay_minutes')::int))))))
   order by b.created_at limit 1 for update;
  if v_cb is not null then
    update callbacks set merged_call_ids = array_append(merged_call_ids, c.id) where id = v_cb;
    update calls set callback_note = 'Same number already in the callback queue' where id = c.id;
    return v_cb;
  end if;

  select target_minutes into v_min from sla_policies where workspace_id = c.workspace_id and key = 'missed_callback';
  insert into callbacks (workspace_id, call_id, number, patient_id, reason, due_at)
  values (c.workspace_id, c.id, c.customer_number, c.patient_id,
          case when c.status = 'abandoned' then 'abandoned' else 'missed' end,
          now() + make_interval(mins => coalesce(v_min, 10)))
  returning id into v_cb;
  update calls set callback_note = null where id = c.id and callback_note is not null;
  return v_cb;
end $$;
