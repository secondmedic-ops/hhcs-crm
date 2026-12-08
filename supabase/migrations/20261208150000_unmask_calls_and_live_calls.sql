-- Ensure live inbound ringing calls are fully visible and notify instantly on ringing while supporting call-log end notifications.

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

create or replace function public.route_incoming_call(p_call uuid)
 returns integer
 language plpgsql
 security definer
 SET search_path TO 'public'
AS $function$
declare
  c calls; k cases; v_name text; v_kind text; v_head text; v_when text; v_link text;
  v_existing boolean := false; v_owner_agent boolean := false; v_n int := 0; r record;
  v_is_terminal boolean;
begin
  if not is_service() then raise exception 'System only'; end if;
  select * into c from calls where id = p_call for update;
  if c.id is null or c.direction <> 'inbound' or c.started_at < now() - interval '2 hours' then return 0; end if;

  v_is_terminal := c.status in ('completed','missed','abandoned');
  if v_is_terminal and (c.raw ? 'routed_ended_at') then return 0; end if;
  if not v_is_terminal and (c.raw ? 'routed_ringing_at') then return 0; end if;

  select * into k from cases where id = c.case_id;
  if k.id is null and c.patient_id is not null then
    select * into k from cases where patient_id = c.patient_id and workspace_id = c.workspace_id
      order by (stage in ('closed','cancelled')), created_at desc limit 1;
  end if;
  v_existing := k.id is not null and exists (select 1 from profiles p where p.id = k.owner_id and p.active);
  v_owner_agent := v_existing and exists (select 1 from profiles p where p.id = k.owner_id and p.active and p.role = 'agent');

  select full_name into v_name from patients where id = c.patient_id;
  v_kind := case when c.status in ('missed','abandoned') then 'Missed call' when c.status = 'completed' then 'Answered call' else 'Incoming call' end;
  v_head := v_kind || ' · '
    || coalesce(v_name, case when c.patient_id is null then 'New caller' else 'Patient' end);
  v_when := to_char(c.started_at at time zone 'Asia/Kolkata', 'HH24:MI');
  v_link := case when k.id is not null then '/cases/' || k.id when c.patient_id is not null then '/patients/' || c.patient_id
                 else '/console?call=' || c.id end;

  for r in
    select distinct on (p.id) p.id, p.role::text as role from profiles p
    where p.workspace_id = c.workspace_id and p.active and (
      p.role::text = 'administrator'
      or (p.role::text = 'agent' and (not v_owner_agent or p.id = k.owner_id)))
  loop
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (c.workspace_id, r.id, 'incoming_call', v_head,
      concat_ws(' · ',
        c.customer_number,
        k.case_no, 'at ' || v_when || ' IST',
        case when c.status = 'completed' and c.agent_name is not null then 'answered by ' || c.agent_name end,
        case when not v_existing then 'new caller: open an enquiry' end),
      v_link);
    v_n := v_n + 1;
  end loop;

  update calls set raw = coalesce(raw, '{}'::jsonb) || jsonb_build_object(
    case when v_is_terminal then 'routed_ended_at' else 'routed_ringing_at' end, now(),
    case when v_is_terminal then 'routed_at' else 'routed_ringing_at' end, now(),
    'routed_to', v_n,
    'routed_as', case when v_existing then 'existing' else 'new' end
  ) where id = c.id;
  return v_n;
end $function$;
revoke all on function public.route_incoming_call(uuid) from public;