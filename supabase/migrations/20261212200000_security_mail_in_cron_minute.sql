-- Fixes for 20261212190000_field_staff_security_mail, whose background tests failed (12 Dec 2026):
--   * trg_security_mail_person_changed() pins its search_path like every other public function (test function-search-path).
--   * The minute cron opened its own transaction to ask security_mail_due() (5 more queries every minute, over the
--     Hyperdrive budget, test cron-query-budget): cron_minute now returns that list as 'security_mail', so the Worker
--     reads it from the transaction it already runs. Same steps otherwise (as 20261201235000_fix_late_arrival_equipment_scans).

alter function public.trg_security_mail_person_changed() set search_path = public;

-- As 20261201235000, plus the security mails that are due.
create or replace function public.cron_minute(p_autodial boolean, p_feedback_email boolean) returns jsonb
language plpgsql set search_path = public, extensions, pg_temp as $$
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
  begin v_out := v_out || jsonb_build_object('service_end', case when patient_followup_hours() then service_end_scan() end);
  exception when others then v_err := v_err || jsonb_build_object('service_end', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('renewal', case when patient_followup_hours() then service_renewal_scan() end);
  exception when others then v_err := v_err || jsonb_build_object('renewal', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('late_arrival', late_arrival_scan());
  exception when others then v_err := v_err || jsonb_build_object('late_arrival', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('equipment_escalation', equipment_escalation_scan());
  exception when others then v_err := v_err || jsonb_build_object('equipment_escalation', sqlerrm); end;
  -- security clearance mails due (field_staff_security_mail): the Worker sends them without opening another transaction
  begin v_out := v_out || jsonb_build_object('security_mail', security_mail_due(10));
  exception when others then v_err := v_err || jsonb_build_object('security_mail', sqlerrm); end;
  return v_out || jsonb_build_object('claims', coalesce(v_out -> 'claims', '[]'::jsonb), 'errors', v_err);
end $$;
