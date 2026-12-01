-- Flow alignment: late arrival + 10h equipment escalation (Ship 7)
alter table cases add column if not exists equipment_escalated_at timestamptz;
alter table case_items add column if not exists late_arrival_notified_at timestamptz;

-- workspace setting default for grace minutes
update workspaces set settings = coalesce(settings,'{}'::jsonb) || '{"late_arrival_grace_minutes":30}'::jsonb
where not (settings ? 'late_arrival_grace_minutes');

create or replace function public.late_arrival_scan() returns int
language plpgsql as $$
declare v_n int := 0; r record; v_grace int;
begin
  if not is_service() then raise exception 'System only'; end if;
  for r in
    select ci.id as item_id, ci.case_id, c.workspace_id, c.owner_id, c.investigator_id,
           coalesce((w.settings->>'late_arrival_grace_minutes')::int,30) as grace
    from case_items ci
    join cases c on c.id = ci.case_id
    join workspaces w on w.id = c.workspace_id
    where ci.late_arrival_notified_at is null
      and coalesce(ci.reached_at, ci.completed_at) is null
      and (ci.preferred_slot is not null or ci.scheduled_at is not null)
      and coalesce(ci.preferred_slot, ci.scheduled_at) + (coalesce((w.settings->>'late_arrival_grace_minutes')::int,30) || ' minutes')::interval < now()
  loop
    insert into notifications(workspace_id, user_id, title, body, link, kind)
    values (r.workspace_id, r.owner_id, 'Late arrival', 'A service line has not been marked reached past its slot + grace.', '/cases/'||r.case_id, 'late_arrival');
    if r.investigator_id is not null and r.investigator_id <> r.owner_id then
      insert into notifications(workspace_id, user_id, title, body, link, kind)
      values (r.workspace_id, r.investigator_id, 'Late arrival', 'A service line has not been marked reached past its slot + grace.', '/cases/'||r.case_id, 'late_arrival');
    end if;
    update case_items set late_arrival_notified_at = now() where id = r.item_id;
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

create or replace function public.equipment_escalation_scan() returns int
language plpgsql as $$
declare v_n int := 0; r record;
begin
  if not is_service() then raise exception 'System only'; end if;
  for r in
    select c.id as case_id, c.workspace_id, c.owner_id, c.investigator_id
    from cases c
    where c.equipment_escalated_at is null
      and c.deliver_by is not null and c.deliver_by < now()
      and exists (select 1 from case_items ci where ci.case_id = c.id and ci.reached_at is null)
  loop
    insert into notifications(workspace_id, user_id, title, body, link, kind)
    values (r.workspace_id, r.owner_id, 'Equipment not delivered', 'deliver_by passed; equipment line not marked reached.', '/cases/'||r.case_id, 'equipment_escalation');
    if r.investigator_id is not null and r.investigator_id <> r.owner_id then
      insert into notifications(workspace_id, user_id, title, body, link, kind)
      values (r.workspace_id, r.investigator_id, 'Equipment not delivered', 'deliver_by passed; equipment line not marked reached.', '/cases/'||r.case_id, 'equipment_escalation');
    end if;
    update cases set equipment_escalated_at = now() where id = r.case_id;
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

-- redefine cron_minute to include new scans
create or replace function public.cron_minute(p_autodial boolean default true) returns jsonb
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
  begin v_out := v_out || jsonb_build_object('late_arrival', late_arrival_scan());
  exception when others then v_err := v_err || jsonb_build_object('late_arrival', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('equipment_escalation', equipment_escalation_scan());
  exception when others then v_err := v_err || jsonb_build_object('equipment_escalation', sqlerrm); end;
  if p_autodial then
    begin v_out := v_out || jsonb_build_object('claims', coalesce(autodial_claim(), '[]'::jsonb));
    exception when others then v_err := v_err || jsonb_build_object('autodial', sqlerrm); end;
  end if;
  return v_out || jsonb_build_object('claims', coalesce(v_out -> 'claims', '[]'::jsonb), 'errors', v_err);
end $$;
revoke all on function public.cron_minute(boolean) from public;
revoke all on function public.late_arrival_scan() from public;
revoke all on function public.equipment_escalation_scan() from public;
-- service_role exists on Supabase (production, CI) but not in the PGlite test databases; guarded so tests can build.
-- Already applied in production on 1 Dec 2026 with the plain grants; the result there is the same.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.late_arrival_scan() to service_role;
    grant execute on function public.equipment_escalation_scan() to service_role;
  end if;
end $$;
