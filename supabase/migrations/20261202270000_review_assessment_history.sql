-- Assessment history from investigator reviews.
-- Investigators write their assessment in the review panel ("Assessment & diagnosis" + clinical
-- review note). investigator_complete_review stores it on cases, overwriting the previous round,
-- so it never reached patient_assessments and the case / patient Assessment history stayed empty.
-- Each completed review now adds a patient_assessments row (diagnosis.source = 'investigator_review').

create or replace function public.trg_review_to_assessment() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_by uuid := coalesce(new.requirements_reviewed_by, app_uid(), new.investigator_id);
begin
  if new.requirements_reviewed_at is null
     or new.requirements_reviewed_at is not distinct from old.requirements_reviewed_at
     or new.patient_id is null or v_by is null
     or (nullif(trim(coalesce(new.assessment_diagnosis, '')), '') is null
         and nullif(trim(coalesce(new.review_note, '')), '') is null) then
    return new;
  end if;
  insert into patient_assessments(workspace_id, patient_id, case_id, diagnosis, created_by, created_at)
  values (new.workspace_id, new.patient_id, new.id,
          jsonb_build_object('source', 'investigator_review',
                             'assessment', nullif(trim(coalesce(new.assessment_diagnosis, '')), ''),
                             'review_note', nullif(trim(coalesce(new.review_note, '')), ''),
                             'outcome', new.review_outcome),
          v_by, new.requirements_reviewed_at);
  return new;
end $$;

drop trigger if exists review_to_assessment on public.cases;
create trigger review_to_assessment after update of requirements_reviewed_at on public.cases
  for each row execute function public.trg_review_to_assessment();

-- Backfill reviews completed before this change (one row per case: the latest review).
insert into patient_assessments(workspace_id, patient_id, case_id, diagnosis, created_by, created_at)
select c.workspace_id, c.patient_id, c.id,
       jsonb_build_object('source', 'investigator_review',
                          'assessment', nullif(trim(coalesce(c.assessment_diagnosis, '')), ''),
                          'review_note', nullif(trim(coalesce(c.review_note, '')), ''),
                          'outcome', c.review_outcome),
       coalesce(c.requirements_reviewed_by, c.investigator_id), c.requirements_reviewed_at
from cases c
where c.requirements_reviewed_at is not null
  and c.patient_id is not null
  and coalesce(c.requirements_reviewed_by, c.investigator_id) is not null
  and (nullif(trim(coalesce(c.assessment_diagnosis, '')), '') is not null
       or nullif(trim(coalesce(c.review_note, '')), '') is not null)
  and not exists (select 1 from patient_assessments pa
                  where pa.case_id = c.id and pa.diagnosis->>'source' = 'investigator_review');
