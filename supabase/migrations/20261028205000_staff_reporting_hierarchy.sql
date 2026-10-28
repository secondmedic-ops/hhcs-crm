-- =====================================================================
-- CareDesk CRM | Change B (Slice 1): Staff Hierarchy (reports_to)
-- Enforces:
-- 1. Effective-dated staff_reporting table (one active manager per staff).
-- 2. Role constraints: Coordinator -> Supervisor/Admin; Field staff -> Coordinator.
-- 3. Cycle prevention (recursive check).
-- 4. Same-workspace boundary.
-- 5. Helper function: my_team(p_user) returning transitive closure.
-- 6. Management RPCs: assign_reporting, unassign_reporting (supervisor/admin only, audited).
-- 7. View v_staff_hierarchy with security_invoker = true and RLS.
-- =====================================================================

-- 1. Helper function to identify field roles
create or replace function is_field_role(p_role app_role) returns boolean
language sql immutable set search_path = public as $$
  select p_role in (
    'field_staff', 'nurse', 'phlebotomist', 'physiotherapist',
    'icu_nurse', 'eldercare_attendant', 'delivery_executive', 'doctor'
  );
$$;
grant execute on function is_field_role(app_role) to caredesk_app;

-- 2. Table: staff_reporting
create table if not exists staff_reporting (
  id              uuid primary key default gen_random_uuid(),
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  staff_id        uuid not null references profiles(id) on delete cascade,
  manager_id      uuid not null references profiles(id) on delete cascade,
  effective_from  timestamptz not null default now(),
  effective_to    timestamptz default null,
  created_at      timestamptz not null default now(),
  created_by      uuid references profiles(id) on delete set null,
  ended_by        uuid references profiles(id) on delete set null,
  ended_reason    text,
  constraint staff_reporting_no_self check (staff_id <> manager_id)
);

-- Indices
create unique index if not exists idx_staff_reporting_active
  on staff_reporting (staff_id)
  where effective_to is null;

create index if not exists idx_staff_reporting_manager_active
  on staff_reporting (manager_id)
  where effective_to is null;

create index if not exists idx_staff_reporting_history
  on staff_reporting (workspace_id, staff_id, effective_from);

-- 3. Validation trigger: role rules, workspace boundary, cycle prevention
create or replace function trg_staff_reporting_validate() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_staff record;
  v_mgr record;
  v_cycle boolean := false;
begin
  if new.staff_id = new.manager_id then
    raise exception 'A staff member cannot report to themselves';
  end if;

  select workspace_id, role, active into v_staff
  from profiles where id = new.staff_id;

  select workspace_id, role, active into v_mgr
  from profiles where id = new.manager_id;

  if v_staff.workspace_id is null or not coalesce(v_staff.active, false) then
    raise exception 'Staff profile not found or inactive';
  end if;

  if v_mgr.workspace_id is null or not coalesce(v_mgr.active, false) then
    raise exception 'Manager profile not found or inactive';
  end if;

  if v_staff.workspace_id <> new.workspace_id or v_mgr.workspace_id <> new.workspace_id then
    raise exception 'Cross-workspace reporting is not allowed';
  end if;

  -- Role rules:
  -- Manager cannot be a field role
  if is_field_role(v_mgr.role) then
    raise exception 'Field staff cannot manage other staff';
  end if;

  -- Coordinator must report to supervisor or administrator
  if v_staff.role = 'coordinator' and v_mgr.role not in ('supervisor', 'administrator') then
    raise exception 'A coordinator must report to a supervisor or administrator';
  end if;

  -- Field roles must report to coordinator (or supervisor/administrator)
  if is_field_role(v_staff.role) and v_mgr.role not in ('coordinator', 'supervisor', 'administrator') then
    raise exception 'Field staff must report to a coordinator';
  end if;

  -- Cycle prevention (only for active reporting records)
  if new.effective_to is null then
    with recursive managers as (
      select r.manager_id, 1 as depth
      from staff_reporting r
      where r.staff_id = new.manager_id
        and r.effective_to is null
        and (tg_op = 'INSERT' or r.id <> new.id)
      union all
      select r.manager_id, m.depth + 1
      from staff_reporting r
      join managers m on m.manager_id = r.staff_id
      where r.effective_to is null
        and (tg_op = 'INSERT' or r.id <> new.id)
        and m.depth < 50
    )
    select exists(select 1 from managers where manager_id = new.staff_id) into v_cycle;

    if v_cycle then
      raise exception 'Hierarchy cycle detected: staff member cannot report to their own direct or indirect report';
    end if;
  end if;

  return new;
end $$;

drop trigger if exists trg_staff_reporting_validate_trigger on staff_reporting;
create trigger trg_staff_reporting_validate_trigger
  before insert or update on staff_reporting
  for each row execute function trg_staff_reporting_validate();

-- 4. Audit trigger for staff_reporting
drop trigger if exists audit_staff_reporting on staff_reporting;
create trigger audit_staff_reporting
  after insert or update or delete on staff_reporting
  for each row execute function trg_audit();

