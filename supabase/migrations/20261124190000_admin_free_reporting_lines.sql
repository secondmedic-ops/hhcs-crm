-- Admins set any reporting line: any role can report to any role.
-- Admin and Administrator logins are not held to the role rules (field staff cannot manage, coordinators report to
-- supervisors, field staff report to coordinators); supervisors still are, as are lines written with no signed-in user.
-- For everyone: not to themselves, no cycles, same workspace, both active, and partner (provider) logins stay out of
-- the staff hierarchy.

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

  if v_staff.role = 'provider' or v_mgr.role = 'provider' then
    raise exception 'Partner logins are not part of the staff hierarchy';
  end if;

  -- Role rules, for everyone but admins
  if not has_role('admin', 'administrator') then
    if is_field_role(v_mgr.role) then
      raise exception 'Field staff cannot manage other staff';
    end if;
    if v_staff.role = 'coordinator' and v_mgr.role not in ('supervisor', 'administrator') then
      raise exception 'A coordinator must report to a supervisor or administrator';
    end if;
    if is_field_role(v_staff.role) and v_mgr.role not in ('coordinator', 'supervisor', 'administrator') then
      raise exception 'Field staff must report to a coordinator';
    end if;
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
