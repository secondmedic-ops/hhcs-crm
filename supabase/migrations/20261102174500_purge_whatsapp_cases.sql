-- Migration: 20261102174500_purge_whatsapp_cases.sql
-- Purge 243 auto-created WhatsApp enquiries, their SLA escalations, and 243 orphan patients.

do $$
declare
  v_count int;
  v_del_escalations int := 0;
  v_del_cases int := 0;
  v_del_patients int := 0;
begin
  -- 1. Identify target WhatsApp cases
  create temp table _target_wa on commit drop as
  select c.id, c.case_no, c.patient_id
  from cases c
  where c.source_channel = 'whatsapp'
    and c.stage = 'enquiry'
    and not exists (select 1 from case_items where case_id = c.id)
    and not exists (select 1 from payments where case_id = c.id)
    and not exists (select 1 from calls where case_id = c.id)
    and not exists (select 1 from complaints where case_id = c.id);

  select count(*) into v_count from _target_wa;

  if v_count > 0 then
    -- 2. Archive before deletion
    create schema if not exists archive;
    revoke all on schema archive from caredesk_app, public, anon, authenticated;

    create table if not exists archive.wa_purge_20261102_cases as
    select c.* from cases c join _target_wa t on c.id = t.id;
    alter table archive.wa_purge_20261102_cases enable row level security;

    create table if not exists archive.wa_purge_20261102_escalations as
    select esc.* from escalations esc join _target_wa t on esc.case_id = t.id;
    alter table archive.wa_purge_20261102_escalations enable row level security;

    revoke all on all tables in schema archive from caredesk_app, public, anon, authenticated;

    -- 3. Delete escalations (NO ACTION foreign key)
    delete from escalations where case_id in (select id from _target_wa);
    get diagnostics v_del_escalations = row_count;

    -- 4. Delete cases (CASCADE removes interactions, sla_timers, case_referrals, journey/stage history)
    delete from cases where id in (select id from _target_wa);
    get diagnostics v_del_cases = row_count;

    -- 5. Delete orphan patients that were only tied to these deleted WhatsApp cases
    create temp table _target_orphan_wa_patients on commit drop as
    select distinct p.id
    from patients p
    where p.id in (select distinct patient_id from _target_wa where patient_id is not null)
      and not exists (select 1 from cases where patient_id = p.id)
      and not exists (select 1 from calls where patient_id = p.id)
      and not exists (select 1 from callbacks where patient_id = p.id)
      and not exists (select 1 from complaints where patient_id = p.id)
      and not exists (select 1 from feedback_requests where patient_id = p.id)
      and not exists (select 1 from inbound_emails where patient_id = p.id);

    create table if not exists archive.wa_purge_20261102_patients as
    select p.* from patients p join _target_orphan_wa_patients tp on p.id = tp.id;
    alter table archive.wa_purge_20261102_patients enable row level security;

    delete from patients where id in (select id from _target_orphan_wa_patients);
    get diagnostics v_del_patients = row_count;

    revoke all on all tables in schema archive from caredesk_app, public, anon, authenticated;

    raise notice 'Purged WhatsApp cases: % cases, % escalations, % patients',
      v_del_cases, v_del_escalations, v_del_patients;
  end if;
end $$;