-- 5. Helper function: my_team(p_user uuid)
create or replace function my_team(p_user uuid default null)
returns table (
  staff_id uuid,
  role app_role,
  full_name text,
  level int
)
language sql stable security definer set search_path = public as $$
  with recursive team as (
    select r.staff_id, p.role, p.full_name, 1 as level
    from staff_reporting r
    join profiles p on p.id = r.staff_id
    where r.manager_id = coalesce(p_user, app_uid())
      and r.effective_to is null
      and p.active
    union all
    select r.staff_id, p.role, p.full_name, t.level + 1
    from staff_reporting r
    join profiles p on p.id = r.staff_id
    join team t on t.staff_id = r.manager_id
    where r.effective_to is null
      and p.active
  )
  select * from team;
$$;
grant execute on function my_team(uuid) to caredesk_app;

create or replace function my_team_ids(p_user uuid default null)
returns setof uuid
language sql stable security definer set search_path = public as $$
  select staff_id from my_team(p_user);
$$;
grant execute on function my_team_ids(uuid) to caredesk_app;

-- 6. Row Level Security on staff_reporting
alter table staff_reporting enable row level security;

drop policy if exists staff_reporting_select on staff_reporting;
create policy staff_reporting_select on staff_reporting for select using (
  workspace_id = me_ws() and (
    has_role('admin', 'supervisor', 'administrator')
    or manager_id = app_uid()
    or staff_id = app_uid()
    or staff_id in (select staff_id from my_team())
  )
);

drop policy if exists staff_reporting_insert on staff_reporting;
create policy staff_reporting_insert on staff_reporting for insert with check (
  workspace_id = me_ws() and has_role('admin', 'supervisor', 'administrator')
);

drop policy if exists staff_reporting_update on staff_reporting;
create policy staff_reporting_update on staff_reporting for update using (
  workspace_id = me_ws() and has_role('admin', 'supervisor', 'administrator')
) with check (
  workspace_id = me_ws() and has_role('admin', 'supervisor', 'administrator')
);

drop policy if exists staff_reporting_delete on staff_reporting;
create policy staff_reporting_delete on staff_reporting for delete using (
  workspace_id = me_ws() and has_role('admin', 'supervisor', 'administrator')
);

grant select on staff_reporting to caredesk_app;

-- 7. Hierarchy View
create or replace view v_staff_hierarchy with (security_invoker = true) as
select
  r.id,
  r.workspace_id,
  r.staff_id,
  s.full_name as staff_name,
  s.role as staff_role,
  s.active as staff_active,
  s.phone as staff_phone,
  r.manager_id,
  m.full_name as manager_name,
  m.role as manager_role,
  r.effective_from,
  r.effective_to,
  r.created_at,
  r.ended_reason
from staff_reporting r
join profiles s on s.id = r.staff_id
join profiles m on m.id = r.manager_id;

grant select on v_staff_hierarchy to caredesk_app;

-- 8. Management RPCs: assign_reporting, unassign_reporting
create or replace function assign_reporting(
  p_staff uuid,
  p_manager uuid,
  p_reason text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  v_caller uuid := app_uid();
  v_old_mgr uuid;
  v_id uuid;
begin
  if not has_role('admin', 'supervisor', 'administrator') then
    raise exception 'Only supervisors and administrators can assign staff hierarchy';
  end if;

  -- If an active assignment exists for this staff member
  select manager_id into v_old_mgr
  from staff_reporting
  where staff_id = p_staff and effective_to is null;

  if v_old_mgr = p_manager then
    return jsonb_build_object('ok', true, 'unchanged', true);
  end if;

  if v_old_mgr is not null then
    update staff_reporting
    set effective_to = now(),
        ended_by = v_caller,
        ended_reason = coalesce(p_reason, 'Reassigned to new manager')
    where staff_id = p_staff and effective_to is null;
  end if;

  insert into staff_reporting (workspace_id, staff_id, manager_id, effective_from, created_by)
  values (v_ws, p_staff, p_manager, now(), v_caller)
  returning id into v_id;

  return jsonb_build_object('ok', true, 'id', v_id);
end $$;
grant execute on function assign_reporting(uuid, uuid, text) to caredesk_app;

create or replace function unassign_reporting(
  p_staff uuid,
  p_reason text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_caller uuid := app_uid();
  v_id uuid;
begin
  if not has_role('admin', 'supervisor', 'administrator') then
    raise exception 'Only supervisors and administrators can unassign staff hierarchy';
  end if;

  select id into v_id
  from staff_reporting
  where staff_id = p_staff and effective_to is null;

  if v_id is null then
    return jsonb_build_object('ok', true, 'unchanged', true);
  end if;

  update staff_reporting
  set effective_to = now(),
      ended_by = v_caller,
      ended_reason = coalesce(p_reason, 'Unassigned from manager')
  where id = v_id;

  return jsonb_build_object('ok', true);
end $$;
grant execute on function unassign_reporting(uuid, text) to caredesk_app;

-- 9. Register change tracking
select public.track_changes();
