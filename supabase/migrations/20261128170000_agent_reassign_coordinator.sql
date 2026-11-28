-- Migration: 20261128170000_agent_reassign_coordinator.sql
-- Agent can reassign case to a coordinator with audit log, hand-off history, and coordinator directory.

create table if not exists case_handoffs (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  case_id      uuid not null references cases(id) on delete cascade,
  kind         text not null check (kind in ('coordinator_changed', 'review_done', 'sent_back', 'extra_round')),
  from_user    uuid references profiles(id),
  to_user      uuid references profiles(id),
  note         text,
  at           timestamptz not null default clock_timestamp()
);

create index if not exists idx_case_handoffs_case on case_handoffs(workspace_id, case_id);

alter table case_handoffs enable row level security;

drop policy if exists case_handoffs_policy on case_handoffs;
create policy case_handoffs_policy on case_handoffs for all using (
  workspace_id = me_ws() and can_see_case(case_id) and not has_role('provider')
) with check (
  workspace_id = me_ws() and can_see_case(case_id) and not has_role('provider')
);

grant select, insert, update, delete on case_handoffs to caredesk_app;

create or replace view v_case_handoffs as
select
  h.*,
  fu.full_name as from_name,
  tu.full_name as to_name
from case_handoffs h
left join profiles fu on fu.id = h.from_user
left join profiles tu on tu.id = h.to_user;

grant select on v_case_handoffs to caredesk_app;

select public.track_changes();

-- coordinator_directory(): read-only, active coordinators in my workspace
create or replace function coordinator_directory() returns table (
  id uuid,
  name text,
  area text,
  city text,
  locations text,
  open_cases bigint
)
language plpgsql security definer set search_path = public as $$
begin
  if not (is_ops() or has_role('agent', 'coordinator', 'supervisor', 'admin', 'administrator', 'medical_desk', 'client_manager', 'client_clinical')) then
    raise exception 'Not allowed for your role';
  end if;
  return query
  select
    p.id,
    p.full_name as name,
    p.area,
    coalesce(string_agg(distinct hl.branch, ', '), '') as city,
    coalesce(string_agg(distinct hl.branch || ' - ' || hl.building, ', '), '') as locations,
    (select count(*) from cases x where x.coordinator_id = p.id and x.stage not in ('closed','cancelled')) as open_cases
  from profiles p
  left join hospital_locations hl on hl.coordinator_id = p.id and hl.workspace_id = p.workspace_id and hl.active
  where p.workspace_id = me_ws()
    and p.active
    and p.role = 'coordinator'
  group by p.id, p.full_name, p.area
  order by p.full_name;
end $$;

grant execute on function coordinator_directory() to caredesk_app;
revoke execute on function coordinator_directory() from public;

