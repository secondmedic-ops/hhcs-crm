-- Staff split by days (user, 12 Dec 2026): in the Dispatcher's patient view a nurse / attendant line can be covered by
-- several people over its days (Nurse A 12-16 Dec, Nurse B 17-21 Dec), each a job of its own. Deployment waited for
-- EVERY job to reach the patient, so Nurse B's job held the case at D2 with the Dispatcher (and the agent's arrival
-- check for Nurse A behind it) until 17 Dec. The user chose: count only the days that have started.
-- A job "waits for its day" when its first day (IST) is still ahead AND another job on the same service line starts
-- earlier (it is a later part of a split). The first job of every line always counts, so a case can never skip
-- Deployment because its only job is dated tomorrow. Once that day comes, the job counts like any other.
-- Applied in step D1 / D2 (case_step_of(), or case_step_fields() in a database built from migrations) and in the
-- Deployment gate (case_gates_jobs()). Completion still waits for every job to be completed or returned.
-- Patched in place with a single-line pattern (CRLF in some databases). Running it again changes nothing.

create or replace function public.job_waits_for_its_day(p_job uuid) returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  d partner_deployments;
begin
  select * into d from partner_deployments where id = p_job;
  if d.id is null or d.scheduled_at is null or d.case_item_id is null then
    return false;
  end if;
  if (d.scheduled_at at time zone 'Asia/Kolkata')::date <= (now() at time zone 'Asia/Kolkata')::date then
    return false;
  end if;
  return exists (
    select 1 from partner_deployments e
    where e.case_item_id = d.case_item_id and e.id <> d.id and e.status <> 'cancelled'
      and e.scheduled_at is not null and e.scheduled_at < d.scheduled_at);
end $$;

revoke all on function public.job_waits_for_its_day(uuid) from public;
grant execute on function public.job_waits_for_its_day(uuid) to caredesk_app;

-- Deployment gate: a later part of a split whose day has not come does not hold the case
create or replace function public.case_gates_jobs(p_case uuid, p_stage case_stage, p_checks jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_sm boolean;   -- SecondMedic's own visit / sample work on the case: the field-visit checks still apply
  v_open int;
  v_keep jsonb := '[]'::jsonb;
  x jsonb;
begin
  v_sm := exists (
    select 1 from case_items i
    where i.case_id = p_case and not i.excluded and i.category in ('visit', 'lab', 'ecg', 'xray'));

  if p_stage = 'deployment' then
    -- every running job reached and confirmed with the family; a job already ended needs nothing more;
    -- a later part of a staff split whose first day is still ahead waits (20261212170000_split_staff_days_deployment)
    select count(*) into v_open
    from partner_deployments d
    where d.case_id = p_case and d.status not in ('cancelled', 'completed', 'returned')
      and (d.reached_patient_at is null or d.reached_confirmed_at is null)
      and not job_waits_for_its_day(d.id);
    for x in select value from jsonb_array_elements(p_checks) loop
      if v_sm or x->>'label' not in ('Field resource assigned', 'Geo-tagged check-in at address') then
        v_keep := v_keep || jsonb_build_array(x);
      end if;
    end loop;
    return jsonb_build_array(jsonb_build_object(
      'label', 'Every provider job at the patient, arrival confirmed with family', 'ok', v_open = 0)) || v_keep;

  elsif p_stage = 'completion' then
    select count(*) into v_open
    from partner_deployments d
    where d.case_id = p_case and d.status not in ('cancelled', 'completed', 'returned');
    for x in select value from jsonb_array_elements(p_checks) loop
      if v_sm or x->>'label' <> 'All visits completed with patient sign-off' then
        v_keep := v_keep || jsonb_build_array(x);
      end if;
    end loop;
    return jsonb_build_array(jsonb_build_object(
      'label', 'Every provider job completed or returned', 'ok', v_open = 0)) || v_keep;
  end if;

  return p_checks;
end $$;

revoke all on function public.case_gates_jobs(uuid, case_stage, jsonb) from public;

-- Steps D1 / D2: the job looked for ("first job not at the patient yet") skips a later part of a split
do $patch$
declare
  v_fn regprocedure := case
    when to_regprocedure('public.case_step_fields(uuid)') is not null
     and pg_get_functiondef('public.case_step_of(uuid)'::regprocedure) like '%case_step_fields%'
    then to_regprocedure('public.case_step_fields(uuid)')
    else to_regprocedure('public.case_step_of(uuid)') end;
  d text;
  v_old text := $o$order by (coalesce(pv.code, 'SM') in ('', 'SM')), d.created_at$o$;
  v_new text := $n$and not job_waits_for_its_day(d.id)  -- 20261212170000_split_staff_days_deployment
      $n$;
begin
  d := replace(pg_get_functiondef(v_fn), chr(13) || chr(10), chr(10));
  if position('20261212170000_split_staff_days_deployment' in d) > 0 then
    return; -- already applied
  end if;
  if (length(d) - length(replace(d, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'split_staff_days_deployment: Deployment job order not found exactly once in %', v_fn;
  end if;
  execute replace(d, v_old, v_new || v_old);
end $patch$;

-- Open Deployment cases: steps recomputed with the new rule (manual hand-offs are kept).
do $$
declare r record;
begin
  for r in select id from cases where stage = 'deployment' and not coalesce(pending_manual, false) loop
    perform refresh_case_step(r.id);
  end loop;
end $$;
