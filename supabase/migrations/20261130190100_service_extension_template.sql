-- Migration: 20261130190100_service_extension_template.sql
-- Point 15: the 2-day WhatsApp step must actually be sent through services/authkey.ts.
--   The minute cron (cloudflare/src/services/cron.ts) reads service_extension_reminders with
--   status='claimed' and step='whatsapp', sends the approved template, then marks it 'sent'.
--   The previous service_renewal_scan marked the step 'sent' itself, so the cron never picked it
--   up and no message was ever delivered. STEP A now leaves the claimed row for the cron.
-- Also seeds the 'service_extension' template text per workspace so it can be registered in
--   AuthKey (admin sets the Provider template name, then approves it; free text is never sent).

-- 1. Seed the service_extension WhatsApp template (draft) in every workspace that lacks it.
insert into templates (workspace_id, kind, code, title, body, status)
select w.id, 'whatsapp', 'service_extension',
       'Service extension reminder',
       'Your home care service is ending soon. Reply to this message to continue or extend your care plan.',
       'draft'
from workspaces w
where not exists (
  select 1 from templates t where t.workspace_id = w.id and t.code = 'service_extension'
);

-- 2. service_renewal_scan: two steps (WhatsApp 2 days before, call 1 day before), each recorded
--    once per (case, end_on). The WhatsApp step is left 'claimed' for the cron to send.
create or replace function renewal_whatsapp_days(p_ws uuid) returns int
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select (w.settings ->> 'renewal_whatsapp_days_before')::numeric::int from workspaces w
      where w.id = p_ws and jsonb_typeof(w.settings -> 'renewal_whatsapp_days_before') = 'number'
        and (w.settings ->> 'renewal_whatsapp_days_before')::numeric = trunc((w.settings ->> 'renewal_whatsapp_days_before')::numeric)
        and (w.settings ->> 'renewal_whatsapp_days_before')::numeric between 0 and 30),
    2)
$$;
revoke all on function renewal_whatsapp_days(uuid) from public, caredesk_app;

create or replace function renewal_call_days(p_ws uuid) returns int
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select (w.settings ->> 'renewal_call_days_before')::numeric::int from workspaces w
      where w.id = p_ws and jsonb_typeof(w.settings -> 'renewal_call_days_before') = 'number'
        and (w.settings ->> 'renewal_call_days_before')::numeric = trunc((w.settings ->> 'renewal_call_days_before')::numeric)
        and (w.settings ->> 'renewal_call_days_before')::numeric between 0 and 30),
    1)
$$;
revoke all on function renewal_call_days(uuid) from public, caredesk_app;

