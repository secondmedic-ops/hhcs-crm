-- =====================================================================
-- CareDesk CRM  |  Hospital doctors (ward_doctor) can sign in
--   Sign-in loads the user's own profiles row and workspace. The Worker now lets
--   ward_doctor read both; this restrictive policy keeps a hospital doctor to their
--   own profile, so the staff directory (names, emails, phones) stays hidden.
--   Ward request RPCs are security definer and are not affected.
-- =====================================================================

drop policy if exists profiles_ward_doctor_self on profiles;
create policy profiles_ward_doctor_self on profiles as restrictive for select
  using (id = app_uid() or me_role() is distinct from 'ward_doctor'::app_role);
