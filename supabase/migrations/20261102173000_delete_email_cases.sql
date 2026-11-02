-- Migration: 20261102173000_delete_email_cases.sql
-- Delete all remaining email-sourced cases (including HHC-261102-00235),
-- delete test inbound emails and email interactions, update any historical
-- test case to source_channel = 'phone', and ensure email intake stays off.

do $$
begin
  -- 1. Archive Rahul if not already archived
  if exists (select 1 from cases where id = '19d8f91c-d4b2-40da-9139-12d0c0de7ba0') then
    create schema if not exists archive;
    create table if not exists archive.email_purge_20261102b_cases as select * from cases where false;

    insert into archive.email_purge_20261102b_cases
    select * from cases where id = '19d8f91c-d4b2-40da-9139-12d0c0de7ba0';

    delete from escalations where case_id = '19d8f91c-d4b2-40da-9139-12d0c0de7ba0';
    delete from cases where id = '19d8f91c-d4b2-40da-9139-12d0c0de7ba0';
  end if;

  -- 2. Clear remaining test inbound_emails
  delete from inbound_emails;

  -- 3. Clear remaining test email interactions
  delete from interactions where channel = 'email';

  -- 4. Update any historical test case where source_channel = 'email' to 'phone'
  update cases set source_channel = 'phone' where source_channel = 'email';

  -- 5. Permanently lock intake mode to off
  update integration_settings
  set settings = jsonb_set(settings, '{mode}', '"off"')
  where provider = 'email_intake';
end $$;