create or replace function service_renewal_scan(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path = public as $$
declare
  g record;
  v_cb uuid;
  v_n int := 0;
  v_date text;
  v_when text;
  v_call_days int;
  v_today date;
begin
  if not is_service() then raise exception 'System only'; end if;

  -- STEP A: WhatsApp reminder (renewal_whatsapp_days before the end, default 2).
  -- The row is claimed here and left 'claimed' so the minute cron sends the approved template.
  for g in
    with ends as (
      select c.id as case_id, i.service_end_on as end_on, min(i.service_start_on) as start_on,
             string_agg(distinct i.service_name, ', ') as names, count(distinct i.service_name) as n_names
      from case_items i
      join cases c on c.id = i.case_id
      where i.service_end_on is not null and not i.excluded and not is_product_category(i.category)
        and c.stage in ('booking', 'deployment', 'completion', 'payment', 'closure')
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
      select e.*, c.workspace_id, c.case_no, c.investigator_id, c.owner_id, c.patient_id,
             coalesce(c.decision_maker_mobile, c.caller_mobile, p.mobile) as number,
             coalesce(w.timezone, 'Asia/Kolkata') as tz,
             (p_now at time zone coalesce(w.timezone, 'Asia/Kolkata'))::date as today,
             greatest(e.end_on - renewal_whatsapp_days(c.workspace_id), coalesce(e.start_on, e.end_on - renewal_whatsapp_days(c.workspace_id))) as wa_on
      from ends e
      join cases c on c.id = e.case_id
      join workspaces w on w.id = c.workspace_id
      left join patients p on p.id = c.patient_id
    )
    select * from d
    where d.today >= d.wa_on and d.today <= d.end_on
      and not exists (select 1 from service_extension_reminders r where r.case_id = d.case_id and r.end_on = d.end_on and r.step = 'whatsapp')
    order by d.end_on, d.case_no
  loop
    v_today := (p_now at time zone g.tz)::date;
    v_date := to_char(g.end_on, 'DD Mon YYYY');
    v_when := case g.end_on - v_today when 0 then 'today' when 1 then 'tomorrow' else 'in ' || (g.end_on - v_today) || ' days' end;

    insert into service_extension_reminders(workspace_id, case_id, end_on, step, status)
    values (g.workspace_id, g.case_id, g.end_on, 'whatsapp', 'claimed')
    on conflict (case_id, end_on, step) do nothing;
    continue when not found;

    if g.number is null then
      update service_extension_reminders set status = 'no_number', error = 'No mobile number on case'
      where case_id = g.case_id and end_on = g.end_on and step = 'whatsapp';
      insert into service_renewal_calls(workspace_id, case_id, end_on, call_on, callback_id)
      values (g.workspace_id, g.case_id, g.end_on, g.end_on - renewal_call_days(g.workspace_id), null)
      on conflict (case_id, end_on) do nothing;
      perform log_interaction(g.case_id, 'system', 'internal',
        'Renewal WhatsApp not sent · no mobile number · service ends ' || v_when || ' (' || v_date || ')', null);
    else
      -- leave status 'claimed': the minute cron sends the approved 'service_extension' template and marks it 'sent'
      perform log_interaction(g.case_id, 'system', 'internal',
        'Renewal WhatsApp queued · ' || coalesce(g.names || ' ', 'service ')
        || 'ends ' || v_when || ' (' || v_date || ')', null);
    end if;
    v_n := v_n + 1;
  end loop;

  -- STEP B: renewal call (renewal_call_days before the end, default 1) queued for the auto-dialer.
  for g in
    with ends as (
      select c.id as case_id, i.service_end_on as end_on, min(i.service_start_on) as start_on,
             string_agg(distinct i.service_name, ', ') as names, count(distinct i.service_name) as n_names
      from case_items i
      join cases c on c.id = i.case_id
      where i.service_end_on is not null and not i.excluded and not is_product_category(i.category)
        and c.stage in ('booking', 'deployment', 'completion', 'payment', 'closure')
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
      select e.*, c.workspace_id, c.case_no, c.investigator_id, c.owner_id, c.patient_id,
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
    where d.today >= d.call_on and d.today <= d.end_on
      and not exists (select 1 from service_extension_reminders r where r.case_id = d.case_id and r.end_on = d.end_on and r.step = 'call')
    order by d.end_on, d.case_no
  loop
    v_call_days := renewal_call_days(g.workspace_id);
    v_today := (p_now at time zone g.tz)::date;
    v_date := to_char(g.end_on, 'DD Mon YYYY');
    v_when := case g.end_on - v_today when 0 then 'today' when 1 then 'tomorrow' else 'in ' || (g.end_on - v_today) || ' days' end;

    insert into service_extension_reminders(workspace_id, case_id, end_on, step, status)
    values (g.workspace_id, g.case_id, g.end_on, 'call', 'claimed')
    on conflict (case_id, end_on, step) do nothing;
    continue when not found;

    if g.number is null then
      update service_extension_reminders set status = 'no_number', error = 'No mobile number on case'
      where case_id = g.case_id and end_on = g.end_on and step = 'call';
      perform log_interaction(g.case_id, 'system', 'internal',
        'Renewal call not scheduled · no mobile number · service ends ' || v_when || ' (' || v_date || ')', null);
    else
      v_cb := coalesce(g.investigator_id, g.owner_id);
      insert into callbacks(workspace_id, number, patient_id, reason, due_at, assigned_to, notes)
      values (g.workspace_id, g.number, g.patient_id, 'renewal', ((v_today + 1)::timestamp at time zone g.tz), v_cb,
              'Service renewal · ' || g.case_no || ' · service ends ' || v_when || ' (' || v_date
                || '). Ask the family whether to continue, then update the service period on the case.')
      returning id into v_cb;
      insert into service_renewal_calls(workspace_id, case_id, end_on, call_on, callback_id)
      values (g.workspace_id, g.case_id, g.end_on, g.call_on, v_cb)
      on conflict (case_id, end_on) do update set callback_id = v_cb;
      update service_extension_reminders set status = 'callback_queued', callback_id = v_cb
      where case_id = g.case_id and end_on = g.end_on and step = 'call';
      perform log_interaction(g.case_id, 'system', 'internal',
        'Renewal call scheduled · ' || coalesce(g.names || ' ', 'service ')
          || case when g.n_names > 1 then 'end ' else 'ends ' end || v_when || ' (' || v_date || ')', null);
    end if;
    v_n := v_n + 1;
  end loop;

  return v_n;
end $$;
revoke all on function service_renewal_scan(timestamptz) from public, caredesk_app;

select public.track_changes();