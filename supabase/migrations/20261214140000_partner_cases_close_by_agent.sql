-- Partner-served cases are no longer closed by themselves (user's decision, 14 Dec 2026).
-- Until now update_referral() closed the case the moment its last partner lead was completed ("All provider services
-- completed"): stage straight to closed, skipping Payment and Closure, so a case could close unpaid and without feedback.
-- Now the finished partner work only records service_completed_at and a timeline note; the case stays where it is and
-- moves on through its gates like any other case: Completion (every provider job completed or returned) -> Payment
-- (amount collected and reconciled) -> Closure (feedback captured ...), closed by the agent with "Close case".
-- The rest of update_referral() is unchanged. Patched in place with a whitespace-tolerant pattern (the test database
-- has CRLF line ends); the migration stops if the text is not found.
do $$
declare
  v_def text;
  v_new text;
begin
  select pg_get_functiondef(p.oid) into v_def from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname = 'update_referral';
  if v_def is null then raise exception '20261214140000: update_referral not found'; end if;
  v_new := regexp_replace(v_def,
    'update cases set stage = ''closed'', closed_at = now\(\), closed_by = app_uid\(\), service_completed_at = coalesce\(service_completed_at, now\(\)\),\s*sla_state = ''ok'' where id = r\.case_id;\s*insert into case_stage_history\(case_id, from_stage, to_stage, changed_by, note\)\s*values \(r\.case_id, c\.stage, ''closed'', app_uid\(\), ''All provider services completed''\);\s*perform log_interaction\(r\.case_id, ''system'', ''internal'', ''Case closed: all provider services completed'', null\);',
    'update cases set service_completed_at = coalesce(service_completed_at, now()) where id = r.case_id and service_completed_at is null;
    perform log_interaction(r.case_id, ''system'', ''internal'', ''All partner services completed: the agent takes the case through payment and closure'', null);');
  if v_new = v_def then
    raise exception '20261214140000: update_referral does not contain the automatic close';
  end if;
  execute v_new;
end $$;
