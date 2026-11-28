-- Patient observations (append-only notes) and extended save_patient_assessment
-- (exam vitals, relation fields, and observation entry in one call).

-- -------------------------------------------------------------------------
-- 1. patient_observations: append-only clinical observations
-- -------------------------------------------------------------------------
create table if not exists patient_observations (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  patient_id    uuid not null references patients(id) on delete cascade,
  case_id       uuid not null references cases(id) on delete cascade,
  note          text not null check (char_length(note) between 1 and 2000),
  created_by    uuid not null references profiles(id),
  created_at    timestamptz not null default now()
);

alter table patient_observations enable row level security;

drop policy if exists patient_observations_read on patient_observations;
create policy patient_observations_read on patient_observations
  for select using (
    workspace_id = me_ws()
    and has_role('admin','supervisor','coordinator','medical_desk','agent')
    and can_see_case(case_id)
  );

drop policy if exists patient_observations_write on patient_observations;
create policy patient_observations_write on patient_observations
  for insert with check (
    workspace_id = me_ws()
    and has_role('coordinator','supervisor','medical_desk')
    and can_see_case(case_id)
  );

-- No UPDATE / DELETE policies: append-only by design.

create index if not exists patient_observations_case
  on patient_observations(case_id, created_at desc);

create index if not exists patient_observations_patient
  on patient_observations(patient_id, created_at desc);

select public.track_changes();

-- -------------------------------------------------------------------------
-- 2. Extend save_patient_assessment with exam, relation, and observation
-- -------------------------------------------------------------------------
create or replace function save_patient_assessment(p_case uuid, p jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c       record;
  v_exam  jsonb;
  v_spo2  numeric;
  v_pulse numeric;
  v_bp_s  numeric;
  v_bp_d  numeric;
  v_temp  numeric;
  v_resp  numeric;
  v_note  text;
begin
  if not has_role('coordinator', 'supervisor', 'medical_desk') then
    raise exception 'Only coordinators, supervisors, and medical desk can save patient assessments';
  end if;

  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  -- ---- patient basic fields ----
  if p ? 'patient' and jsonb_typeof(p->'patient') = 'object' then
    update patients set
      full_name = coalesce(nullif(trim(p->'patient'->>'full_name'), ''), full_name),
      age       = coalesce(nullif(p->'patient'->>'age','')::int, age),
      gender    = coalesce(nullif(trim(p->'patient'->>'gender'), ''), gender),
      mobile    = coalesce(norm_mobile(nullif(p->'patient'->>'mobile','')), mobile),
      address   = coalesce(nullif(trim(p->'patient'->>'address'), ''), address),
      pincode   = coalesce(nullif(trim(p->'patient'->>'pincode'), ''), pincode),
      city      = coalesce(nullif(trim(p->'patient'->>'city'), ''), city),
      updated_at = now()
    where id = c.patient_id;
  end if;

  -- ---- relation fields on the case ----
  if p ? 'relation' and jsonb_typeof(p->'relation') = 'object' then
    update cases set
      caller_relation          = coalesce(nullif(trim(p->'relation'->>'caller_relation'), ''), caller_relation),
      decision_maker_relation  = coalesce(nullif(trim(p->'relation'->>'decision_maker_relation'), ''), decision_maker_relation)
    where id = p_case;
  end if;

  -- ---- exam vitals (range-checked) ----
  if p ? 'exam' and jsonb_typeof(p->'exam') = 'object' then
    v_exam := p->'exam';

    if v_exam->>'spo2' is not null and v_exam->>'spo2' <> '' then
      v_spo2 := (v_exam->>'spo2')::numeric;
      if v_spo2 < 0 or v_spo2 > 100 then
        raise exception 'SpO2 must be between 0 and 100';
      end if;
    end if;

    if v_exam->>'pulse' is not null and v_exam->>'pulse' <> '' then
      v_pulse := (v_exam->>'pulse')::numeric;
      if v_pulse < 20 or v_pulse > 250 then
        raise exception 'Pulse must be between 20 and 250 bpm';
      end if;
    end if;

    if v_exam->>'bp_sys' is not null and v_exam->>'bp_sys' <> '' then
      v_bp_s := (v_exam->>'bp_sys')::numeric;
      if v_bp_s < 40 or v_bp_s > 300 then
        raise exception 'Systolic BP must be between 40 and 300 mmHg';
      end if;
    end if;

    if v_exam->>'bp_dia' is not null and v_exam->>'bp_dia' <> '' then
      v_bp_d := (v_exam->>'bp_dia')::numeric;
      if v_bp_d < 40 or v_bp_d > 300 then
        raise exception 'Diastolic BP must be between 40 and 300 mmHg';
      end if;
    end if;

    if v_exam->>'temp_f' is not null and v_exam->>'temp_f' <> '' then
      v_temp := (v_exam->>'temp_f')::numeric;
      if v_temp < 90 or v_temp > 110 then
        raise exception 'Temperature must be between 90 and 110 F';
      end if;
    end if;

    if v_exam->>'resp_rate' is not null and v_exam->>'resp_rate' <> '' then
      v_resp := (v_exam->>'resp_rate')::numeric;
      if v_resp < 4 or v_resp > 60 then
        raise exception 'Respiratory rate must be between 4 and 60 breaths/min';
      end if;
    end if;

    insert into patient_assessments(workspace_id, patient_id, case_id, diagnosis, exam, created_by)
    values (c.workspace_id, c.patient_id, p_case,
            coalesce(p->'diagnosis', '{}'::jsonb),
            v_exam,
            app_uid());
  elsif p ? 'diagnosis' and jsonb_typeof(p->'diagnosis') = 'object' then
    -- diagnosis only (no exam block) — backward-compatible path
    insert into patient_assessments(workspace_id, patient_id, case_id, diagnosis, created_by)
    values (c.workspace_id, c.patient_id, p_case, p->'diagnosis', app_uid());
  end if;

  -- ---- append observation note ----
  if p ? 'observation' and jsonb_typeof(p->'observation') = 'object' then
    v_note := nullif(trim(p->'observation'->>'note'), '');
    if v_note is not null then
      if char_length(v_note) > 2000 then
        raise exception 'Observation note cannot exceed 2000 characters';
      end if;
      insert into patient_observations(workspace_id, patient_id, case_id, note, created_by)
      values (c.workspace_id, c.patient_id, p_case, v_note, app_uid());
    end if;
  end if;

  -- ---- audit: IDs only, no PHI ----
  insert into audit_log(workspace_id, table_name, record_id, action, changes, actor_id)
  values (c.workspace_id, 'patient_assessments', p_case, 'save_patient_assessment',
          jsonb_build_object('patient_id', c.patient_id, 'has_exam', p ? 'exam', 'has_relation', p ? 'relation', 'has_observation', p ? 'observation'),
          app_uid());

  return jsonb_build_object('ok', true, 'case_id', p_case, 'patient_id', c.patient_id);
end $$;
grant execute on function save_patient_assessment(uuid, jsonb) to caredesk_app;
revoke execute on function save_patient_assessment(uuid, jsonb) from public;
