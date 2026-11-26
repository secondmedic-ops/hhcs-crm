-- =====================================================================
-- 20261126121000_fresh_start_patients_calls.sql
-- Fresh start (26 Nov 2026), after 20261126120000_staff_reset_keep_administrator:
-- every remaining patient, call, callback, call feedback request / response and
-- timeline entry is deleted (copies in the private archive schema).
-- Runs only on the live database (the kept administrator must exist) and only once
-- (marker table archive.fresh_start_20261126_done). Test and demo databases skip it.
-- =====================================================================

do $$
declare v_fr int; v_fq int; v_int int; v_cb int; v_calls int; v_pat int;
begin
  if not exists (select 1 from profiles where id = '1cff8af0-b36b-4390-a399-010959784107' and role::text = 'administrator') then
    raise notice 'Fresh start skipped: the kept administrator is not on this database';
    return;
  end if;
  if to_regclass('archive.fresh_start_20261126_done') is not null then
    raise notice 'Fresh start skipped: already done';
    return;
  end if;
  perform rpc_on();
  create schema if not exists archive;
  create table archive.fresh_start_20261126_patients as select * from patients;
  create table archive.fresh_start_20261126_calls as select * from calls;
  create table archive.fresh_start_20261126_callbacks as select * from callbacks;
  create table archive.fresh_start_20261126_feedback_requests as select * from feedback_requests;
  create table archive.fresh_start_20261126_feedback_responses as select * from feedback_responses;
  create table archive.fresh_start_20261126_interactions as select * from interactions;

  -- deleting callbacks clears calls.callback_id; that re-save must not ask patients for feedback
  alter table calls disable trigger call_feedback_request;
  delete from feedback_responses; get diagnostics v_fr = row_count;
  delete from feedback_requests; get diagnostics v_fq = row_count;
  delete from interactions; get diagnostics v_int = row_count;
  delete from callbacks; get diagnostics v_cb = row_count;
  delete from calls; get diagnostics v_calls = row_count;
  delete from patients; get diagnostics v_pat = row_count;
  alter table calls enable trigger call_feedback_request;

  execute 'revoke all on all tables in schema archive from public';
  if exists (select 1 from pg_roles where rolname = 'caredesk_app') then
    execute 'revoke all on all tables in schema archive from caredesk_app';
  end if;
  create table archive.fresh_start_20261126_done as
    select now() done_at, v_pat patients, v_calls calls, v_cb callbacks,
           v_fq feedback_requests, v_fr feedback_responses, v_int interactions;
  execute 'revoke all on archive.fresh_start_20261126_done from public';
end $$;
