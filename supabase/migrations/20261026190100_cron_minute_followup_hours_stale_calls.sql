-- Post-service follow-up (20261026161000) ran in every minute cron, so a case due at night messaged the patient
-- ("our Care Coordinator will connect with you today") and gave the coordinator a callback in the middle of the night.
-- The cron now claims a due follow-up only from 09:00 to 19:00 IST; anything due overnight waits for 09:00.
-- trigger_patient_followup (the manual button) is unchanged.
-- The 2-minute sweep of calls left ringing moves here from its own Worker transaction (CLAUDE.md: a minute-cron step
-- goes inside cron_minute), saving 5 queries a minute against the daily Hyperdrive budget. Same statement, same place
-- in the minute (after the auto-dialer claim).

create or replace function patient_followup_hours(p_at timestamptz default now()) returns boolean
language sql stable set search_path = public as $$
  select extract(hour from p_at at time zone 'Asia/Kolkata') between 9 and 18
$$;

-- cron_minute(boolean, boolean): same steps as 20261026161000, plus the stale-call sweep, the follow-up step gated by
-- patient_followup_hours()
create or replace function public.cron_minute(p_autodial boolean, p_feedback_email boolean) returns jsonb
language plpgsql as $$
declare v_out jsonb := '{}'::jsonb; v_err jsonb := '{}'::jsonb;
begin
  if not is_service() then raise exception 'System only'; end if;
  begin v_out := v_out || jsonb_build_object('swept', sweep_missed_callbacks());
  exception when others then v_err := v_err || jsonb_build_object('sweep', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('silence', webhook_silence_check());
  exception when others then v_err := v_err || jsonb_build_object('silence', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('sla', sla_scan());
  exception when others then v_err := v_err || jsonb_build_object('sla', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('prices', activate_due_prices());
  exception when others then v_err := v_err || jsonb_build_object('prices', sqlerrm); end;
  if p_autodial then
    begin v_out := v_out || jsonb_build_object('claims', coalesce(autodial_claim(), '[]'::jsonb));
    exception when others then v_err := v_err || jsonb_build_object('autodial', sqlerrm); end;
  end if;
  -- calls still ringing after 2 minutes (no end event came): closed, so they never block an agent or show as ringing
  begin
    with s as (update calls set status = case when direction = 'inbound' then 'missed' else 'failed' end,
        ended_at = now(), raw = coalesce(raw, '{}'::jsonb) || '{"sweep":"stale_ringing_expired"}'::jsonb
      where status = 'ringing' and started_at < now() - interval '2 minutes' returning 1)
    select v_out || jsonb_build_object('stale_calls', count(*)) into v_out from s;
  exception when others then v_err := v_err || jsonb_build_object('stale_calls', sqlerrm); end;
  if p_feedback_email then
    begin v_out := v_out || jsonb_build_object('feedback_email', feedback_email_claim());
    exception when others then v_err := v_err || jsonb_build_object('feedback_email', 'Feedback claim failed'); end;
  end if;
  begin v_out := v_out || jsonb_build_object('patient_followup', case when patient_followup_hours() then patient_followup_claim() end);
  exception when others then v_err := v_err || jsonb_build_object('patient_followup', sqlerrm); end;
  return v_out || jsonb_build_object('claims', coalesce(v_out -> 'claims', '[]'::jsonb), 'errors', v_err);
end $$;
revoke all on function public.cron_minute(boolean,boolean) from public;
