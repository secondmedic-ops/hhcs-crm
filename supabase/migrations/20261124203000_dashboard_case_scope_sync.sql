-- Dashboard case scope sync
-- Ensures dashboard_kpis and activated_cases_dashboard use the exact same scope:
-- senior roles see all cases; non-senior roles see cases they created, own, or coordinate.

-- Helper function: is_my_case
create or replace function is_my_case(c cases) returns boolean
language sql stable security definer set search_path = public as $$
  select has_role('supervisor','administrator','client_manager','client_clinical','admin','medical_desk')
      or c.created_by = app_uid()
      or c.owner_id = app_uid()
      or c.coordinator_id = app_uid();
$$;
grant execute on function is_my_case(cases) to caredesk_app;

-- ---------- dashboard_kpis ----------
create or replace function dashboard_kpis(p_from timestamptz, p_to timestamptz) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  r jsonb;
  v_uid uuid := app_uid();
  is_senior boolean := has_role('supervisor','administrator','client_manager','client_clinical','admin','medical_desk');
begin
  if me_role() in ('field_staff','admin') then raise exception 'Not allowed'; end if;
  select jsonb_build_object(
    'calls', (select jsonb_build_object(
        'total', count(*),
        'inbound', count(*) filter (where direction='inbound'),
        'outbound', count(*) filter (where direction='outbound'),
        'answered', count(*) filter (where status in ('answered','completed')),
        'missed', count(*) filter (where status = 'missed'),
        'abandoned', count(*) filter (where status = 'abandoned'),
        'answered_30s', count(*) filter (where status in ('answered','completed') and coalesce(ring_seconds,0) <= 30),
        'avg_ring', round(avg(ring_seconds) filter (where status in ('answered','completed')))::int,
        'avg_talk', round(avg(talk_seconds) filter (where talk_seconds > 0))::int)
      from public.v_call_metrics where workspace_id = v_ws and started_at between p_from and p_to),
    'callbacks_pending', (select count(*) from callbacks where workspace_id = v_ws and status in ('pending','in_progress')),
    'callbacks_overdue', (select count(*) from callbacks where workspace_id = v_ws and status in ('pending','in_progress') and due_at < now()),
    'funnel', (select jsonb_build_object(
        'enquiries', count(*),
        'quoted', count(*) filter (where quote_sent_at is not null),
        'booked', count(*) filter (where booking_confirmed_at is not null),
        'completed', count(*) filter (where service_completed_at is not null),
        'closed', count(*) filter (where stage = 'closed'),
        'cancelled', count(*) filter (where stage = 'cancelled'))
      from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or coordinator_id = v_uid) and created_at between p_from and p_to),
    'bookings', (select count(*) from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or coordinator_id = v_uid) and booking_confirmed_at between p_from and p_to),
    'stages', (select coalesce(jsonb_object_agg(stage, n), '{}'::jsonb) from (
        select stage, count(*) as n from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or coordinator_id = v_uid) and stage not in ('closed','cancelled') group by stage) s),
    'in_progress', (select count(*) from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or coordinator_id = v_uid) and stage in ('deployment','completion')),
    'delayed', (select count(*) from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or coordinator_id = v_uid) and stage not in ('closed','cancelled') and sla_state = 'breached'),
    'at_risk', (select count(*) from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or coordinator_id = v_uid) and stage not in ('closed','cancelled') and sla_state = 'at_risk'),
    'sla', (select jsonb_build_object(
        'total', count(*),
        'met', count(*) filter (where status = 'met'),
        'breached', count(*) filter (where status = 'breached'),
        'pct', case when count(*) filter (where status in ('met','breached')) = 0 then null
               else round(100.0 * count(*) filter (where status = 'met') / count(*) filter (where status in ('met','breached')), 1) end)
      from sla_timers where workspace_id = v_ws and started_at between p_from and p_to),
    'sla_by_policy', (select coalesce(jsonb_agg(x), '[]'::jsonb) from (
        select p.key, p.label, p.target_minutes,
          count(t.*) filter (where t.status = 'met') as met, count(t.*) filter (where t.status = 'breached') as breached,
          count(t.*) filter (where t.status = 'running') as running,
          round(avg(extract(epoch from (t.met_at - t.started_at))/60) filter (where t.met_at is not null)::numeric, 1) as avg_minutes
        from sla_policies p left join sla_timers t on t.workspace_id = p.workspace_id and t.policy_key = p.key and t.started_at between p_from and p_to
        where p.workspace_id = v_ws group by p.key, p.label, p.target_minutes order by p.target_minutes) x),
    'commercial', (select jsonb_build_object(
        'booking_value', coalesce(sum(total) filter (where booking_confirmed_at between p_from and p_to), 0),
        'completed_revenue', coalesce(sum(total) filter (where service_completed_at between p_from and p_to), 0),
        'outstanding', coalesce(sum(greatest(total - amount_collected, 0)) filter (where service_completed_at is not null and stage <> 'cancelled' and payment_status not in ('waived')), 0))
      from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or coordinator_id = v_uid)),
    'collections', (select coalesce(sum(amount),0) from payments where workspace_id = v_ws and collected_at between p_from and p_to),
    'unreconciled', (select count(*) from payments where workspace_id = v_ws and not reconciled),
    'complaints_open', (select count(*) from complaints where workspace_id = v_ws and status in ('open','acknowledged')),
    'complaints_new', (select count(*) from complaints where workspace_id = v_ws and opened_at between p_from and p_to),
    'escalations_open', (select jsonb_build_object(
        'clinical', count(*) filter (where type in ('clinical','emergency')),
        'operational', count(*) filter (where type not in ('clinical','emergency')),
        'total', count(*))
      from escalations where workspace_id = v_ws and status <> 'resolved'),
    'approvals_pending', (select count(*) from approvals where workspace_id = v_ws and status = 'pending'),
    'by_zone', (select coalesce(jsonb_agg(x), '[]'::jsonb) from (
        select coalesce(z.name, 'Unmapped') as zone, count(*) as cases, count(*) filter (where c.booking_confirmed_at is not null) as booked,
               count(*) filter (where c.sla_state = 'breached') as breached, coalesce(sum(c.total),0) as value
        from cases c left join zones z on z.id = c.zone_id
        where c.workspace_id = v_ws and (is_senior or c.created_by = v_uid or c.owner_id = v_uid or c.coordinator_id = v_uid) and c.created_at between p_from and p_to group by 1 order by 2 desc) x),
    'by_service', (select coalesce(jsonb_agg(x), '[]'::jsonb) from (
        select i.category, count(*) as items, coalesce(sum(i.line_total),0) as value
        from case_items i join cases c on c.id = i.case_id
        where c.workspace_id = v_ws and (is_senior or c.created_by = v_uid or c.owner_id = v_uid or c.coordinator_id = v_uid) and c.created_at between p_from and p_to group by 1 order by 3 desc) x),
    'by_channel', (select coalesce(jsonb_object_agg(source_channel, n), '{}'::jsonb) from (
        select source_channel, count(*) as n from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or coordinator_id = v_uid) and created_at between p_from and p_to group by 1) x),
    'hourly', (select coalesce(jsonb_agg(x order by x.h), '[]'::jsonb) from (
        select extract(hour from started_at at time zone 'Asia/Kolkata')::int as h, count(*) as calls,
               count(*) filter (where status in ('missed','abandoned')) as missed
        from calls where workspace_id = v_ws and started_at between p_from and p_to group by 1) x),
    'generated_at', now()
  ) into r;
  return r;
