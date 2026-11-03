-- Migration: 20261103110000_confidential_margin_hierarchy.sql
-- Enables confidential margins on the activated cases dashboard to be viewed by:
-- 1. Respective staff who made the entry (created_by or owner_id)
-- 2. Their senior (coordinator)
-- 3. Their senior (manager: supervisor, administrator, admin)
-- While strictly preserving commercial confidentiality for Hinduja management (client_manager, client_clinical) and providers.

-- Function to check if a user can see confidential margin for a specific case
create or replace function can_see_case_margin(p_case uuid, p_user uuid default app_uid())
returns boolean
language plpgsql stable security definer set search_path = public as $$
declare
  v_role text;
  v_created_by uuid;
  v_owner_id uuid;
  v_coord_id uuid;
  v_ws uuid;
begin
  if p_user is null then return false; end if;

  select role::text, workspace_id into v_role, v_ws
  from profiles where id = p_user and active;

  if v_role is null then return false; end if;

  -- 1. Senior Manager (supervisor, administrator, admin): full workspace margin visibility
  if v_role in ('supervisor', 'administrator', 'admin') then
    return exists (select 1 from cases where id = p_case and workspace_id = v_ws);
  end if;

  -- Disallow non-SecondMedic or clinical QA roles immediately
  if v_role in ('client_manager', 'client_clinical', 'provider', 'medical_desk', 'ward_doctor') then
    return false;
  end if;

  select created_by, owner_id, coordinator_id into v_created_by, v_owner_id, v_coord_id
  from cases where id = p_case and workspace_id = v_ws;

  if not found then return false; end if;

  -- 2. Respective staff who made entry (created_by or owner_id)
  if p_user in (v_created_by, v_owner_id) then
    return true;
  end if;

  -- 3. Senior (Coordinator)
  if v_role = 'coordinator' then
    -- Assigned coordinator for the case
    if p_user in (v_coord_id, v_owner_id) then
      return true;
    end if;
    -- Staff who entered reports to this coordinator
    if v_created_by is not null and exists (
      select 1 from my_team(p_user) t where t.staff_id = v_created_by
    ) then
      return true;
    end if;
    if v_owner_id is not null and exists (
      select 1 from my_team(p_user) t where t.staff_id = v_owner_id
    ) then
      return true;
    end if;
    -- Unassigned reporting intake fallback
    if v_created_by is not null and not exists (
      select 1 from staff_reporting where staff_id = v_created_by and effective_to is null
    ) then
      return true;
    end if;
  end if;

  -- 4. Senior in management chain via staff_reporting
  if exists (
    select 1 from my_team(p_user) t
    where t.staff_id in (v_created_by, v_owner_id)
  ) then
    return true;
  end if;

  return false;
end $$;
grant execute on function can_see_case_margin(uuid, uuid) to caredesk_app;

-- Drop old overload signatures of activated_cases_dashboard to avoid ambiguous function call error
drop function if exists activated_cases_dashboard(timestamptz, timestamptz, text);
drop function if exists activated_cases_dashboard(timestamptz, timestamptz, text, text);

-- Update activated_cases_dashboard RPC to support p_period_label and hierarchy-aware margin filtering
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
  v_res jsonb;
begin
  if not (has_role('coordinator','supervisor','administrator','client_manager','client_clinical','admin','agent','telecaller','field_staff','nurse','doctor','physiotherapist')) then
    raise exception 'Not allowed for your role';
  end if;

  select coalesce(timezone, 'Asia/Kolkata') into v_tz from workspaces where id = v_ws;
  v_can_margin := has_role('coordinator','supervisor','administrator','admin')
               or exists (
                 select 1 from cases c
                 where c.workspace_id = v_ws and can_see_case_margin(c.id, app_uid())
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
      can_see_case_margin(f.id, app_uid()) as allowed,
      case when can_see_case_margin(f.id, app_uid()) then
        coalesce((select sum(ml.margin) filter (where ml.cost_status = 'ok') from margin_lines(f.id) ml where ml.included), 0)
      else null end as case_margin,
      case when can_see_case_margin(f.id, app_uid()) then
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
