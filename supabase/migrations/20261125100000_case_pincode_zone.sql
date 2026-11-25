-- Stage gate edit buttons: the visit address and pincode can now be corrected on the case page
-- (Requirements > Edit, through set_case_requirements). A changed case pincode re-maps the case's zone,
-- the same way a patient's pincode already does (trg_patient_before). Idempotent.

create or replace function trg_case_pincode_zone() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.pincode is not null and new.pincode is distinct from old.pincode then
    new.zone_id := coalesce(zone_for_pincode(new.workspace_id, new.pincode), new.zone_id);
  end if;
  return new;
end $$;

drop trigger if exists case_pincode_zone on cases;
create trigger case_pincode_zone before update of pincode on cases
  for each row execute function trg_case_pincode_zone();
