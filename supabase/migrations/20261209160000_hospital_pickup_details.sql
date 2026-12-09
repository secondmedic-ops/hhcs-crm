-- Hospital pickup details on a service line (enquiry form, case screen, Dispatcher).
-- 1. create_enquiry: an item's discharge_at is the expected discharge date AND time (the form sends an ISO
--    timestamp); parse_day() accepted only YYYY-MM-DD, so a typed discharge date-time stopped the enquiry.
--    A plain date is still accepted. Patched in place on one line (same with CRLF and LF line breaks).
do $$
declare d text := pg_get_functiondef('public.create_enquiry(jsonb)'::regprocedure);
  pat text := 'parse_day(v_it->>''discharge_at'', ''Discharge date'')';
begin
  if position('pickup_discharge_ts' in d) > 0 then return; end if;
  if (length(d) - length(replace(d, pat, ''))) / length(pat) <> 1 then
    raise exception 'hospital_pickup_details: discharge_at parse not found exactly once in create_enquiry';
  end if;
  execute replace(d, pat, 'nullif(trim(v_it->>''discharge_at''), '''')::timestamptz /* pickup_discharge_ts */');
end $$;

-- 2. The Dispatcher (and the administrator) read the hospital list, so a hospital-pickup line shows its hospital.
drop policy if exists hospital_locations_read on hospital_locations;
create policy hospital_locations_read on hospital_locations for select using (
  workspace_id = me_ws() and has_role('ward_doctor','agent','telecaller','coordinator','investigator','supervisor',
    'medical_desk','client_manager','client_clinical','admin','administrator','dispatcher')
);
