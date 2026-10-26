-- A Care Coordinator (cases.coordinator_id) or case owner (cases.owner_id) given a case is notified at once: a row in
-- notifications, which the bell, the toast and the device notification pick up through live updates.
-- One trigger covers every path that sets them (assign_coordinator, confirm_booking, routing, imports).
-- Nobody is notified about a case they gave themselves, and field staff keep their own assign_staff notifications.

create or replace function trg_case_assignment_notify() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.coordinator_id is not null and new.coordinator_id is distinct from coalesce(app_uid(), '00000000-0000-0000-0000-000000000000'::uuid)
     and (tg_op = 'INSERT' or new.coordinator_id is distinct from old.coordinator_id) then
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (new.workspace_id, new.coordinator_id, 'case_assignment', 'Case assigned to you · ' || new.case_no,
            'You are the Care Coordinator SPOC for ' || new.case_no, '/cases/' || new.id);
  end if;
  if new.owner_id is not null and new.owner_id is distinct from coalesce(app_uid(), '00000000-0000-0000-0000-000000000000'::uuid)
     and new.owner_id is distinct from new.coordinator_id
     and (tg_op = 'INSERT' or new.owner_id is distinct from old.owner_id) then
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (new.workspace_id, new.owner_id, 'case_assignment', 'Case assigned to you · ' || new.case_no,
            'You are the owner of ' || new.case_no, '/cases/' || new.id);
  end if;
  return null;
end $$;

drop trigger if exists case_assignment_notify on cases;
create trigger case_assignment_notify after insert or update of coordinator_id, owner_id on cases
  for each row execute function trg_case_assignment_notify();
