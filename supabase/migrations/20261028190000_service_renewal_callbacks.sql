-- =====================================================================
-- CareDesk CRM  |  Service renewal callbacks
--   Before a case's home care ends, the family is called to ask whether to renew: a callback (reason 'renewal') in the
--   callback queue, assigned to the case's Care Coordinator (else the owner, else unassigned), due by the end of the
--   call day. Call day = the inclusive end date less workspaces.settings.renewal_call_days_before (0 to 30, default 2),
--   never before the service starts: an 8-day service from 1 Nov ends on 8 Nov and is called on 6 Nov (day 6).
--   End date: each distinct service_end_on of the case's time-based service lines (20261028120000; not products, not
--   excluded). A case with no dated service line uses the enquiry's requested_service_end_on (20261028160000), with
--   requested_service_start_on as its start.
--   Only cases whose service is under way (booking to closure). Once per case and end date (service_renewal_calls), so
--   an extension brings a new end date and a new call. Working hours only (patient_followup_hours), from the existing
--   cron_minute statement. Number called: the decision maker, else the caller, else the patient.
-- Expand only: callbacks.reason gains 'renewal'; new table service_renewal_calls; cron_minute replaced.
-- =====================================================================

-- ---------- 1. callback reason ----------
alter table callbacks drop constraint if exists callbacks_reason_check;
alter table callbacks add constraint callbacks_reason_check
  check (reason in ('missed', 'abandoned', 'requested', 'followup', 'renewal'));

-- ---------- 2. days before the end: whole days 0 to 30 from settings, else 2 ----------
create or replace function renewal_call_days(p_ws uuid) returns int
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select (w.settings ->> 'renewal_call_days_before')::numeric::int from workspaces w
      where w.id = p_ws and jsonb_typeof(w.settings -> 'renewal_call_days_before') = 'number'
        and (w.settings ->> 'renewal_call_days_before')::numeric = trunc((w.settings ->> 'renewal_call_days_before')::numeric)
        and (w.settings ->> 'renewal_call_days_before')::numeric between 0 and 30),
    2)
$$;
revoke all on function renewal_call_days(uuid) from public, caredesk_app;

-- ---------- 3. renewal calls made (one per case and end date) ----------
create table if not exists service_renewal_calls (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  case_id      uuid not null references cases(id) on delete cascade,
  end_on       date not null,
  call_on      date not null,
  callback_id  uuid references callbacks(id) on delete set null,
  created_at   timestamptz not null default now(),
  unique (case_id, end_on)
);

alter table service_renewal_calls enable row level security;
drop policy if exists service_renewal_calls_read on service_renewal_calls;
create policy service_renewal_calls_read on service_renewal_calls for select using (
  workspace_id = me_ws() and has_role('supervisor', 'coordinator') and can_see_case(case_id));
grant select on service_renewal_calls to caredesk_app;

create index if not exists cases_requested_service_end on cases(requested_service_end_on) where requested_service_end_on is not null;

-- ---------- 4. the scan (system only, run by cron_minute) ----------
create or replace function service_renewal_scan(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path = public as $$
declare g record; v_to uuid; v_cb uuid; v_n int := 0; v_date text; v_when text;
begin
  if not is_service() then raise exception 'System only'; end if;
  for g in
    with ends as (
      select c.id as case_id, i.service_end_on as end_on, min(i.service_start_on) as start_on,
             string_agg(distinct i.service_name, ', ') as names, count(distinct i.service_name) as n_names
      from case_items i
      join cases c on c.id = i.case_id
      where i.service_end_on is not null and not i.excluded and not is_product_category(i.category)
        and c.stage in ('booking', 'deployment', 'completion', 'payment', 'closure')
        -- index range: at most 30 days before the end, a day either side for the workspace time zone
        and i.service_end_on between (p_now at time zone 'UTC')::date - 1 and (p_now at time zone 'UTC')::date + 31
      group by c.id, i.service_end_on
      union all
      select c.id, c.requested_service_end_on, c.requested_service_start_on, null, 0
      from cases c
      where c.requested_service_end_on between (p_now at time zone 'UTC')::date - 1 and (p_now at time zone 'UTC')::date + 31
        and c.stage in ('booking', 'deployment', 'completion', 'payment', 'closure')
        and not exists (select 1 from case_items i where i.case_id = c.id and i.service_end_on is not null
                          and not i.excluded and not is_product_category(i.category))
    ), d as (
      select e.*, c.workspace_id, c.case_no, c.coordinator_id, c.owner_id, c.patient_id,
             coalesce(c.decision_maker_mobile, c.caller_mobile, p.mobile) as number,
             coalesce(w.timezone, 'Asia/Kolkata') as tz,
             (p_now at time zone coalesce(w.timezone, 'Asia/Kolkata'))::date as today,
             greatest(e.end_on - renewal_call_days(c.workspace_id), coalesce(e.start_on, e.end_on - renewal_call_days(c.workspace_id))) as call_on
      from ends e
      join cases c on c.id = e.case_id
      join workspaces w on w.id = c.workspace_id
      left join patients p on p.id = c.patient_id
    )
    select * from d
    where d.today between d.call_on and d.end_on
      and not exists (select 1 from service_renewal_calls r where r.case_id = d.case_id and r.end_on = d.end_on)
    order by d.end_on, d.case_no
  loop
    -- claim first, so a parallel run never makes the same call twice
    insert into service_renewal_calls(workspace_id, case_id, end_on, call_on)
    values (g.workspace_id, g.case_id, g.end_on, g.call_on)
    on conflict (case_id, end_on) do nothing;
    continue when not found;

    v_date := to_char(g.end_on, 'DD Mon YYYY');
    v_when := case g.end_on - g.today when 0 then 'today' when 1 then 'tomorrow' else 'in ' || (g.end_on - g.today) || ' days' end;
    v_to := coalesce(g.coordinator_id, g.owner_id);

    if g.number is null then
      perform log_interaction(g.case_id, 'system', 'internal',
        'Renewal call not scheduled · no mobile number on the case · service ends ' || v_when || ' (' || v_date || ')', null);
    else
      insert into callbacks(workspace_id, number, patient_id, reason, due_at, assigned_to, notes)
      values (g.workspace_id, g.number, g.patient_id, 'renewal', ((g.today + 1)::timestamp at time zone g.tz), v_to,
              'Service renewal · ' || g.case_no || ' · service ends ' || v_when || ' (' || v_date
                || '). Ask the family whether to continue, then update the service period on the case.')
      returning id into v_cb;
      update service_renewal_calls set callback_id = v_cb where case_id = g.case_id and end_on = g.end_on;
      perform log_interaction(g.case_id, 'system', 'internal',
        'Renewal call scheduled · ' || coalesce(g.names || ' ', 'service ')
          || case when g.n_names > 1 then 'end ' else 'ends ' end || v_when || ' (' || v_date || ')', null);
    end if;
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;
revoke all on function service_renewal_scan(timestamptz) from public, caredesk_app;

-- ---------- 5. cron_minute(boolean, boolean): same steps as 20261028150000, plus the renewal scan (working hours) ----------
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
  -- calls still ringing after 2 minutes (no end event came): closed, so they never block an agent or show as ringing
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
  return v_out || jsonb_build_object('claims', coalesce(v_out -> 'claims', '[]'::jsonb), 'errors', v_err);
end $$;
revoke all on function public.cron_minute(boolean,boolean) from public;

select public.track_changes();
