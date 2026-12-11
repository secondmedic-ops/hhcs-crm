-- The Callback queue (and the callbacks on the Agent console) shows agents the customer's full number, like the calls.
-- User's decision of 11 Dec 2026. Cases and patients stay masked for agents. Which callbacks an agent sees (RLS) does not change.
-- v_callbacks: the definition of 20261126150000_quote_response_persuade, same columns in the same order; only number differs.
create or replace view v_callbacks with (security_invoker = true) as
select cb.id, cb.workspace_id, cb.call_id, cb.reason, cb.due_at, cb.status, cb.assigned_to, cb.attempts,
  cb.last_attempt_at, cb.completed_at, cb.created_at, cb.patient_id,
  cb.number,
  p.full_name as patient_name, pr.full_name as assignee_name,
  coalesce(cb.case_id, (select c.id from cases c where c.patient_id = cb.patient_id and c.stage not in ('closed','cancelled') order by c.created_at desc limit 1)) as open_case_id,
  cb.next_attempt_at, cb.auto_dialled,
  cb.reached_at, cb.reached_call_id, cb.outcome, cb.outcome_note, cb.notes,
  cb.origin_call_at, cb.eligible_at,
  cb.case_id
from callbacks cb
left join patients p on p.id = cb.patient_id
left join profiles pr on pr.id = cb.assigned_to;
