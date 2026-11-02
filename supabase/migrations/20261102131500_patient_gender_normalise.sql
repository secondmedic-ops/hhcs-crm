-- =====================================================================
-- CareDesk CRM  |  Normalise patient gender in upsert_patient
--   Re-creates upsert_patient(jsonb) with gender normalisation (v_gen)
--   so 'male' / 'female' / 'other' map to 'M' / 'F' / 'O' satisfying
--   the patients_gender_check constraint.
-- =====================================================================

create or replace function upsert_patient(p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
  v_ws uuid := coalesce(me_ws(), (p->>'workspace_id')::uuid);
  v_mob text := norm_mobile(p->>'mobile');
  v_mrn text := nullif(trim(p->>'mrn'), '');
  v_gen text := case upper(left(trim(coalesce(p->>'gender', '')), 1)) when 'M' then 'M' when 'F' then 'F' when 'O' then 'O' else null end;
begin
  if not (is_ops() or is_service() or (current_setting('app.doctor_intake', true) = 'on' and has_role('ward_doctor'))) then
    raise exception 'Not allowed for your role';
  end if;
  -- an existing patient can be referenced directly (agents never see full numbers)
  if nullif(p->>'patient_id','') is not null then
    select id into v_id from patients where id = (p->>'patient_id')::uuid and workspace_id = v_ws;
    if v_id is null then raise exception 'Patient not found'; end if;
  end if;
  if v_id is null then
    select id into v_id from patients where workspace_id = v_ws and (
      (v_mob is not null and mobile = v_mob) or
      (v_mob is null and nullif(p->>'email','') is not null and lower(email) = lower(p->>'email'))) limit 1;
  end if;
  if v_id is null then
    begin
      insert into patients(workspace_id, full_name, age, gender, mobile, alt_mobile, email, address, landmark, locality, pincode, city, lat, lng, created_by, mrn)
      values (v_ws, coalesce(nullif(p->>'full_name',''),'Unknown caller'), nullif(p->>'age','')::int, v_gen, v_mob,
              norm_mobile(nullif(p->>'alt_mobile','')), nullif(p->>'email',''), nullif(p->>'address',''), nullif(p->>'landmark',''),
              nullif(p->>'locality',''), nullif(p->>'pincode',''), coalesce(nullif(p->>'city',''),'Mumbai'),
              nullif(p->>'lat','')::float8, nullif(p->>'lng','')::float8, app_uid(), v_mrn)
      returning id into v_id;
    exception when unique_violation then
      if v_mob is not null then
        select id into v_id from patients where workspace_id = v_ws and mobile = v_mob;
      end if;
      if v_id is null and nullif(p->>'email','') is not null then
        select id into v_id from patients where workspace_id = v_ws and lower(email) = lower(p->>'email');
      end if;
      if v_id is null then raise; end if;
      update patients set
        full_name = coalesce(nullif(p->>'full_name',''), full_name),
        age = coalesce(nullif(p->>'age','')::int, age),
        gender = coalesce(v_gen, gender),
        email = coalesce(nullif(p->>'email',''), email),
        address = coalesce(nullif(p->>'address',''), address),
        landmark = coalesce(nullif(p->>'landmark',''), landmark),
        locality = coalesce(nullif(p->>'locality',''), locality),
        pincode = coalesce(nullif(p->>'pincode',''), pincode),
        lat = coalesce(nullif(p->>'lat','')::float8, lat),
        lng = coalesce(nullif(p->>'lng','')::float8, lng),
        mrn = coalesce(mrn, v_mrn)
      where id = v_id;
    end;
  else
    update patients set
      full_name = coalesce(nullif(p->>'full_name',''), full_name),
      age = coalesce(nullif(p->>'age','')::int, age),
      gender = coalesce(v_gen, gender),
      email = coalesce(nullif(p->>'email',''), email),
      address = coalesce(nullif(p->>'address',''), address),
      landmark = coalesce(nullif(p->>'landmark',''), landmark),
      locality = coalesce(nullif(p->>'locality',''), locality),
      pincode = coalesce(nullif(p->>'pincode',''), pincode),
      lat = coalesce(nullif(p->>'lat','')::float8, lat),
      lng = coalesce(nullif(p->>'lng','')::float8, lng),
      mrn = coalesce(mrn, v_mrn)
    where id = v_id;
  end if;
  return v_id;
end $$;

grant execute on function upsert_patient(jsonb) to caredesk_app;
