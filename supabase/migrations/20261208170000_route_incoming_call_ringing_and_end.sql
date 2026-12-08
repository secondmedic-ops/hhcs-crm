-- Incoming-call notices go out twice: once when the call rings (instant alert) and once when it ends
-- (Missed call / Answered call). Moved here from an in-place edit of 20261208150000, which production had already applied.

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
