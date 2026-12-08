-- The live incoming-call popup (my_live_calls) shows agents and telecallers the full caller number, like the
-- incoming-call notice (route_incoming_call). The call and callback lists (v_calls, v_callbacks) stay masked for
-- agents. Decision of 8 Dec 2026; replaces the masked version kept by 20261208150000_unmask_calls_and_live_calls.
-- Same function otherwise: roles, queues, the platform admin's generic metadata.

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
        'customer_number', cl.customer_number,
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
