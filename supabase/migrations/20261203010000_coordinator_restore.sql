-- Investigator -> Coordinator, database side. Reverse of 20261130120000_investigator_rename.sql,
-- regenerated from the current database. Renames only what says "investigator".
--   1. role value: app_role 'investigator' renamed in place to 'coordinator' (every profile and every
--      enum-typed policy/constraint follows automatically; no ADD VALUE, which cannot be used in the
--      same transaction)
--   2. columns: cases.investigator_id / investigator_rounds, hospital_locations.investigator_id,
--      v_cases output columns
--   3. data: workspace settings keys, case_handoffs.kind, assignment role text, template / matrix /
--      knowledge wording, patient_assessments source tag
--   4. functions: every function whose name, body or a parameter mentions investigator, from its live
--      definition with the word replaced (all case variants). Same signature -> CREATE OR REPLACE.
--      Renamed name or parameter -> drop old, create new, same grants.
-- Generated from the database built by all earlier migrations; nothing else is touched.

-- 1. role value (guarded so a re-run is a no-op)
do $$
begin
  if exists (
    select 1 from pg_enum e join pg_type t on t.oid = e.enumtypid
    where t.typname = 'app_role' and e.enumlabel = 'investigator'
  ) then
    alter type public.app_role rename value 'investigator' to 'coordinator';
  end if;
end $$;

-- 1b. case_stage task value (guarded). Stored RLS policies / check constraints
--     reference the enum value by OID, so they follow the rename automatically.
do $$
begin
  if exists (
    select 1 from pg_enum e join pg_type t on t.oid = e.enumtypid
    where t.typname = 'case_stage' and e.enumlabel = 'investigator_task'
  ) then
    alter type public.case_stage rename value 'investigator_task' to 'coordinator_task';
  end if;
end $$;

-- 2. columns (guarded)
do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'cases' and column_name = 'investigator_id') then
    alter table public.cases rename column investigator_id to coordinator_id;
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'cases' and column_name = 'investigator_rounds') then
    alter table public.cases rename column investigator_rounds to coordinator_rounds;
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'hospital_locations' and column_name = 'investigator_id') then
    alter table public.hospital_locations rename column investigator_id to coordinator_id;
  end if;
  if exists (select 1 from pg_constraint where conname = 'cases_investigator_id_fkey') then
    alter table public.cases rename constraint cases_investigator_id_fkey to cases_coordinator_id_fkey;
  end if;
  if exists (select 1 from pg_constraint where conname = 'hospital_locations_investigator_id_fkey') then
    alter table public.hospital_locations rename constraint hospital_locations_investigator_id_fkey to hospital_locations_coordinator_id_fkey;
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'v_cases' and column_name = 'investigator_id') then
    alter table public.v_cases rename column investigator_id to coordinator_id;
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'v_cases' and column_name = 'investigator_name') then
    alter table public.v_cases rename column investigator_name to coordinator_name;
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'v_cases' and column_name = 'needs_investigator') then
    alter table public.v_cases rename column needs_investigator to needs_coordinator;
  end if;
end $$;

-- 3. data
update public.workspaces set settings = (settings - 'investigator_round_limit' - 'default_investigator_id' - 'branch_investigators')
  || case when settings ? 'investigator_round_limit' then jsonb_build_object('coordinator_round_limit', settings->'investigator_round_limit') else '{}'::jsonb end
  || case when settings ? 'default_investigator_id' then jsonb_build_object('default_coordinator_id', settings->'default_investigator_id') else '{}'::jsonb end
  || case when settings ? 'branch_investigators' then jsonb_build_object('branch_coordinators', settings->'branch_investigators') else '{}'::jsonb end
where settings ?| array['investigator_round_limit', 'default_investigator_id', 'branch_investigators'];

alter table public.case_handoffs drop constraint if exists case_handoffs_kind_check;
update public.case_handoffs set kind = 'coordinator_changed' where kind = 'investigator_changed';
alter table public.case_handoffs add constraint case_handoffs_kind_check check (kind in ('coordinator_changed', 'review_done', 'sent_back', 'extra_round', 'review_outcome'));

update public.assignments set role = 'coordinator' where role = 'investigator';
update public.partner_deployments set assigned_person_role = 'coordinator' where assigned_person_role = 'investigator';

