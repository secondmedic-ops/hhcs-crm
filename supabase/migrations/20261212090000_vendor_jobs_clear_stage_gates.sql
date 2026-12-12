-- A case served by provider jobs can leave Deployment and Completion (user, 12 Dec 2026: HHC-261209-00003 "stuck nowhere").
-- The stage gates counted only SecondMedic field-staff visits (assignments):
--   Deployment -> Completion needed "Field resource assigned" + "Geo-tagged check-in at address";
--   Completion -> Payment needed "All visits completed with patient sign-off".
-- A case whose care is a vendor's nurse, attendant, bed or equipment (partner_deployments jobs) has no such visit, so
-- after the agent confirmed every arrival (D3_done) "Move to Completion" was refused for good.
-- Now, when a case has provider jobs (not cancelled):
--   Deployment gate: "Every provider job at the patient, arrival confirmed with family" (same rule as step D3);
--   Completion gate: "Every provider job completed or returned";
--   the field-visit checks stay only when the case also has SecondMedic's own visit / sample work (a visit, lab, ECG
--   or X-ray line); a field assignment made for a case without such a line no longer holds it.
-- Cases without provider jobs keep the field-visit gates unchanged.
-- Also: a job already completed or returned needs no "Confirm reached with family" (step D3, and the gate above).
-- Both functions are patched in place (single-line patterns; CRLF in some databases). Running it again changes nothing.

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
    -- every running job reached and confirmed with the family; a job already ended needs nothing more
    select count(*) into v_open
    from partner_deployments d
    where d.case_id = p_case and d.status not in ('cancelled', 'completed', 'returned')
      and (d.reached_patient_at is null or d.reached_confirmed_at is null);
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

-- case_gates(): provider jobs replace the field-visit checks (one line, just before the result)
do $patch$
declare
  d text;
  v_old text := $o$  return jsonb_build_object('stage', c.stage, 'next', v_to, 'checks', checks,$o$;
  v_new text := $n$  if c.stage in ('deployment', 'completion') and exists (  -- 20261212090000_vendor_jobs_clear_stage_gates
    select 1 from partner_deployments jd where jd.case_id = p_case and jd.status <> 'cancelled') then
    checks := case_gates_jobs(p_case, c.stage, checks);
  end if;
$n$;
begin
  d := replace(pg_get_functiondef('public.case_gates(uuid)'::regprocedure), chr(13) || chr(10), chr(10));
  if position('20261212090000_vendor_jobs_clear_stage_gates' in d) > 0 then
    return; -- already applied
  end if;
  if (length(d) - length(replace(d, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'vendor_jobs_clear_stage_gates: result line of case_gates() not found exactly once';
  end if;
  execute replace(d, v_old, v_new || v_old);
end $patch$;

-- step D3: a job already completed or returned needs no arrival confirmation
do $patch$
declare
  v_fn regprocedure := case
    when to_regprocedure('public.case_step_fields(uuid)') is not null
     and pg_get_functiondef('public.case_step_of(uuid)'::regprocedure) like '%case_step_fields%'
    then to_regprocedure('public.case_step_fields(uuid)')
    else to_regprocedure('public.case_step_of(uuid)') end;
  d text;
  v_old text := $o$and d.reached_patient_at is not null and d.reached_confirmed_at is null$o$;
  v_new text := $n$and d.reached_patient_at is not null and d.reached_confirmed_at is null and d.status not in ('completed', 'returned')$n$;
begin
  d := replace(pg_get_functiondef(v_fn), chr(13) || chr(10), chr(10));
  if position(v_new in d) > 0 then
    return; -- already applied
  end if;
  if (length(d) - length(replace(d, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'vendor_jobs_clear_stage_gates: D3 rule not found exactly once in %', v_fn;
  end if;
  execute replace(d, v_old, v_new);
end $patch$;

-- Open Deployment cases: steps recomputed with the new D3 rule (manual hand-offs are kept).
do $$
declare r record;
begin
  for r in select id from cases where stage = 'deployment' and not coalesce(pending_manual, false) loop
    perform refresh_case_step(r.id);
  end loop;
end $$;