-- agent_reassign_coordinator(p_case, p_coordinator, p_reason)
create or replace function agent_reassign_coordinator(p_case uuid, p_coordinator uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_old_coord uuid;
  v_new_coord_name text;
begin
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  if not (has_role('admin', 'administrator', 'supervisor') or c.intake_agent_id = app_uid() or c.owner_id = app_uid() or c.coordinator_id = app_uid()) then
    raise exception 'Only intake agent, case owner, coordinator, supervisor or admin can reassign coordinator';
  end if;

  if c.stage not in ('enquiry', 'pricing') then
    raise exception 'Coordinator can only be reassigned while stage is enquiry or pricing';
  end if;

  if nullif(trim(p_reason), '') is null then
    raise exception 'Reassignment reason is required';
  end if;

  select full_name into v_new_coord_name
  from profiles
  where id = p_coordinator
    and workspace_id = c.workspace_id
    and active
    and role = 'coordinator';

  if v_new_coord_name is null then
    raise exception 'Target must be an active coordinator in the workspace';
  end if;

  v_old_coord := c.coordinator_id;

  if v_old_coord = p_coordinator then
    return jsonb_build_object('ok', true, 'coordinator_id', p_coordinator, 'coordinator_name', v_new_coord_name, 'message', 'Coordinator is already assigned to ' || v_new_coord_name);
  end if;

  perform rpc_on();
  update cases set
    coordinator_id = p_coordinator,
    owner_id = case when requirements_reviewed_at is null then p_coordinator else owner_id end,
    updated_at = now()
  where id = p_case;

  insert into case_handoffs(workspace_id, case_id, kind, from_user, to_user, note)
  values (c.workspace_id, p_case, 'coordinator_changed', v_old_coord, p_coordinator, p_reason);

  insert into audit_log(workspace_id, table_name, record_id, action, changes, actor_id)
  values (c.workspace_id, 'cases', p_case, 'agent_reassign_coordinator',
          jsonb_build_object('from_coordinator', v_old_coord, 'to_coordinator', p_coordinator), app_uid());

  perform log_interaction(p_case, 'system', 'internal',
    'Coordinator reassigned to ' || v_new_coord_name, p_reason);

  perform notify_user(p_coordinator, 'Case ' || c.case_no || ' assigned to you',
    'Coordinator reassigned: ' || p_reason, '/cases/' || p_case, 'info');

  return jsonb_build_object('ok', true, 'coordinator_id', p_coordinator, 'coordinator_name', v_new_coord_name);
end $$;

grant execute on function agent_reassign_coordinator(uuid, uuid, text) to caredesk_app;
revoke execute on function agent_reassign_coordinator(uuid, uuid, text) from public;

-- Update coordinator_complete_review to log review_done in case_handoffs
create or replace function coordinator_complete_review(p_case uuid, p jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_agent uuid;
  v_agent_name text;
  v_has_call boolean;
  v_has_visit boolean;
  v_note text;
begin
  if not has_role('coordinator') then
    raise exception 'Only coordinators can complete a case review';
  end if;

  v_note := nullif(trim(p->>'note'), '');
  if v_note is not null and length(v_note) > 2000 then
    raise exception 'Clinical notes / review note cannot exceed 2000 characters';
  end if;

  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  if c.coordinator_id is distinct from app_uid() then
    raise exception 'You are not the coordinator for this case';
  end if;

  select exists (
    select 1 from calls where case_id = p_case
  ) into v_has_call;

  select exists (
    select 1 from discharge_assessments where case_id = p_case and visited_at is not null
  ) into v_has_visit;

  if not (v_has_call or v_has_visit) then
    raise exception 'Review requires at least one call or on-site assessment logged for this case';
  end if;

  if c.intake_agent_id is not null then
    select id, full_name into v_agent, v_agent_name
    from profiles
    where id = c.intake_agent_id
      and workspace_id = c.workspace_id
      and active = true
      and role = 'agent';
  end if;

  if v_agent is null then
    select p.id, p.full_name into v_agent, v_agent_name
    from profiles p
    where p.workspace_id = c.workspace_id and p.role = 'agent' and p.active
    order by (select count(*) from cases x where x.owner_id = p.id and x.stage not in ('closed','cancelled')),
             p.full_name, p.id
    limit 1;
  end if;

  perform rpc_on();
  update cases set
    requirements_reviewed_at = now(),
    requirements_reviewed_by = app_uid(),
    review_note = v_note,
    clinical_notes = coalesce(v_note, clinical_notes),
    owner_id = v_agent
  where id = p_case;

  insert into case_handoffs(workspace_id, case_id, kind, from_user, to_user, note)
  values (c.workspace_id, p_case, 'review_done', app_uid(), v_agent, v_note);

  perform log_interaction(p_case, 'system', 'internal',
    'Coordinator review complete · handing back to agent' || coalesce(' · ' || v_agent_name, ''), null);

  if v_agent is not null then
    perform notify_user(v_agent, 'Case ' || c.case_no || ' ready for pricing',
      'Coordinator review complete – please proceed with pricing.',
      '/cases/' || p_case, 'info');
  end if;

  return jsonb_build_object('ok', true, 'owner_id', v_agent, 'reviewed_at', now());
end $$;

grant execute on function coordinator_complete_review(uuid, jsonb) to caredesk_app;
