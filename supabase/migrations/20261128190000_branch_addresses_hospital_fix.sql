-- =====================================================================
-- 20261128190000_branch_addresses_hospital_fix.sql
-- Fix: hospital cases branch addresses and set_case_requirements update
-- =====================================================================

do $$
begin
  perform rpc_on();

  -- 1. Seed branch_addresses if empty or missing Mahim / Khar
  update workspaces
  set settings = jsonb_set(
    jsonb_set(
      coalesce(settings, '{}'::jsonb),
      '{branch_addresses}',
      coalesce(settings->'branch_addresses', '{}'::jsonb),
      true
    ),
    '{branch_addresses,Mahim}',
    coalesce(settings->'branch_addresses'->'Mahim', '{"address": "P. D. Hinduja Hospital, Veer Savarkar Marg, Mahim, Mumbai", "pincode": "400016"}'::jsonb),
    true
  )
  where settings->'branch_addresses'->'Mahim' is null or settings->'branch_addresses'->'Mahim'->>'pincode' is null or settings->'branch_addresses'->'Mahim'->>'pincode' = '';

  update workspaces
  set settings = jsonb_set(
    jsonb_set(
      coalesce(settings, '{}'::jsonb),
      '{branch_addresses}',
      coalesce(settings->'branch_addresses', '{}'::jsonb),
      true
    ),
    '{branch_addresses,Khar}',
    coalesce(settings->'branch_addresses'->'Khar', '{"address": "P. D. Hinduja Hospital, Khar West, Mumbai", "pincode": "400052"}'::jsonb),
    true
  )
  where settings->'branch_addresses'->'Khar' is null or settings->'branch_addresses'->'Khar'->>'pincode' is null or settings->'branch_addresses'->'Khar'->>'pincode' = '';

  -- 2. Backfill open cases where service_location = 'hospital' and pincode is null
  update cases c
  set
    pincode = coalesce(c.pincode, w.settings->'branch_addresses'->c.branch->>'pincode'),
    address = case when c.address is null or c.address = 'P. D. Hinduja Hospital, ' || c.branch then coalesce(w.settings->'branch_addresses'->c.branch->>'address', c.address) else c.address end,
    zone_id = coalesce(c.zone_id, zone_for_pincode(c.workspace_id, coalesce(c.pincode, w.settings->'branch_addresses'->c.branch->>'pincode')))
  from workspaces w
  where c.workspace_id = w.id
    and c.service_location = 'hospital'
    and c.branch is not null
    and c.pincode is null;

  perform track_changes();
end $$;

