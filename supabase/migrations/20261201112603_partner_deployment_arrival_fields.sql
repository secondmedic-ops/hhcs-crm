-- Expand dependencies before the existing scan migration on fresh databases.
-- Existing production timestamps and grace settings are preserved.
alter table public.cases add column if not exists equipment_escalated_at timestamptz;
alter table public.case_items add column if not exists late_arrival_notified_at timestamptz;
alter table public.partner_deployments
  add column if not exists reached_patient_at timestamptz,
  add column if not exists confirmed_arrival_at timestamptz;
update public.workspaces
set settings = coalesce(settings, '{}'::jsonb) || '{"late_arrival_grace_minutes":30}'::jsonb
where not (coalesce(settings, '{}'::jsonb) ? 'late_arrival_grace_minutes');
