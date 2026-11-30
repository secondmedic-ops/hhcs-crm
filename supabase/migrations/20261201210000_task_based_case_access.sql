-- =====================================================================
-- CareDesk CRM  |  Task-based case access: enum values
-- Hinduja Home Care Services x SecondMedic
-- Adds task stages to the case_stage enum only.
-- =====================================================================

do $$ begin
  alter type case_stage add value if not exists 'agent_task';
exception when duplicate_object then null; end $$;
do $$ begin
  alter type case_stage add value if not exists 'investigator_task';
exception when duplicate_object then null; end $$;
do $$ begin
  alter type case_stage add value if not exists 'bmm_task';
exception when duplicate_object then null; end $$;
do $$ begin
  alter type case_stage add value if not exists 'doctor_task';
exception when duplicate_object then null; end $$;
do $$ begin
  alter type case_stage add value if not exists 'field_task';
exception when duplicate_object then null; end $$
