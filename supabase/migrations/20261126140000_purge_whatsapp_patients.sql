-- =====================================================================
-- 20261126140000_purge_whatsapp_patients.sql
-- WhatsApp intake is paused in the Worker (WHATSAPP_INTAKE_PAUSED): every incoming
-- message was opening a new patient. This removes the patients WhatsApp created:
-- no creator, at least one WhatsApp message, and nothing else tied to them (no case,
-- call, callback, complaint, e-mail, feedback request or non-WhatsApp timeline entry).
-- Copies go to the private archive schema first. Runs once (marker table).
-- =====================================================================

do $$
declare v_int int; v_pat int;
begin
  if to_regclass('archive.wa_patients_20261126_done') is not null then
    raise notice 'WhatsApp patient purge skipped: already done';
    return;
  end if;

  create temp table _wa_pat on commit drop as
  select p.id from patients p
  where p.created_by is null
    and exists (select 1 from interactions i where i.patient_id = p.id and i.channel = 'whatsapp')
    and not exists (select 1 from interactions i where i.patient_id = p.id and i.channel <> 'whatsapp')
    and not exists (select 1 from cases c where c.patient_id = p.id)
    and not exists (select 1 from calls c where c.patient_id = p.id)
    and not exists (select 1 from callbacks c where c.patient_id = p.id)
    and not exists (select 1 from complaints c where c.patient_id = p.id)
    and not exists (select 1 from inbound_emails e where e.patient_id = p.id)
    and not exists (select 1 from feedback_requests f where f.patient_id = p.id);

  create schema if not exists archive;
  create table archive.wa_patients_20261126_patients as
    select p.* from patients p join _wa_pat t on t.id = p.id;
  create table archive.wa_patients_20261126_interactions as
    select i.* from interactions i join _wa_pat t on t.id = i.patient_id;

  delete from interactions where patient_id in (select id from _wa_pat);
  get diagnostics v_int = row_count;
  delete from patients where id in (select id from _wa_pat);
  get diagnostics v_pat = row_count;

  create table archive.wa_patients_20261126_done as
    select now() done_at, v_pat patients, v_int interactions;

  execute 'revoke all on all tables in schema archive from public';
  if exists (select 1 from pg_roles where rolname = 'caredesk_app') then
    execute 'revoke all on all tables in schema archive from caredesk_app';
  end if;
  raise notice 'WhatsApp patient purge: % patients, % messages', v_pat, v_int;
end $$;
