-- Terms form details: a patient who decides for themself is not listed as their own representative; "NA" style add-ons
-- are left out of the diagnosis; the hospital UHID box stays empty while the patient only has CareDesk's own number (P-...).
create or replace function quote_terms_fields(p_case uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c cases; p patients; w workspaces; v_diag text; v_rep text; v_rel text; v_rep_mobile text;
begin
  select * into c from cases where id = p_case;
  if not found then return '{}'::jsonb; end if;
  select * into p from patients where id = c.patient_id;
  select * into w from workspaces where id = c.workspace_id;

  -- the latest bedside assessment with a diagnosis, else the coordinator's
  select concat_ws('; ', nullif(trim(a.diagnosis->>'primary'), ''),
           nullif(array_to_string(array(select trim(x) from jsonb_array_elements_text(
             case when jsonb_typeof(a.diagnosis->'secondary') = 'array' then a.diagnosis->'secondary' else '[]'::jsonb end) x where lower(trim(x)) not in ('', '-', 'na', 'n/a', 'n.a', 'n.a.', 'nil', 'none', 'no')), '; '), ''))
    into v_diag
  from patient_assessments a
  where a.case_id = p_case and coalesce(trim(a.diagnosis->>'primary'), '') <> ''
  order by a.created_at desc limit 1;

  -- the family decision maker, else the caller when someone else called for the patient
  if coalesce(trim(c.decision_maker_name), '') <> '' and lower(coalesce(trim(c.decision_maker_relation), '')) <> 'self' then
    v_rep := trim(c.decision_maker_name);
    v_rel := coalesce(nullif(nullif(trim(c.decision_maker_relation), ''), 'other'), c.decision_maker_relation_other);
    v_rep_mobile := coalesce(nullif(trim(c.decision_maker_mobile), ''), c.caller_mobile);
  elsif lower(coalesce(trim(c.caller_relation), '')) <> 'self' and coalesce(trim(c.caller_name), '') <> ''
    and lower(trim(c.caller_name)) is distinct from lower(trim(p.full_name)) then
    v_rep := trim(c.caller_name);
    v_rel := coalesce(nullif(nullif(trim(c.caller_relation), ''), 'other'), c.caller_relation_other);
    v_rep_mobile := c.caller_mobile;
  end if;

  return jsonb_strip_nulls(jsonb_build_object(
    'patient_name', nullif(trim(p.full_name), ''),
    'uhid', case when p.mrn not like 'P-%' then nullif(trim(p.mrn), '') end,
    'age_gender', nullif(concat_ws(' / ', p.age || ' years',
      case upper(left(trim(p.gender), 1)) when 'M' then 'Male' when 'F' then 'Female' when 'O' then 'Other' end), ''),
    'diagnosis', coalesce(nullif(v_diag, ''), nullif(trim(c.assessment_diagnosis), '')),
    'address', nullif(concat_ws(', ', coalesce(nullif(trim(c.address), ''), nullif(trim(p.address), '')), nullif(trim(p.landmark), ''),
      nullif(trim(p.locality), ''), nullif(trim(p.city), ''), coalesce(nullif(trim(c.pincode), ''), nullif(trim(p.pincode), ''))), ''),
    'mobile', coalesce(nullif(trim(p.mobile), ''), c.caller_mobile),
    'representative', v_rep || coalesce(' (' || initcap(replace(nullif(trim(v_rel), ''), '_', ' ')) || ')', ''),
    'representative_contact', case when v_rep is not null then nullif(concat_ws(' / ', v_rep_mobile, nullif(trim(p.email), '')), '') end,
    'alternate_contact', nullif(trim(p.alt_mobile), ''),
    'doctor', nullif(trim(c.treating_doctor), ''),
    'hcs_phone', nullif(trim(w.support_number), ''),
    'hcs_email', nullif(trim(w.support_email), '')));
end $$;
revoke all on function quote_terms_fields(uuid) from public, caredesk_app;