update public.templates set body = replace(replace(replace(replace(body, 'Homecare Patient Investigator', 'Care Coordinator'), 'INVESTIGATOR', 'COORDINATOR'), 'Investigator', 'Coordinator'), 'investigator', 'coordinator') where body ilike '%investigator%';
update public.templates set title = replace(replace(replace(replace(title, 'Homecare Patient Investigator', 'Care Coordinator'), 'INVESTIGATOR', 'COORDINATOR'), 'Investigator', 'Coordinator'), 'investigator', 'coordinator') where title ilike '%investigator%';
update public.escalation_matrix set owner_label = replace(replace(replace(replace(owner_label, 'Homecare Patient Investigator', 'Care Coordinator'), 'INVESTIGATOR', 'COORDINATOR'), 'Investigator', 'Coordinator'), 'investigator', 'coordinator') where owner_label ilike '%investigator%';
update public.service_knowledge set prep = replace(replace(replace(replace(prep, 'Homecare Patient Investigator', 'Care Coordinator'), 'INVESTIGATOR', 'COORDINATOR'), 'Investigator', 'Coordinator'), 'investigator', 'coordinator') where prep ilike '%investigator%';
update public.service_knowledge set faq = replace(replace(replace(replace(faq, 'Homecare Patient Investigator', 'Care Coordinator'), 'INVESTIGATOR', 'COORDINATOR'), 'Investigator', 'Coordinator'), 'investigator', 'coordinator') where faq ilike '%investigator%';

update public.patient_assessments
set diagnosis = jsonb_set(diagnosis, '{source}', '"coordinator_review"')
where diagnosis->>'source' = 'investigator_review';

-- 3a. cases.pending_with is a TEXT column whose check constraint still lists
--     'investigator' as a literal (enum renames do not touch text checks, and the
--     rewritten function bodies now write 'coordinator'). Move stored values, then
--     swap the constraint so both old and new holders validate.
update public.cases set pending_with = 'coordinator' where pending_with = 'investigator';
alter table public.cases drop constraint if exists cases_pending_with_check;
alter table public.cases add constraint cases_pending_with_check
  check (pending_with in ('agent', 'coordinator', 'bmm', 'doctor', 'field'));

-- 3b. RLS policies that compare the role as TEXT (enum-typed references already
--     followed the enum rename in step 1). Reparse each policy that still says
--     investigator and replace every case variant.
do $$
declare
  r record;
  q text;
  wc text;
begin
  for r in
    select schemaname, tablename, policyname, qual, with_check
    from pg_policies
    where schemaname = 'public'
      and (qual ilike '%investigator%' or with_check ilike '%investigator%')
  loop
    q := r.qual;
    wc := r.with_check;
    if q is not null then
      q := replace(replace(replace(q, 'investigator', 'coordinator'), 'Investigator', 'Coordinator'), 'INVESTIGATOR', 'COORDINATOR');
    end if;
    if wc is not null then
      wc := replace(replace(replace(wc, 'investigator', 'coordinator'), 'Investigator', 'Coordinator'), 'INVESTIGATOR', 'COORDINATOR');
    end if;
    if q is not null and wc is not null then
      execute format('alter policy %I on %I.%I using (%s) with check (%s)', r.policyname, r.schemaname, r.tablename, q, wc);
    elsif q is not null then
      execute format('alter policy %I on %I.%I using (%s)', r.policyname, r.schemaname, r.tablename, q);
    elsif wc is not null then
      execute format('alter policy %I on %I.%I with check (%s)', r.policyname, r.schemaname, r.tablename, wc);
    end if;
  end loop;
end $$;

-- 4. functions. Replace every case variant of the word in each live definition.
--    (One function per query: PGlite cannot decompile every function in a single
--    set-based statement, and per-oid iteration also handles overloads correctly.)
do $$
declare
  r record;
  def text;
begin
  -- 4a. functions whose NAME contains investigator: drop the old signature, create the new one
  for r in
    select p.oid, p.proname, pg_get_function_identity_arguments(p.oid) as args
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname like '%investigator%'
  loop
    select pg_get_functiondef(p.oid) into def from pg_proc p where p.oid = r.oid;
    execute format('drop function public.%I(%s)', r.proname, r.args);
    execute replace(replace(replace(def, 'investigator', 'coordinator'), 'Investigator', 'Coordinator'), 'INVESTIGATOR', 'COORDINATOR');
  end loop;

  -- 4b. functions whose body mentions investigator (name unchanged): CREATE OR REPLACE.
  --     If an input parameter name changes, CREATE OR REPLACE is refused, so drop + create.
  for r in
    select p.oid, p.proname,
           pg_get_function_identity_arguments(p.oid) as args,
           pg_get_function_arguments(p.oid) as argnames
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname not like '%investigator%'
  loop
    select pg_get_functiondef(p.oid) into def from pg_proc p where p.oid = r.oid;
    if def ilike '%investigator%' then
      if r.argnames ilike '%investigator%' then
        execute format('drop function public.%I(%s)', r.proname, r.args);
      end if;
      execute replace(replace(replace(def, 'investigator', 'coordinator'), 'Investigator', 'Coordinator'), 'INVESTIGATOR', 'COORDINATOR');
    end if;
  end loop;
end $$;