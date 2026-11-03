-- Migration: 20261103140000_delete_stray_whatsapp_case.sql
-- HHC-261103-00001 was opened by the old Worker from a WhatsApp message in the deploy window
-- between the case purge and the release that stopped WhatsApp auto-cases. Archive and delete it,
-- only while it is still an untouched auto-created WhatsApp enquiry.

do $$
declare
  v_case uuid;
begin
  select c.id into v_case from cases c
  where c.case_no = 'HHC-261103-00001' and c.source_channel = 'whatsapp' and c.created_by is null
    and not exists (select 1 from case_items where case_id = c.id)
    and not exists (select 1 from payments where case_id = c.id);
  if v_case is null then return; end if;

  create schema if not exists archive;
  create table if not exists archive.stray_whatsapp_case_20261103_cases as
  select * from cases where id = v_case;
  alter table archive.stray_whatsapp_case_20261103_cases enable row level security;
  create table if not exists archive.stray_whatsapp_case_20261103_interactions as
  select * from interactions where case_id = v_case;
  alter table archive.stray_whatsapp_case_20261103_interactions enable row level security;

  delete from feedback_responses r using feedback_requests f
  where f.id = r.request_id and f.case_id = v_case and f.experience = 'service';
  delete from feedback_requests where case_id = v_case and experience = 'service';
  update feedback_requests set case_id = null where case_id = v_case;
  update calls set case_id = null where case_id = v_case;
  update complaints set case_id = null where case_id = v_case;
  update inbound_emails set case_id = null where case_id = v_case;
  delete from escalations where case_id = v_case;
  delete from cases where id = v_case;

  -- the next case starts again at 00001
  if not exists (select 1 from cases) then
    delete from case_counters;
  end if;

  execute 'revoke all on all tables in schema archive from public';
  if exists (select 1 from pg_roles where rolname = 'caredesk_app') then
    execute 'revoke all on all tables in schema archive from caredesk_app';
  end if;
end $$;