end $$;

grant execute on function dashboard_kpis(timestamptz, timestamptz) to caredesk_app;

-- ---------- activated_cases_dashboard ----------
create or replace function activated_cases_dashboard(
  p_from timestamptz default null,
  p_to timestamptz default null,
  p_range text default null,
  p_period_label text default null
) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  v_tz text;
  v_from timestamptz;
  v_to timestamptz;
  v_can_margin boolean;
  v_uid uuid := app_uid();
  v_is_senior boolean := has_role('supervisor','administrator','client_manager','client_clinical','admin','medical_desk');
  v_res jsonb;
begin
  if not (has_role('coordinator','supervisor','administrator','client_manager','client_clinical','admin','agent','telecaller','field_staff','nurse','doctor','physiotherapist')) then
    raise exception 'Not allowed for your role';
  end if;

  select coalesce(timezone, 'Asia/Kolkata') into v_tz from workspaces where id = v_ws;
  v_can_margin := has_role('coordinator','supervisor','administrator','admin')
               or exists (
                 select 1 from cases c
                 where c.workspace_id = v_ws and can_see_case_margin(c.id, v_uid)
               );

  -- Resolve time bounds
  if p_from is not null and p_to is not null then
    v_from := p_from;
    v_to := p_to;
  elsif p_range = 'week' then
    v_from := date_trunc('week', now() at time zone v_tz) at time zone v_tz;
    v_to := now();
  elsif p_range = 'last_month' then
    v_from := (date_trunc('month', now() at time zone v_tz) - interval '1 month') at time zone v_tz;
    v_to := (date_trunc('month', now() at time zone v_tz) - interval '1 second') at time zone v_tz;
  else
    v_from := coalesce(p_from, date_trunc('month', now() at time zone v_tz) at time zone v_tz);
    v_to := coalesce(p_to, now());
  end if;

  with activated as (
    select
      c.id,
      c.case_no,
      c.stage,
      c.journey_state,
      c.total,
      c.subtotal,
      c.discount_amount,
      c.service_completed_at,
      c.created_at,
      c.branch,
      c.hospital_name,
      c.hospital_building,
      c.hospital_floor,
      c.hospital_block,
      c.hospital_ward,
      c.hospital_bed,
      c.hospital_room,
      c.treating_doctor,
      pt.full_name as patient_name,
      case when has_role('agent') then mask_mobile(pt.mobile) else pt.mobile end as patient_mobile,
      case_activation_time(c.id) as activated_at,
      case
        when c.stage in ('closed', 'cancelled') or (c.service_completed_at is not null and c.service_completed_at <= now())
          then 'ended'
        else 'running'
      end as status_category
    from cases c
    join patients pt on pt.id = c.patient_id
    where c.workspace_id = v_ws
      and can_see_case(c.id)
      and (v_is_senior or c.created_by = v_uid or c.owner_id = v_uid or c.coordinator_id = v_uid)
  ),
  filtered as (
    select * from activated
    where activated_at is not null
      and activated_at >= v_from
      and activated_at <= v_to
  ),
  case_margins_calc as (
    select
      f.id as case_id,
      can_see_case_margin(f.id, v_uid) as allowed,
      case when can_see_case_margin(f.id, v_uid) then
        coalesce((select sum(ml.margin) filter (where ml.cost_status = 'ok') from margin_lines(f.id) ml where ml.included), 0)
      else null end as case_margin,
      case when can_see_case_margin(f.id, v_uid) then
        coalesce((select sum(ml.net_selling) filter (where ml.cost_status = 'ok') from margin_lines(f.id) ml where ml.included), 0)
      else null end as costed_net
    from filtered f
  ),
  totals as (
    select
      count(*)::int as total_activated,
      count(*) filter (where status_category = 'running')::int as running_cases,
      count(*) filter (where status_category = 'ended')::int as ended_cases,
      coalesce(sum(f.total), 0)::numeric as total_revenue,
      case when v_can_margin then coalesce(sum(cm.case_margin) filter (where cm.allowed), 0)::numeric else null end as total_margin,
      case when v_can_margin then
        case when coalesce(sum(cm.costed_net) filter (where cm.allowed), 0) > 0
          then round(coalesce(sum(cm.case_margin) filter (where cm.allowed), 0) * 100 / sum(cm.costed_net) filter (where cm.allowed), 2)
          else 0 end
      else null end as margin_pct
    from filtered f
    left join case_margins_calc cm on cm.case_id = f.id
  ),
  case_list as (
    select
      f.id,
      f.case_no,
      f.patient_name,
      f.patient_mobile,
      f.branch,
      f.hospital_name,
      f.hospital_building,
      f.hospital_floor,
      f.hospital_block,
      f.hospital_ward,
      f.hospital_room,
      f.hospital_bed,
      f.treating_doctor,
      f.stage,
      f.journey_state,
      f.status_category,
      f.activated_at,
      f.service_completed_at,
      f.total as selling_total,
      cm.case_margin as margin,
      cm.allowed as can_see_margin,
      (select string_agg(
        i.service_name || coalesce(' (' || i.shift || ')', '') || coalesce(' x' || i.staff_count, '') || coalesce(' [' || i.period_days || 'd]', ''),
        ', ' order by i.created_at
      ) from case_items i where i.case_id = f.id and not i.excluded) as services_summary
    from filtered f
    left join case_margins_calc cm on cm.case_id = f.id
    order by f.activated_at desc
    limit 200
  )
  select jsonb_build_object(
    'from', v_from,
    'to', v_to,
    'timezone', v_tz,
    'can_see_margin', v_can_margin,
    'summary', (select to_jsonb(t.*) from totals t) || jsonb_build_object('can_see_margin', v_can_margin),
    'cases', coalesce((select jsonb_agg(to_jsonb(cl.*)) from case_list cl), '[]'::jsonb)
  ) into v_res;

  return v_res;
end $$;

grant execute on function activated_cases_dashboard(timestamptz, timestamptz, text, text) to caredesk_app;
