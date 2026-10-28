-- CareDesk CRM: service ending reminders
-- A time-based service on a case (a line with a service period, 20261028120000) reminds the case's Care Coordinator
-- before its inclusive end date (service_end_on), so an extension or the closure is planned with the family in time:
-- a row in notifications (bell, toast, device notification, the popup in Shell.jsx) and a timeline entry.
-- Products (equipment, beds, consumables) run for a fixed duration and are never reminded about.
-- Lead days: workspaces.settings.service_end_alert_days (default [3, 1, 0]); each line is reminded once per lead and
-- end date, during working hours only (patient_followup_hours), from the existing cron_minute statement.
-- cases.service_completed_at is not used: it is set once every field assignment is done (for example the setup visit)
-- while a 30-day nursing period is still running.

-- =====================================================================
-- 1. Services vs products
-- =====================================================================
create or replace function is_product_category(p_category text) returns boolean
language sql immutable as $$
  select coalesce(p_category in ('equipment', 'beds', 'consumables'), false)
$$;
grant execute on function is_product_category(text) to caredesk_app;

-- lead days for a workspace: whole days 0 to 30 from settings, else [3, 1, 0]
create or replace function service_end_leads(p_ws uuid) returns int[]
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select array_agg(distinct (e #>> '{}')::numeric::int)
       from workspaces w, jsonb_array_elements(case when jsonb_typeof(w.settings -> 'service_end_alert_days') = 'array'
                                                    then w.settings -> 'service_end_alert_days' else '[]'::jsonb end) e
      where w.id = p_ws and jsonb_typeof(e) = 'number'
        and (e #>> '{}')::numeric = trunc((e #>> '{}')::numeric)
        and (e #>> '{}')::numeric between 0 and 30),
    array[3, 1, 0])
$$;
revoke all on function service_end_leads(uuid) from public, caredesk_app;

-- =====================================================================
-- 2. Reminders sent (one per line, end date and lead)
-- =====================================================================
create table if not exists service_end_reminders (
  id              uuid primary key default gen_random_uuid(),
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  case_id         uuid not null references cases(id) on delete cascade,
  case_item_id    uuid not null references case_items(id) on delete cascade,
  end_on          date not null,
  lead_days       int not null,
  notification_id uuid references notifications(id) on delete set null,
  sent_at         timestamptz not null default now(),
  unique (case_item_id, end_on, lead_days)
);
create index if not exists service_end_reminders_case on service_end_reminders(case_id);

alter table service_end_reminders enable row level security;
drop policy if exists service_end_reminders_read on service_end_reminders;
create policy service_end_reminders_read on service_end_reminders for select using (
  workspace_id = me_ws() and has_role('supervisor', 'coordinator') and can_see_case(case_id));
grant select on service_end_reminders to caredesk_app;

create index if not exists case_items_service_end on case_items(service_end_on) where service_end_on is not null and not excluded;

-- =====================================================================
-- 3. The scan (system only, run by cron_minute)
-- =====================================================================
create or replace function service_end_scan(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path = public as $$
declare g record; v_to uuid; v_note uuid; v_items uuid[]; v_n int := 0; v_count int; v_when text; v_date text;
begin
  if not is_service() then raise exception 'System only'; end if;
  for g in
    with t as (
      select i.id as item_id, i.service_name, i.service_end_on as end_on, c.id as case_id, c.workspace_id, c.case_no,
             c.coordinator_id, c.owner_id,
             i.service_end_on - (p_now at time zone coalesce(w.timezone, 'Asia/Kolkata'))::date as days_left,
             service_end_leads(c.workspace_id) as leads
      from case_items i
      join cases c on c.id = i.case_id
      join workspaces w on w.id = c.workspace_id
      where i.service_end_on is not null and not i.excluded and not is_product_category(i.category)
        and c.stage not in ('enquiry', 'pricing', 'closed', 'cancelled')
        -- index range: at most 30 lead days, a day either side for the workspace time zone
        and i.service_end_on between (p_now at time zone 'UTC')::date - 1 and (p_now at time zone 'UTC')::date + 31
    ), d as (
      select t.*, (select min(l) from unnest(t.leads) l where t.days_left <= l) as lead_days
      from t where t.days_left >= 0
    )
    select d.case_id, d.workspace_id, d.case_no, d.coordinator_id, d.owner_id, d.end_on, d.lead_days, d.days_left,
           array_agg(d.item_id order by d.service_name, d.item_id) as items,
           array_agg(d.service_name order by d.service_name, d.item_id) as names
    from d
    where d.lead_days is not null
      and not exists (select 1 from service_end_reminders r
                      where r.case_item_id = d.item_id and r.end_on = d.end_on and r.lead_days = d.lead_days)
    group by d.case_id, d.workspace_id, d.case_no, d.coordinator_id, d.owner_id, d.end_on, d.lead_days, d.days_left
    order by d.end_on, d.case_no
  loop
    -- claim the lines first, so a parallel run never sends the same reminder twice
    with ins as (
      insert into service_end_reminders(workspace_id, case_id, case_item_id, end_on, lead_days)
      select g.workspace_id, g.case_id, x, g.end_on, g.lead_days from unnest(g.items) x
      on conflict (case_item_id, end_on, lead_days) do nothing
      returning case_item_id)
    select array_agg(case_item_id) into v_items from ins;
    continue when v_items is null;

    v_count := cardinality(v_items);
    v_when := case g.days_left when 0 then 'today' when 1 then 'tomorrow' else 'in ' || g.days_left || ' days' end;
    v_date := to_char(g.end_on, 'DD Mon YYYY');
    v_to := coalesce(g.coordinator_id, g.owner_id);

    -- no patient or service name: the title and body are shown as device notifications (locked or shared screens)
    insert into notifications(workspace_id, user_id, role, kind, title, body, link)
    values (g.workspace_id, v_to, case when v_to is null then 'supervisor'::app_role end, 'service_ending',
            'Service ending · ' || g.case_no,
            v_count || case when v_count = 1 then ' service ends ' else ' services end ' end || v_when || ' (' || v_date
              || '). Plan an extension or closure with the family.',
            '/cases/' || g.case_id)
    returning id into v_note;

    update service_end_reminders set notification_id = v_note
    where case_item_id = any(v_items) and end_on = g.end_on and lead_days = g.lead_days;

    perform log_interaction(g.case_id, 'system', 'internal',
      'Service ending reminder · '
        || (select string_agg(n, ', ' order by o) from unnest(g.names, g.items) with ordinality u(n, i, o) where i = any(v_items))
        || case when v_count = 1 then ' ends ' else ' end ' end || v_when || ' (' || v_date || ')', null);
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;
revoke all on function service_end_scan(timestamptz) from public, caredesk_app;

-- =====================================================================
-- 4. cron_minute(boolean, boolean): same steps as 20261026190100, plus the service ending scan (working hours)
-- =====================================================================
create or replace function public.cron_minute(p_autodial boolean, p_feedback_email boolean) returns jsonb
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
  return v_out || jsonb_build_object('claims', coalesce(v_out -> 'claims', '[]'::jsonb), 'errors', v_err);
end $$;
revoke all on function public.cron_minute(boolean,boolean) from public;

select public.track_changes();
