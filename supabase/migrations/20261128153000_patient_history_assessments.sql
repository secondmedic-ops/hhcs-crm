-- Patient history can ship before the assessment-entry screen. Preserve existing assessment policies.
create table if not exists public.patient_assessments (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  patient_id uuid not null references public.patients(id) on delete cascade,
  case_id uuid not null references public.cases(id) on delete cascade,
  diagnosis jsonb not null default '{}'::jsonb,
  exam jsonb not null default '{}'::jsonb,
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now()
);

alter table public.patient_assessments enable row level security;
do $$ begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'patient_assessments' and policyname = 'patient_assessments_read') then
    create policy patient_assessments_read on public.patient_assessments for select using (
      workspace_id = me_ws() and has_role('agent','coordinator','supervisor','medical_desk') and can_see_case(case_id)
    );
  end if;
end $$;
grant select on public.patient_assessments to caredesk_app;
create index if not exists patient_assessments_patient_history on public.patient_assessments(patient_id, created_at desc);
select public.track_changes();