-- 3. Update set_case_requirements to allow hospital cases to update address/pincode without changing service location
create or replace function set_case_requirements(p_case uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_dis date;
  v_start date;
  v_end date;
  v_source text;
  v_subtype text;
  v_notes text[] := '{}';
  v_srv_loc text;
  v_branch text;
  v_branch_addr jsonb;
  v_addr text;
  v_pin text;
  v_hosp_loc_id uuid;
  v_hosp_building text;
  v_hosp_floor text;
  v_hosp_ward text;
  v_hosp_room text;
  v_hosp_bed text;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  if p is null or jsonb_typeof(p) <> 'object' then raise exception 'Nothing to save'; end if;
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then raise exception 'Case not found'; end if;
  if c.stage in ('closed','cancelled') then raise exception 'Case is %; reopen it first.', c.stage; end if;

  v_dis := case when p ? 'expected_discharge_on' then parse_day(p->>'expected_discharge_on', 'Expected discharge date') else c.expected_discharge_on end;
  v_start := case when p ? 'requested_service_start_on' then parse_day(p->>'requested_service_start_on', 'Requested service start date') else c.requested_service_start_on end;
  v_end := case when p ? 'requested_service_end_on' then parse_day(p->>'requested_service_end_on', 'Requested service end date') else c.requested_service_end_on end;

  if v_start is not null and v_end is not null and v_end < v_start then
    raise exception 'Requested service end date cannot be before start date';
  end if;

  if v_dis is null and c.expected_discharge_on is not null
     and c.care_type = 'post_discharge' and c.intake_disposition = 'requirement_captured' then
    raise exception 'Enter the expected discharge date';
  end if;

  v_source := case when p ? 'source_channel' then coalesce(nullif(trim(p->>'source_channel'),''), c.source_channel) else c.source_channel end;
  v_subtype := case
    when v_source <> 'referral' then null
    when p ? 'referral_subtype' then nullif(trim(p->>'referral_subtype'), '')
    else c.referral_subtype end;

  v_srv_loc := case when p ? 'service_location' then lower(trim(p->>'service_location')) else c.service_location end;
  if v_srv_loc is not null and v_srv_loc not in ('home', 'hospital') then
    raise exception 'Service location must be Home or Hospital';
  end if;

  if v_srv_loc = 'home' then
    v_branch := null;
    v_hosp_loc_id := null;
    v_hosp_building := null;
    v_hosp_floor := null;
    v_hosp_ward := null;
    v_hosp_room := null;
    v_hosp_bed := null;
    if p ? 'address' then
      v_addr := nullif(trim(p->>'address'), '');
      v_pin := nullif(trim(p->>'pincode'), '');
    elsif c.service_location = 'hospital' then
      select address, pincode into v_addr, v_pin from patients where id = c.patient_id;
    else
      v_addr := c.address;
      v_pin := c.pincode;
    end if;
  elsif v_srv_loc = 'hospital' then
    v_branch := case when p ? 'branch' then nullif(trim(p->>'branch'), '') else c.branch end;
    if v_branch is null then
      raise exception 'Pick the hospital branch';
    end if;
    select w.settings->'branch_addresses'->v_branch into v_branch_addr
    from workspaces w where w.id = c.workspace_id;
    v_addr := coalesce(nullif(trim(p->>'address'), ''), nullif(trim(v_branch_addr->>'address'), ''), c.address, 'P. D. Hinduja Hospital, ' || v_branch);
    v_pin := coalesce(nullif(trim(p->>'pincode'), ''), nullif(trim(v_branch_addr->>'pincode'), ''), c.pincode);
    v_hosp_loc_id := case when p ? 'hospital_location_id' then nullif(p->>'hospital_location_id', '')::uuid else c.hospital_location_id end;
    v_hosp_building := case when p ? 'hospital_building' then nullif(trim(p->>'hospital_building'), '') else c.hospital_building end;
    v_hosp_floor := case when p ? 'hospital_floor' then nullif(trim(p->>'hospital_floor'), '') else c.hospital_floor end;
    v_hosp_ward := case when p ? 'hospital_ward' then nullif(trim(p->>'hospital_ward'), '') else c.hospital_ward end;
    v_hosp_room := case when p ? 'hospital_room' then nullif(trim(p->>'hospital_room'), '') else c.hospital_room end;
    v_hosp_bed := case when p ? 'hospital_bed' then nullif(trim(p->>'hospital_bed'), '') else c.hospital_bed end;
  else
    v_branch := case when p ? 'branch' then nullif(trim(p->>'branch'), '') else c.branch end;
    v_addr := c.address;
    v_pin := c.pincode;
    v_hosp_loc_id := c.hospital_location_id;
    v_hosp_building := c.hospital_building;
    v_hosp_floor := c.hospital_floor;
    v_hosp_ward := c.hospital_ward;
    v_hosp_room := c.hospital_room;
    v_hosp_bed := c.hospital_bed;
  end if;

  update cases set
    service_location = coalesce(v_srv_loc, 'home'),
    branch = v_branch,
    address = coalesce(v_addr, address),
    pincode = coalesce(v_pin, pincode),
    zone_id = case when v_pin is distinct from pincode then zone_for_pincode(workspace_id, v_pin) else zone_id end,
    hospital_location_id = v_hosp_loc_id,
    hospital_building = v_hosp_building,
    hospital_floor = v_hosp_floor,
    hospital_ward = v_hosp_ward,
    hospital_room = v_hosp_room,
    hospital_bed = v_hosp_bed,
    services_requested = case when p ? 'services_requested' then nullif(trim(p->>'services_requested'), '') else services_requested end,
    additional_info = case when p ? 'additional_info' then nullif(trim(p->>'additional_info'), '') else additional_info end,
    expected_discharge_on = v_dis,
    requested_service_start_on = v_start,
    requested_service_end_on = v_end,
    source_channel = v_source,
    referral_subtype = v_subtype
  where id = p_case;

  if v_srv_loc is distinct from c.service_location then
    v_notes := v_notes || ('location ' || v_srv_loc);
  end if;
  if v_branch is distinct from c.branch then
    v_notes := v_notes || ('branch ' || coalesce(v_branch, 'cleared'));
  end if;
  if v_dis is distinct from c.expected_discharge_on then
    v_notes := v_notes || ('expected discharge ' || coalesce(to_char(v_dis, 'DD Mon YYYY'), 'cleared'));
  end if;
  if v_start is distinct from c.requested_service_start_on then
    v_notes := v_notes || ('requested service start ' || coalesce(to_char(v_start, 'DD Mon YYYY'), 'cleared'));
  end if;
  if v_end is distinct from c.requested_service_end_on then
    v_notes := v_notes || ('requested service end ' || coalesce(to_char(v_end, 'DD Mon YYYY'), 'cleared'));
  end if;
  if v_source is distinct from c.source_channel or v_subtype is distinct from c.referral_subtype then
    v_notes := v_notes || ('source ' || v_source || coalesce(' (' || v_subtype || ')', ''));
  end if;

  if cardinality(v_notes) > 0 then
    perform log_interaction(p_case, 'system', 'internal', 'Details updated: ' || array_to_string(v_notes, ', '), null);
  end if;

  return jsonb_build_object(
    'case_id', p_case,
    'service_location', v_srv_loc,
    'branch', v_branch,
    'expected_discharge_on', v_dis,
    'requested_service_start_on', v_start,
    'requested_service_end_on', v_end,
    'source_channel', v_source,
    'referral_subtype', v_subtype
  );
end $$;
grant execute on function set_case_requirements(uuid, jsonb) to caredesk_app;
