-- A hospital doctor's ward requests go to the doctor's own Care Coordinator.
-- The doctor's coordinator is their current reporting line (staff_reporting, Settings > Team: a Hospital doctor reports
-- to a coordinator). When that manager is an active coordinator, every request of that doctor goes to them; otherwise
-- the least-loaded active coordinator is picked as before (20261124170000_ward_requests_to_coordinator).

create or replace function assign_ward_coordinator(p_case uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare c record; v_coord uuid; v_name text; v_how text;
begin
  select id, workspace_id, coordinator_id, referring_doctor_id into c from cases where id = p_case for update;
  if not found then return null; end if;
  if c.coordinator_id is not null then return c.coordinator_id; end if;

  -- 1. the referring doctor's own coordinator
  if c.referring_doctor_id is not null then
    select p.id, p.full_name into v_coord, v_name
    from staff_reporting r
    join profiles p on p.id = r.manager_id
    where r.staff_id = c.referring_doctor_id and r.effective_to is null
      and p.workspace_id = c.workspace_id and p.role = 'coordinator' and p.active
    limit 1;
    v_how := 'the doctor''s coordinator';
  end if;

  -- 2. otherwise the active coordinator with the fewest open cases
  if v_coord is null then
    select p.id, p.full_name into v_coord, v_name
    from profiles p
    where p.workspace_id = c.workspace_id and p.role = 'coordinator' and p.active
    order by (select count(*) from cases x where x.coordinator_id = p.id and x.stage not in ('closed','cancelled')),
             p.full_name, p.id
    limit 1;
    v_how := 'fewest open cases';
  end if;
  if v_coord is null then return null; end if;

  update cases set coordinator_id = v_coord, owner_id = coalesce(owner_id, v_coord) where id = p_case;
  perform log_interaction(p_case, 'system', 'internal', 'Ward request assigned to Care Coordinator ' || v_name || ' (' || v_how || ')', null, null,
    jsonb_build_object('coordinator_id', v_coord, 'coordinator_name', v_name));
  return v_coord;
end $$;
revoke execute on function assign_ward_coordinator(uuid) from public;
