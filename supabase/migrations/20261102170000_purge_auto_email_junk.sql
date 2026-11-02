-- Migration: 20261102170000_purge_auto_email_junk.sql
-- Purge 985 auto-created junk email enquiries, their SLA escalations, inbound_emails,
-- and 985 orphan patients.
-- Preserves staff-created cases (HHC-261019-00001, HHC-261023-00001, HHC-261102-00235).
-- Locks email intake to 'off' (leads not accepted via email).

do $$
declare
  v_count int;
  v_del_escalations int := 0;
  v_del_emails int := 0;
  v_del_cases int := 0;
  v_del_patients int := 0;
begin
  -- 1. Identify target junk email cases
  create temp table _target_junk on commit drop as
  select c.id, c.case_no, c.patient_id
  from cases c
  where c.source_channel = 'email'
    and c.created_by is null
    and c.owner_id is null
    and c.stage = 'enquiry'
    and not exists (select 1 from case_items where case_id = c.id)
    and not exists (select 1 from payments where case_id = c.id)
    and not exists (select 1 from calls where case_id = c.id)
    and not exists (select 1 from complaints where case_id = c.id)
    and c.case_no not in ('HHC-261019-00001', 'HHC-261023-00001', 'HHC-261102-00235');

  -- 2. Safety guards
  select count(*) into v_count from _target_junk;

  if exists (select 1 from _target_junk where case_no in ('HHC-261019-00001', 'HHC-261023-00001', 'HHC-261102-00235')) then
    raise exception 'Safety guard violated: staff-created case found in purge set';
  end if;

  if v_count > 1200 then
    raise exception 'Safety guard violated: purge count % exceeds 1200', v_count;
  end if;

  if v_count > 0 then
    -- 3. Archive first using CREATE TABLE AS SELECT to match live columns exactly
    create schema if not exists archive;
    revoke all on schema archive from caredesk_app, public, anon, authenticated;

    drop table if exists archive.email_purge_20261102b_cases;
    create table archive.email_purge_20261102b_cases as
    select c.* from cases c join _target_junk t on c.id = t.id;
    alter table archive.email_purge_20261102b_cases enable row level security;

    drop table if exists archive.email_purge_20261102b_inbound_emails;
    create table archive.email_purge_20261102b_inbound_emails as
    select e.* from inbound_emails e join _target_junk t on e.case_id = t.id;
    alter table archive.email_purge_20261102b_inbound_emails enable row level security;

    drop table if exists archive.email_purge_20261102b_escalations;
    create table archive.email_purge_20261102b_escalations as
    select esc.* from escalations esc join _target_junk t on esc.case_id = t.id;
    alter table archive.email_purge_20261102b_escalations enable row level security;

    revoke all on all tables in schema archive from caredesk_app, public, anon, authenticated;

    -- 4. Delete child records with NO ACTION FKs to cases
    delete from escalations where case_id in (select id from _target_junk);
    get diagnostics v_del_escalations = row_count;

    delete from inbound_emails where case_id in (select id from _target_junk);
    get diagnostics v_del_emails = row_count;

    -- 5. Delete cases (CASCADE removes interactions, case_referrals, sla_timers, stage history, journey)
    delete from cases where id in (select id from _target_junk);
    get diagnostics v_del_cases = row_count;

    -- 6. Delete orphan patients
    create temp table _target_orphan_patients on commit drop as
    select distinct p.id
    from patients p
    where p.id in (select distinct patient_id from _target_junk where patient_id is not null)
      and not exists (select 1 from cases where patient_id = p.id)
      and not exists (select 1 from calls where patient_id = p.id)
      and not exists (select 1 from callbacks where patient_id = p.id)
      and not exists (select 1 from complaints where patient_id = p.id)
      and not exists (select 1 from feedback_requests where patient_id = p.id)
      and not exists (select 1 from inbound_emails where patient_id = p.id);

    drop table if exists archive.email_purge_20261102b_patients;
    create table archive.email_purge_20261102b_patients as
    select p.* from patients p join _target_orphan_patients tp on p.id = tp.id;
    alter table archive.email_purge_20261102b_patients enable row level security;

    delete from patients where id in (select id from _target_orphan_patients);
    get diagnostics v_del_patients = row_count;

    revoke all on all tables in schema archive from caredesk_app, public, anon, authenticated;

    raise notice 'Purged: % cases, % escalations, % emails, % patients',
      v_del_cases, v_del_escalations, v_del_emails, v_del_patients;
  end if;
end $$;

-- Permanently lock email intake to 'off' (we don't accept leads coming through email)
update integration_settings
set settings = jsonb_set(settings, '{mode}', '"off"')
where provider = 'email_intake';
