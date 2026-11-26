-- =====================================================================
-- 20261126120000_staff_reset_keep_administrator.sql
-- Staff reset (26 Nov 2026), asked for by SecondMedic before the new
-- CRM agent / coordinator / service provider workflow:
--   1. every case is deleted (copies in the private archive schema), with the
--      patients left with no case, call, callback, complaint, feedback or e-mail;
--   2. every open callback is closed (outcome not_needed);
--   3. every reporting line (staff_reporting) is removed;
--   4. every login except the administrator Pritesh Sonawane
--      (1cff8af0-b36b-4390-a399-010959784107) is erased: references to the
--      removed staff are cleared (or the row deleted where the column is required),
--      then the profile and the Supabase Auth user are deleted.
-- Runs only on the live database (the kept administrator must exist) and only once
-- (marker table archive.staff_reset_20261126_done). Test and demo databases skip it.
-- The audit log stays on: deleting a profile writes its normal delete entry.
-- =====================================================================

do $$
declare
  v_keep constant uuid := '1cff8af0-b36b-4390-a399-010959784107';
  r record;
  v_cases int := 0;
  v_patients int := 0;
  v_feedback int := 0;
  v_escalations int := 0;
  v_callbacks int := 0;
  v_lines int := 0;
  v_profiles int := 0;
  v_logins int := 0;
begin
  if not exists (select 1 from profiles where id = v_keep and role::text = 'administrator') then
    raise notice 'Staff reset skipped: the kept administrator is not on this database';
    return;
  end if;
  if to_regclass('archive.staff_reset_20261126_done') is not null then
    raise notice 'Staff reset skipped: already done';
    return;
  end if;

  perform rpc_on();
  perform set_config('app.routing', 'off', true);

  -- ---------- 0. private archive schema ----------
  create schema if not exists archive;
  execute 'revoke all on schema archive from public';
  if exists (select 1 from pg_roles where rolname = 'caredesk_app') then
    execute 'revoke all on schema archive from caredesk_app';
  end if;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on schema archive from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on schema archive from authenticated';
  end if;

  -- ---------- 1. cases (same order as 20261103123000_purge_all_previous_cases) ----------
  create table archive.staff_reset_20261126_cases as select * from cases;
  create table archive.staff_reset_20261126_case_items as select * from case_items;
  create table archive.staff_reset_20261126_case_referrals as select * from case_referrals;
  create table archive.staff_reset_20261126_payments as select * from payments;
  create table archive.staff_reset_20261126_escalations as select * from escalations where case_id is not null;

  create temp table _reset_feedback on commit drop as
  select id from feedback_requests where experience = 'service' or (case_id is not null and call_id is null);
  create table archive.staff_reset_20261126_feedback_responses as
    select f.* from feedback_responses f where f.request_id in (select id from _reset_feedback);
  create table archive.staff_reset_20261126_feedback_requests as
    select f.* from feedback_requests f where f.id in (select id from _reset_feedback);
  delete from feedback_responses where request_id in (select id from _reset_feedback);
  delete from feedback_requests where id in (select id from _reset_feedback);
  get diagnostics v_feedback = row_count;

  update feedback_requests set case_id = null where case_id is not null;
  update calls set case_id = null where case_id is not null;
  update complaints set case_id = null where case_id is not null;
  update inbound_emails set case_id = null where case_id is not null;
  update staff_locations set case_id = null where case_id is not null;

  delete from escalations where case_id is not null;
  get diagnostics v_escalations = row_count;

  create table archive.staff_reset_20261126_partner_deployments as
    select * from partner_deployments where case_id is not null;
  delete from provider_fulfilment_events
   where deployment_id in (select id from partner_deployments where case_id is not null);
  delete from bmm_status_events where referral_id in (select id from case_referrals);
  delete from partner_deployments where case_id is not null;

  delete from cases;
  get diagnostics v_cases = row_count;
  delete from case_counters;

  -- ---------- 2. open callbacks closed ----------
  update callbacks
     set status = 'done', outcome = 'not_needed',
         outcome_note = 'Closed in the staff reset of 26 Nov 2026', completed_at = now()
   where status <> 'done';
  get diagnostics v_callbacks = row_count;

  -- ---------- 3. patients with nothing left ----------
  create temp table _reset_patients on commit drop as
  select p.id from patients p
   where not exists (select 1 from cases where patient_id = p.id)
     and not exists (select 1 from calls where patient_id = p.id)
     and not exists (select 1 from callbacks where patient_id = p.id)
     and not exists (select 1 from complaints where patient_id = p.id)
     and not exists (select 1 from feedback_requests where patient_id = p.id)
     and not exists (select 1 from inbound_emails where patient_id = p.id);
  create table archive.staff_reset_20261126_patients as
    select p.* from patients p where p.id in (select id from _reset_patients);
  delete from patients where id in (select id from _reset_patients);
  get diagnostics v_patients = row_count;

  -- ---------- 4. reporting lines ----------
  delete from staff_reporting;
  get diagnostics v_lines = row_count;

  -- ---------- 5. logins other than the kept administrator ----------
  -- staff workspace sessions of removed staff: clear the session link, then the session
  update audit_log set staff_session_id = null
   where staff_session_id in (select id from staff_sessions where staff_id <> v_keep or supervisor_id <> v_keep);
  update access_log set staff_session_id = null
   where staff_session_id in (select id from staff_sessions where staff_id <> v_keep or supervisor_id <> v_keep);
  delete from staff_sessions where staff_id <> v_keep or supervisor_id <> v_keep;

  -- Re-saving a completed call would ask the patient for feedback again (and hit the
  -- one-request-per-call key), so that trigger is off while agent names are cleared.
  alter table calls disable trigger call_feedback_request;

  -- Every column that points at profiles without its own delete rule: cleared when it
  -- may be empty, the row deleted when it may not.
  for r in
    select c.conrelid::regclass as tbl, a.attname as col, a.attnotnull as required
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
     where c.contype = 'f' and c.confrelid = 'public.profiles'::regclass and c.confdeltype = 'a'
     order by a.attnotnull, c.conrelid::regclass::text, a.attname
  loop
    if r.required then
      execute format('delete from %s where %I <> $1', r.tbl, r.col) using v_keep;
    else
      execute format('update %s set %I = null where %I is not null and %I <> $1', r.tbl, r.col, r.col, r.col) using v_keep;
    end if;
  end loop;

  alter table calls enable trigger call_feedback_request;

  -- notifications, staff_locations go with the profile (on delete cascade)
  delete from profiles where id <> v_keep;
  get diagnostics v_profiles = row_count;

  if to_regclass('auth.users') is not null then
    execute 'delete from auth.users where id <> $1' using v_keep;
    get diagnostics v_logins = row_count;
  end if;

  -- ---------- 6. archive locked, marker ----------
  execute 'revoke all on all tables in schema archive from public';
  if exists (select 1 from pg_roles where rolname = 'caredesk_app') then
    execute 'revoke all on all tables in schema archive from caredesk_app';
  end if;
  create table archive.staff_reset_20261126_done as
    select now() as done_at, v_cases as cases, v_patients as patients, v_feedback as feedback,
           v_escalations as escalations, v_callbacks as callbacks_closed, v_lines as reporting_lines,
           v_profiles as profiles, v_logins as logins;
  execute 'revoke all on archive.staff_reset_20261126_done from public';

  raise notice 'Staff reset: % cases, % patients, % feedback, % escalations, % callbacks closed, % reporting lines, % profiles, % logins',
    v_cases, v_patients, v_feedback, v_escalations, v_callbacks, v_lines, v_profiles, v_logins;
end $$;
