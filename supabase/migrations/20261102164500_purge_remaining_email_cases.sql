-- Migration: 20261102164500_purge_remaining_email_cases.sql
-- Delete ALL remaining auto-created email cases (985 junk cases with 16k+ inbound_emails,
-- 18k+ interactions, 1k+ sla_timers, 985 case_stage_history rows, 985 orphan patients).
-- Preserves 3 staff-created email cases: HHC-261019-00001, HHC-261023-00001, HHC-261102-00235.
-- Locks email intake mode to 'off' permanently.

do $$
declare
  v_count int;
  v_del_emails int := 0;
  v_del_cases int := 0;
  v_del_patients int := 0;
begin
  -- 1. Build target set: all email cases that are auto-created junk
  create temp table _purge2 on commit drop as
  select c.id, c.case_no, c.patient_id
  from cases c
  where c.source_channel = 'email'
    and c.created_by is null
    and c.owner_id is null
    and c.stage = 'enquiry'
    -- Extra safety: exclude any with real business activity
    and not exists (select 1 from case_items where case_id = c.id)
    and not exists (select 1 from payments where case_id = c.id)
    and not exists (select 1 from calls where case_id = c.id)
    and not exists (select 1 from complaints where case_id = c.id)
    and not exists (select 1 from escalations where case_id = c.id)
    and not exists (select 1 from feedback_requests where case_id = c.id)
    and not exists (select 1 from partner_deployments where case_id = c.id)
    and not exists (select 1 from case_referrals where case_id = c.id)
    and not exists (select 1 from discharge_assessments where case_id = c.id)
    and not exists (select 1 from payment_schedule where case_id = c.id)
    and not exists (select 1 from samples where case_id = c.id)
    and not exists (select 1 from assignments where case_id = c.id);

  -- 2. Safety assertions
  if exists (select 1 from _purge2 where case_no in ('HHC-261019-00001', 'HHC-261023-00001', 'HHC-261102-00235')) then
    raise exception 'Safety guard: staff-created case in purge set';
  end if;

  select count(*) into v_count from _purge2;

  if v_count > 1200 then
    raise exception 'Safety guard: purge set has % rows (limit 1200)', v_count;
  end if;

  if v_count > 0 then
    -- 3. Archive (append to existing archive tables from previous migration)
    create schema if not exists archive;
    revoke all on schema archive from caredesk_app, public, anon, authenticated;

    create table if not exists archive.email_purge_20261102_cases as select * from cases where false;
    alter table archive.email_purge_20261102_cases enable row level security;

    create table if not exists archive.email_purge_20261102_inbound_emails as select * from inbound_emails where false;
    alter table archive.email_purge_20261102_inbound_emails enable row level security;

    create table if not exists archive.email_purge_20261102_interactions as select * from interactions where false;
    alter table archive.email_purge_20261102_interactions enable row level security;

    create table if not exists archive.email_purge_20261102_patients as select * from patients where false;
    alter table archive.email_purge_20261102_patients enable row level security;

    revoke all on all tables in schema archive from caredesk_app, public, anon, authenticated;

    -- Archive cases, inbound_emails, interactions
    insert into archive.email_purge_20261102_cases
    select c.* from cases c join _purge2 t on c.id = t.id;

    insert into archive.email_purge_20261102_inbound_emails
    select e.* from inbound_emails e join _purge2 t on e.case_id = t.id;

    insert into archive.email_purge_20261102_interactions
    select i.* from interactions i join _purge2 t on i.case_id = t.id;

    -- 4. Delete in FK-safe order
    -- inbound_emails has NO ACTION FK to cases, must delete first
    delete from inbound_emails where case_id in (select id from _purge2);
    get diagnostics v_del_emails = row_count;

    -- cases: CASCADE auto-deletes interactions, sla_timers, case_stage_history, case_journey_history
    delete from cases where id in (select id from _purge2);
    get diagnostics v_del_cases = row_count;

    -- 5. Orphan patients (only those with zero remaining references)
    create temp table _purge2_patients on commit drop as
    select distinct p.id
    from patients p
    where p.id in (select distinct patient_id from _purge2 where patient_id is not null)
      and not exists (select 1 from cases where patient_id = p.id)
      and not exists (select 1 from calls where patient_id = p.id)
      and not exists (select 1 from callbacks where patient_id = p.id)
      and not exists (select 1 from complaints where patient_id = p.id)
      and not exists (select 1 from feedback_requests where patient_id = p.id)
      and not exists (select 1 from inbound_emails where patient_id = p.id);

    insert into archive.email_purge_20261102_patients
    select p.* from patients p join _purge2_patients tp on p.id = tp.id;

    delete from patients where id in (select id from _purge2_patients);
    get diagnostics v_del_patients = row_count;

    raise notice 'Purge round 2: % cases, % inbound_emails, % patients deleted',
      v_del_cases, v_del_emails, v_del_patients;
  else
    raise notice 'Purge round 2: 0 target cases (no-op).';
  end if;
end $$;

-- Lock email intake to 'off': no leads accepted via email
update integration_settings
set settings = jsonb_set(settings, '{mode}', '"off"')
where provider = 'email_intake';
