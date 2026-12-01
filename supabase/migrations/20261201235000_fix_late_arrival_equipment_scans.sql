-- Fix the two scans added by 20261201230000_flow_alignment_late_arrival_equipment.sql. They read case_items.reached_at /
-- completed_at / preferred_slot, which do not exist, so every minute cron_minute logged
-- "column ci.reached_at does not exist" and no late-arrival or equipment alert was ever sent.
-- "Reached" is recorded per service line on partner_deployments (provider_mark_reached, update_provider_job arrived /
-- delivered) and per case on assignments (own field staff check-in). Slot = case_items.scheduled_at, else
-- cases.preferred_slot. Open cases only; excluded lines skipped; a notification only for a real owner / investigator.
-- Late arrival looks back 24 hours only, so old unreached slots never flood staff with alerts.
-- All three functions get a fixed search_path (function-search-path test).

create or replace function public.case_item_reached(p_item uuid, p_case uuid) returns boolean
language sql stable set search_path = public as $$
  select exists (select 1 from partner_deployments pd where pd.case_item_id = p_item
                   and coalesce(pd.reached_patient_at, pd.arrived_at, pd.delivered_at, pd.completed_at) is not null)
      or exists (select 1 from assignments a where a.case_id = p_case
                   and coalesce(a.actual_arrival_at, a.checkin_at) is not null)
$$;
revoke all on function public.case_item_reached(uuid, uuid) from public;

create or replace function public.late_arrival_scan() returns int
language plpgsql set search_path = public as $$
declare v_n int := 0; r record; v_body text := 'A service line has not been marked reached past its slot + grace.';
begin
  if not is_service() then raise exception 'System only'; end if;
  for r in
    select ci.id as item_id, ci.case_id, c.workspace_id, c.owner_id, c.investigator_id
    from case_items ci
    join cases c on c.id = ci.case_id
    join workspaces w on w.id = c.workspace_id
    where ci.late_arrival_notified_at is null
      and not coalesce(ci.excluded, false)
      and c.stage::text not in ('closed', 'cancelled')
      and coalesce(ci.scheduled_at, c.preferred_slot) is not null
      and coalesce(ci.scheduled_at, c.preferred_slot) > now() - interval '24 hours'
      and coalesce(ci.scheduled_at, c.preferred_slot)
          + make_interval(mins => coalesce((w.settings->>'late_arrival_grace_minutes')::int, 30)) < now()
      and not case_item_reached(ci.id, ci.case_id)
  loop
    if r.owner_id is not null then
      insert into notifications(workspace_id, user_id, title, body, link, kind)
      values (r.workspace_id, r.owner_id, 'Late arrival', v_body, '/cases/' || r.case_id, 'late_arrival');
    end if;
    if r.investigator_id is not null and r.investigator_id is distinct from r.owner_id then
      insert into notifications(workspace_id, user_id, title, body, link, kind)
      values (r.workspace_id, r.investigator_id, 'Late arrival', v_body, '/cases/' || r.case_id, 'late_arrival');
    end if;
    update case_items set late_arrival_notified_at = now() where id = r.item_id;
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

create or replace function public.equipment_escalation_scan() returns int
language plpgsql set search_path = public as $$
declare v_n int := 0; r record; v_body text := 'Deliver-by time passed; an equipment line is not marked reached.';
begin
  if not is_service() then raise exception 'System only'; end if;
  for r in
    select c.id as case_id, c.workspace_id, c.owner_id, c.investigator_id
    from cases c
    where c.equipment_escalated_at is null
      and c.deliver_by is not null and c.deliver_by < now()
      and c.stage::text not in ('closed', 'cancelled')
      and exists (select 1 from case_items ci where ci.case_id = c.id and ci.category = 'equipment'
                    and not coalesce(ci.excluded, false) and not case_item_reached(ci.id, c.id))
  loop
    if r.owner_id is not null then
      insert into notifications(workspace_id, user_id, title, body, link, kind)
      values (r.workspace_id, r.owner_id, 'Equipment not delivered', v_body, '/cases/' || r.case_id, 'equipment_escalation');
    end if;
    if r.investigator_id is not null and r.investigator_id is distinct from r.owner_id then
      insert into notifications(workspace_id, user_id, title, body, link, kind)
      values (r.workspace_id, r.investigator_id, 'Equipment not delivered', v_body, '/cases/' || r.case_id, 'equipment_escalation');
    end if;
    update cases set equipment_escalated_at = now() where id = r.case_id;
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

-- 20261201230000 put the two scans into the one-argument cron_minute(boolean) with a copied, older body (no
-- stale-call sweep, feedback e-mail, follow-up, service-end or renewal steps). The Worker calls the two-argument
-- cron_minute(boolean, boolean) (services/cron.ts), so in production the scans never ran. Restore the wrapper
-- (20261026161000) and add the scans to the real one, after its existing steps (20261126141000 body otherwise unchanged).
create or replace function public.cron_minute(p_autodial boolean default true) returns jsonb
language sql set search_path = public as $$ select public.cron_minute(p_autodial, false) $$;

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
  return v_out || jsonb_build_object('claims', coalesce(v_out -> 'claims', '[]'::jsonb), 'errors', v_err);
end $$;

revoke all on function public.late_arrival_scan() from public;
revoke all on function public.equipment_escalation_scan() from public;
