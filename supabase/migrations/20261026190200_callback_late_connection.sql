-- Callbacks: a connected call reported late still counts as reached.
-- Without MyOperator webhooks a click-to-call stays 'ringing' until the call log lists it, and the call log lists a call
-- only after it ends. The call-log sync closes a dial it has not seen after 5 minutes as failed, and autodial_claim then
-- sends its callback back to the queue (or to 'unreachable' on the last attempt). When the call was in fact connected
-- and simply ran past 5 minutes, its log entry later turns the call 'completed', but the callback was no longer
-- in_progress, so it stayed queued and the auto-dialer rang the patient again (or the MIS showed them unreachable).
-- Now the callback's own latest call completing with talk time marks a pending / unreachable callback reached.
-- Same function as 20261019180200_call_timing_integrity otherwise.

create or replace function callback_call_ended(p_call uuid) returns text
language plpgsql security definer set search_path = public as $$
declare c calls; cb callbacks; v_min_talk constant int := 20; v_talked boolean;
begin
  select * into c from calls where id = p_call;
  if c.id is null or c.direction <> 'outbound' or c.callback_id is null then return 'none'; end if;
  select * into cb from callbacks where id = c.callback_id for update;
  if cb.workspace_id is distinct from c.workspace_id then return 'missing'; end if;
  if c.id is distinct from (select id from calls where callback_id = cb.id order by started_at desc, id desc limit 1) then return cb.status; end if;
  if cb.id is null then return 'missing'; end if;
  if cb.status = 'reached' and cb.reached_call_id is distinct from c.id then return cb.status; end if;  -- reached by another call
  v_talked := c.status = 'completed' and (c.talk_seconds is null or c.duration_flag = 'unknown' or c.talk_seconds >= v_min_talk);

  -- the call was closed as unconfirmed and the callback re-queued, then the call log showed it connected
  if cb.status in ('pending','unreachable') and v_talked then
    update callbacks set status = 'reached', reached_at = coalesce(c.answered_at, c.ended_at, now()), reached_call_id = c.id,
      assigned_to = coalesce(c.agent_id, assigned_to), next_attempt_at = null, completed_at = null,
      notes = concat_ws(E'\n', nullif(notes, ''), 'Connected call confirmed by the call log after it ended')
    where id = cb.id;
    return 'reached';
  end if;
  if cb.status not in ('in_progress','reached') then return cb.status; end if;

  if v_talked then
    if cb.status = 'in_progress' then        -- the answered event never came
      update callbacks set status = 'reached', reached_at = coalesce(c.answered_at, c.ended_at, now()), reached_call_id = c.id,
        assigned_to = coalesce(c.agent_id, assigned_to), next_attempt_at = null
      where id = cb.id;
    end if;
    return 'reached';
  end if;

  if cb.status = 'reached' then
    update sla_timers set met_at = null, status = case when status = 'met' then 'running' else status end
    where policy_key = 'missed_callback' and callback_id = cb.id and met_at is not null;
    update callbacks set status = 'in_progress', reached_at = null, reached_call_id = null where id = cb.id;
  end if;
  return callback_retry(cb.id, case when c.status = 'completed'
    then format('patient on the line %s s only', coalesce(c.talk_seconds, 0))
    else coalesce(c.raw->>'callback_failure_reason', 'Call ' || c.status || '; customer connection not verified') end);
end $$;
