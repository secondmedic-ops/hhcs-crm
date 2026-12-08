-- Ensure live inbound ringing calls are fully visible and notify instantly on ringing.

drop view if exists v_calls cascade;
drop view if exists v_callbacks cascade;

create view v_calls with (security_invoker = true) as
select cl.id, cl.workspace_id, cl.provider, cl.provider_call_id, cl.session_id, cl.direction,
  case when has_role('agent') then mask_mobile(cl.customer_number) else cl.customer_number end as customer_number,
  cl.did_number, cl.agent_id, coalesce(pr.agent_code || ' · ' || pr.full_name, cl.agent_name) as agent_label,
  cl.department, cl.status, cl.started_at, cl.answered_at, cl.ended_at, cl.ring_seconds, cl.talk_seconds,
  (cl.recording_filename is not null) as has_recording,
  cl.patient_id, cl.case_id, cl.disposition, cl.notes, cl.transcript, cl.ai_summary, cl.ai_sentiment, cl.ai_intent,
  cl.ai_extracted, cl.ai_flags, cl.ai_processed_at,
  p.full_name as patient_name, c.case_no,
  (select q.total_pct from qa_reviews q where q.call_id = cl.id order by q.created_at desc limit 1) as qa_pct,
  coalesce(w.settings->'did_labels'->>cl.did_number, case when cl.did_number is null then null else 'Main line' end) as line_label
from calls cl
left join workspaces w on w.id = cl.workspace_id
left join profiles pr on pr.id = cl.agent_id
left join patients p on p.id = cl.patient_id
left join cases c on c.id = cl.case_id;

create view v_callbacks with (security_invoker = true) as
select cb.id, cb.workspace_id, cb.call_id, cb.reason, cb.due_at, cb.status, cb.assigned_to, cb.attempts,
  cb.last_attempt_at, cb.completed_at, cb.created_at, cb.patient_id,
  case when has_role('agent') then mask_mobile(cb.number) else cb.number end as number,
  p.full_name as patient_name, pr.full_name as assignee_name,
  (select c.id from cases c where c.patient_id = cb.patient_id and c.stage not in ('closed','cancelled') order by c.created_at desc limit 1) as open_case_id
from callbacks cb
left join patients p on p.id = cb.patient_id
left join profiles pr on pr.id = cb.assigned_to;

create or replace function my_live_calls() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_uid uuid := app_uid();
  v_ws uuid;
  v_role text;
  v_rows jsonb;
begin
  select workspace_id, role::text into v_ws, v_role from profiles where id = v_uid and active;
  if v_ws is null or v_role not in ('agent','telecaller','coordinator','supervisor','administrator','medical_desk','admin') then
    raise exception 'Not allowed for your role' using errcode = '42501';
  end if;

  with live as (
    (select cl.* from calls cl
     where cl.workspace_id = v_ws and cl.agent_id = v_uid and cl.ended_at is null
       and cl.status in ('ringing','answered') and cl.started_at >= now() - interval '2 hours'
     order by cl.started_at desc limit 10)
    union all
    (select cl.* from calls cl
     where cl.workspace_id = v_ws and cl.agent_id is null and cl.ended_at is null
       and cl.direction = 'inbound' and cl.status = 'ringing' and cl.started_at >= now() - interval '10 minutes'
       and v_role in ('agent','telecaller','coordinator','supervisor','administrator','admin')
     order by cl.started_at desc limit 10)
  )
  select coalesce(jsonb_agg(
    jsonb_build_object('id', cl.id, 'direction', cl.direction, 'status', cl.status,
      'agent_id', cl.agent_id, 'started_at', cl.started_at, 'answered_at', cl.answered_at, 'ended_at', cl.ended_at,
      'line_label', coalesce(w.settings->'did_labels'->>cl.did_number, 'Main line'), 'restricted', v_role = 'admin')
    || case when v_role = 'admin' then '{}'::jsonb else
      jsonb_build_object('session_id', cl.session_id, 'did_number', cl.did_number,
        'customer_number', case when v_role in ('agent','telecaller') then mask_mobile(cl.customer_number) else cl.customer_number end,
        'patient_id', p.id, 'patient_name', p.full_name, 'case_id', c.id, 'case_no', c.case_no, 'department', cl.department,
        'ring_seconds', cl.ring_seconds, 'click_to_call_ref', cl.click_to_call_ref)
    end order by cl.started_at desc, cl.id), '[]'::jsonb) into v_rows
  from live cl
  join workspaces w on w.id = cl.workspace_id
  left join patients p on p.id = cl.patient_id and p.workspace_id = v_ws and v_role <> 'admin'
  left join cases c on c.id = cl.case_id and c.workspace_id = v_ws and v_role <> 'admin';
  return v_rows;
end $$;

revoke all on function my_live_calls() from public;
grant execute on function my_live_calls() to caredesk_app;

grant select on v_calls, v_callbacks to caredesk_app;