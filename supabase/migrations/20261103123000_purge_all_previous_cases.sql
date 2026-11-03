-- Migration: 20261103123000_purge_all_previous_cases.sql
-- Purge all previously created cases across the entire CRM, reset case sequence,
-- clean up service feedback requests and orphan patients, and lock email intake to 'off'.
-- Archives data in schema archive before deletion.

do $$
declare
  v_del_escalations int := 0;
  v_del_feedback int := 0;
  v_del_cases int := 0;
  v_del_patients int := 0;
begin
  -- 1. Create archive schema and ensure restricted access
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

  -- 2. Archive cases, escalations, and related data before deletion
  create table if not exists archive.all_cases_purge_20261103_cases as
  select * from cases;
  alter table archive.all_cases_purge_20261103_cases enable row level security;

  create table if not exists archive.all_cases_purge_20261103_escalations as
  select * from escalations where case_id is not null;
  alter table archive.all_cases_purge_20261103_escalations enable row level security;

  -- 3. Handle service feedback requests: constraint 'feedback_experience_reference'
  --    requires case_id NOT NULL for experience='service'. Archive and delete them.
  create temp table _target_service_feedback on commit drop as
  select id from feedback_requests where experience = 'service' or (case_id is not null and call_id is null);

  create table if not exists archive.all_cases_purge_20261103_feedback_responses as
  select r.* from feedback_responses r where r.request_id in (select id from _target_service_feedback);
  alter table archive.all_cases_purge_20261103_feedback_responses enable row level security;

  create table if not exists archive.all_cases_purge_20261103_feedback_requests as
  select f.* from feedback_requests f where f.id in (select id from _target_service_feedback);
  alter table archive.all_cases_purge_20261103_feedback_requests enable row level security;

  delete from feedback_responses where request_id in (select id from _target_service_feedback);
  delete from feedback_requests where id in (select id from _target_service_feedback);
  get diagnostics v_del_feedback = row_count;

  -- 4. Nullify non-cascading foreign keys to cases on call-experience feedback, calls, complaints, emails
  update feedback_requests set case_id = null where case_id is not null;
  update calls set case_id = null where case_id is not null;
  update complaints set case_id = null where case_id is not null;
  update inbound_emails set case_id = null where case_id is not null;

  if exists (select 1 from information_schema.tables where table_name = 'field_staff_tracking' and table_schema = 'public') then
    execute 'update field_staff_tracking set case_id = null where case_id is not null';
  end if;

  -- 5. Delete child records that do not cascade
  delete from escalations where case_id is not null;
  get diagnostics v_del_escalations = row_count;

  -- Grandchildren with no cascade: provider_fulfilment_events -> partner_deployments,
  -- bmm_status_events -> case_referrals. Deployments go explicitly too, so the cascade
  -- never nulls their case_item_id through provider_job_guard.
  perform set_config('app.routing', 'off', true);

  create table if not exists archive.all_cases_purge_20261103_provider_fulfilment_events as
  select * from provider_fulfilment_events
  where deployment_id in (select id from partner_deployments where case_id is not null);
  alter table archive.all_cases_purge_20261103_provider_fulfilment_events enable row level security;

  create table if not exists archive.all_cases_purge_20261103_bmm_status_events as
  select * from bmm_status_events where referral_id in (select id from case_referrals);
  alter table archive.all_cases_purge_20261103_bmm_status_events enable row level security;

  create table if not exists archive.all_cases_purge_20261103_partner_deployments as
  select * from partner_deployments where case_id is not null;
  alter table archive.all_cases_purge_20261103_partner_deployments enable row level security;

  delete from provider_fulfilment_events
  where deployment_id in (select id from partner_deployments where case_id is not null);
  delete from bmm_status_events where referral_id in (select id from case_referrals);
  delete from partner_deployments where case_id is not null;

  -- 6. Delete all cases (CASCADE cleans case_items, case_milestones, case_referrals,
  --    sla_timers, discharge_assessments, partner_deployments, payment_schedule,
  --    case_item_costs, service_end_reminders, service_renewal_callbacks)
  delete from cases;
  get diagnostics v_del_cases = row_count;

  -- 7. Reset daily case counters sequence
  delete from case_counters;

  -- 8. Identify and archive orphan patients (those with no remaining calls, callbacks, complaints, or feedback)
  create temp table _target_orphan_patients on commit drop as
  select distinct p.id
  from patients p
  where not exists (select 1 from cases where patient_id = p.id)
    and not exists (select 1 from calls where patient_id = p.id)
    and not exists (select 1 from callbacks where patient_id = p.id)
    and not exists (select 1 from complaints where patient_id = p.id)
    and not exists (select 1 from feedback_requests where patient_id = p.id)
    and not exists (select 1 from inbound_emails where patient_id = p.id);

  create table if not exists archive.all_cases_purge_20261103_patients as
  select p.* from patients p join _target_orphan_patients tp on p.id = tp.id;
  alter table archive.all_cases_purge_20261103_patients enable row level security;

  delete from patients where id in (select id from _target_orphan_patients);
  get diagnostics v_del_patients = row_count;

  execute 'revoke all on all tables in schema archive from public';
  if exists (select 1 from pg_roles where rolname = 'caredesk_app') then
    execute 'revoke all on all tables in schema archive from caredesk_app';
  end if;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on schema archive from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on schema archive from authenticated';
  end if;

  raise notice 'Purged all cases: % cases, % escalations, % service feedback, % orphan patients',
    v_del_cases, v_del_escalations, v_del_feedback, v_del_patients;
end $$;

-- Permanently lock email intake to 'off' (leads not accepted via email)
update integration_settings
set settings = jsonb_set(settings, '{mode}', '"off"')
where provider = 'email_intake';
