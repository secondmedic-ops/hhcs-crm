-- Ward doctor request owner fix
-- Restores owner_id := null for doctor intake in trg_case_before_insert,
-- ensures assign_ward_coordinator sets owner_id when empty or a ward_doctor,
-- and backfills open ward requests where owner_id was set to the doctor.

-- 1. trg_case_before_insert: restore doctor_intake owner_id := null branch
create or replace function trg_case_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_code text;
  v_tz text;
  v_day date;
  v_seq int;
  v_max_existing int;
  v_prefix text;
  p record;
begin
  select code, timezone into v_code, v_tz from workspaces where id = new.workspace_id;
  v_tz := coalesce(nullif(v_tz, ''), 'Asia/Kolkata');
  v_day := (now() at time zone v_tz)::date;
  v_prefix := coalesce(nullif(v_code, ''), 'HHC') || '-' || to_char(v_day, 'YYMMDD') || '-';

  if new.case_no is null then
    -- Find highest sequence already used for this prefix on this day
    select coalesce(max(nullif(substring(case_no from '[0-9]+$'), '')::int), 0)
    into v_max_existing
    from cases
    where workspace_id = new.workspace_id
      and case_no like v_prefix || '%';

    -- Row-locked atomic increment on case_counters per (workspace_id, day)
    insert into case_counters(workspace_id, day, last_value)
    values (new.workspace_id, v_day, greatest(v_max_existing + 1, 1))
    on conflict (workspace_id, day)
    do update set last_value = greatest(case_counters.last_value + 1, v_max_existing + 1)
    returning last_value into v_seq;

    new.case_no := v_prefix || lpad(v_seq::text, 5, '0');
  end if;

  new.stage := coalesce(new.stage, 'enquiry');
  new.quote_status := coalesce(new.quote_status, 'draft');
  new.subtotal := coalesce(new.subtotal, 0);
  new.total := coalesce(new.total, 0);
  new.discount_amount := coalesce(new.discount_amount, 0);
  new.discount_pct := coalesce(new.discount_pct, 0);
  new.tax_amount := coalesce(new.tax_amount, 0);
  new.amount_collected := coalesce(new.amount_collected, 0);
  new.payment_status := coalesce(new.payment_status, 'unpaid');
  select * into p from patients where id = new.patient_id;
  if found then
    new.address := coalesce(new.address, p.address);
    new.pincode := coalesce(new.pincode, p.pincode);
    new.zone_id := coalesce(new.zone_id, p.zone_id, zone_for_pincode(new.workspace_id, coalesce(new.pincode, p.pincode)));
  end if;
  new.created_by := coalesce(new.created_by, app_uid());
  if current_setting('app.doctor_intake', true) = 'on' then
    new.owner_id := null;
  else
    new.owner_id := coalesce(new.owner_id, app_uid());
  end if;
  return new;
end $$;

-- 2. assign_ward_coordinator: reassign owner if null or ward_doctor
create or replace function assign_ward_coordinator(p_case uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare c record; v_coord uuid; v_name text; v_how text;
begin
  select id, workspace_id, coordinator_id, referring_doctor_id into c from cases where id = p_case for update;
  if not found then return null; end if;
  if c.coordinator_id is not null then return c.coordinator_id; end if;

  -- 1. the referring doctor's own coordinator
  if c.referring_doctor_id is not null then
    select p.id, p.full_name into v_coord, v_name
    from staff_reporting r
    join profiles p on p.id = r.manager_id
    where r.staff_id = c.referring_doctor_id and r.effective_to is null
      and p.workspace_id = c.workspace_id and p.role = 'coordinator' and p.active
    limit 1;
    v_how := 'the doctor''s coordinator';
  end if;

  -- 2. otherwise the active coordinator with the fewest open cases
  if v_coord is null then
    select p.id, p.full_name into v_coord, v_name
    from profiles p
    where p.workspace_id = c.workspace_id and p.role = 'coordinator' and p.active
    order by (select count(*) from cases x where x.coordinator_id = p.id and x.stage not in ('closed','cancelled')),
             p.full_name, p.id
    limit 1;
    v_how := 'fewest open cases';
  end if;
  if v_coord is null then return null; end if;

  update cases set
    coordinator_id = v_coord,
    owner_id = case when owner_id is null or exists (select 1 from profiles p where p.id = owner_id and p.role::text = 'ward_doctor') then v_coord else owner_id end
  where id = p_case;
  perform log_interaction(p_case, 'system', 'internal', 'Ward request assigned to Care Coordinator ' || v_name || ' (' || v_how || ')', null, null,
    jsonb_build_object('coordinator_id', v_coord, 'coordinator_name', v_name));
  return v_coord;
end $$;
revoke execute on function assign_ward_coordinator(uuid) from public;

-- 3. Backfill: open ward requests where owner_id is a ward_doctor profile
do $$
declare
  r record;
begin
  for r in
    select c.id, c.coordinator_id, p.full_name as coordinator_name
    from cases c
    join profiles doc on doc.id = c.owner_id and doc.role::text = 'ward_doctor'
    left join profiles p on p.id = c.coordinator_id
    where c.referring_doctor_id is not null
      and c.stage not in ('closed', 'cancelled')
    order by c.created_at
  loop
    if r.coordinator_id is not null then
      update cases set owner_id = r.coordinator_id where id = r.id;
      perform log_interaction(r.id, 'system', 'internal',
        'Ward request owner assigned to Care Coordinator ' || coalesce(r.coordinator_name, ''),
        null, null,
        jsonb_build_object('owner_id', r.coordinator_id, 'coordinator_name', r.coordinator_name));
    else
      update cases set owner_id = null where id = r.id;
      perform assign_ward_coordinator(r.id);
    end if;
  end loop;
end $$;
