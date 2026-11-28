-- Migration: 20261128140000_patient_assessments.sql
-- Patient assessments, diagnosis, and coordinator review clinical notes integration.

create table if not exists patient_assessments (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  patient_id    uuid not null references patients(id) on delete cascade,
  case_id       uuid not null references cases(id) on delete cascade,
  diagnosis     jsonb not null default '{}'::jsonb,
  exam          jsonb not null default '{}'::jsonb,
  created_by    uuid not null references profiles(id),
  created_at    timestamptz not null default now()
);

alter table patient_assessments enable row level security;

drop policy if exists patient_assessments_read on patient_assessments;
create policy patient_assessments_read on patient_assessments
  for select using (
    workspace_id = me_ws()
    and has_role('admin','administrator','supervisor','coordinator','medical_desk','agent')
    and can_see_case(case_id)
  );

drop policy if exists patient_assessments_write on patient_assessments;
create policy patient_assessments_write on patient_assessments
  for insert with check (
    workspace_id = me_ws()
    and has_role('coordinator','supervisor','medical_desk')
    and can_see_case(case_id)
  );

select public.track_changes();

-- Save patient assessment (patient details update + diagnosis assessment row + audit log with IDs only)
create or replace function save_patient_assessment(p_case uuid, p jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_pat record;
  v_diag jsonb;
begin
  if not has_role('coordinator', 'supervisor', 'medical_desk') then
    raise exception 'Only coordinators, supervisors, and medical desk can save patient assessments';
  end if;

  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  -- Update patient basic fields if provided
  if p ? 'patient' and jsonb_typeof(p->'patient') = 'object' then
    update patients set
      full_name = coalesce(nullif(trim(p->'patient'->>'full_name'), ''), full_name),
      age = coalesce(nullif(p->'patient'->>'age','')::int, age),
      gender = coalesce(nullif(trim(p->'patient'->>'gender'), ''), gender),
      mobile = coalesce(norm_mobile(nullif(p->'patient'->>'mobile','')), mobile),
      address = coalesce(nullif(trim(p->'patient'->>'address'), ''), address),
      pincode = coalesce(nullif(trim(p->'patient'->>'pincode'), ''), pincode),
      city = coalesce(nullif(trim(p->'patient'->>'city'), ''), city),
      updated_at = now()
    where id = c.patient_id;
  end if;

  -- Insert assessment row if diagnosis given
  if p ? 'diagnosis' and jsonb_typeof(p->'diagnosis') = 'object' then
    insert into patient_assessments(workspace_id, patient_id, case_id, diagnosis, created_by)
    values (c.workspace_id, c.patient_id, p_case, p->'diagnosis', app_uid());
  end if;

  insert into audit_log(workspace_id, table_name, record_id, action, changes, actor_id)
  values (c.workspace_id, 'patient_assessments', p_case, 'save_patient_assessment',
          jsonb_build_object('patient_id', c.patient_id), app_uid());

  return jsonb_build_object('ok', true, 'case_id', p_case, 'patient_id', c.patient_id);
end $$;
grant execute on function save_patient_assessment(uuid, jsonb) to caredesk_app;
revoke execute on function save_patient_assessment(uuid, jsonb) from public;

-- Update coordinator_complete_review to sync clinical_notes and enforce max length 2000
create or replace function coordinator_complete_review(p_case uuid, p jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_agent uuid;
  v_agent_name text;
  v_has_call boolean;
  v_has_visit boolean;
  v_note text;
begin
  if not has_role('coordinator') then
    raise exception 'Only coordinators can complete a case review';
  end if;

  v_note := nullif(trim(p->>'note'), '');
  if v_note is not null and length(v_note) > 2000 then
    raise exception 'Clinical notes / review note cannot exceed 2000 characters';
  end if;

  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  if c.coordinator_id is distinct from app_uid() then
    raise exception 'You are not the coordinator for this case';
  end if;

  select exists (
    select 1 from calls where case_id = p_case
  ) into v_has_call;

  select exists (
    select 1 from discharge_assessments where case_id = p_case and visited_at is not null
  ) into v_has_visit;

  if not (v_has_call or v_has_visit) then
    raise exception 'Review requires at least one call or on-site assessment logged for this case';
  end if;

  if c.intake_agent_id is not null then
    select id, full_name into v_agent, v_agent_name
    from profiles
    where id = c.intake_agent_id
      and workspace_id = c.workspace_id
      and active = true
      and role = 'agent';
  end if;

  if v_agent is null then
    select p.id, p.full_name into v_agent, v_agent_name
    from profiles p
    where p.workspace_id = c.workspace_id and p.role = 'agent' and p.active
    order by (select count(*) from cases x where x.owner_id = p.id and x.stage not in ('closed','cancelled')),
             p.full_name, p.id
    limit 1;
  end if;

  perform rpc_on();
  update cases set
    requirements_reviewed_at = now(),
    requirements_reviewed_by = app_uid(),
    review_note = v_note,
    clinical_notes = coalesce(v_note, clinical_notes),
    owner_id = v_agent
  where id = p_case;

  perform log_interaction(p_case, 'system', 'internal',
    'Coordinator review complete · handing back to agent' || coalesce(' · ' || v_agent_name, ''), null);

  if v_agent is not null then
    perform notify_user(v_agent, 'Case ' || c.case_no || ' ready for pricing',
      'Coordinator review complete – please proceed with pricing.',
      '/cases/' || p_case, 'info');
  end if;

  return jsonb_build_object('ok', true, 'owner_id', v_agent, 'reviewed_at', now());
end $$;
grant execute on function coordinator_complete_review(uuid, jsonb) to caredesk_app;
