-- The after-call notice (route_incoming_call) is sent once the call has ended, so its title now says what happened:
-- "Answered call · <caller>" or "Missed call · <caller>" (platform admins: "... on the helpline"). "Incoming call" stays
-- only for a call that is somehow still open. Same recipients, body and link as 20261026160000_incoming_call_routing.

create or replace function route_incoming_call(p_call uuid) returns int
language plpgsql security definer set search_path = public as $$
declare
  c calls; k cases; v_name text; v_kind text; v_head text; v_when text; v_link text; v_existing boolean := false; v_n int := 0; r record;
begin
  if not is_service() then raise exception 'System only'; end if;
  select * into c from calls where id = p_call for update;
  if c.id is null or c.direction <> 'inbound' or c.raw ? 'routed_at' or c.started_at < now() - interval '2 hours' then return 0; end if;

  select * into k from cases where id = c.case_id;
  if k.id is null and c.patient_id is not null then
    select * into k from cases where patient_id = c.patient_id and workspace_id = c.workspace_id
      order by (stage in ('closed','cancelled')), created_at desc limit 1;
  end if;
  v_existing := k.id is not null and exists (select 1 from profiles p where p.id in (k.owner_id, k.coordinator_id) and p.active);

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
      (v_existing and p.id in (k.owner_id, k.coordinator_id))
      or (not v_existing and p.role::text in ('agent','telecaller','coordinator'))
      or p.role::text in ('supervisor','administrator','admin'))
  loop
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (c.workspace_id, r.id, 'incoming_call',
      case when r.role = 'admin' then v_kind || ' on the helpline' else v_head end,
      case when r.role = 'admin' then 'At ' || v_when || ' IST. Caller details are available to care staff.'
        else concat_ws(' · ',
          case when r.role in ('agent','telecaller') then mask_mobile(c.customer_number) else c.customer_number end,
          k.case_no, 'at ' || v_when || ' IST',
          case when c.status = 'completed' and c.agent_name is not null then 'answered by ' || c.agent_name end,
          case when not v_existing then 'new caller: open an enquiry' end) end,
      case when r.role = 'admin' then null else v_link end);
    v_n := v_n + 1;
  end loop;

  update calls set raw = coalesce(raw, '{}'::jsonb) || jsonb_build_object('routed_at', now(), 'routed_to', v_n,
    'routed_as', case when v_existing then 'existing' else 'new' end) where id = c.id;
  return v_n;
end $$;

revoke all on function route_incoming_call(uuid) from public;
