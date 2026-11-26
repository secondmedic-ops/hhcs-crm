-- Migration: 20261126200000_service_renewal.sql
-- Ship 6: Service renewal (renew_service), SQL re-pricing at today's vendor price,
-- carrying on provider leads, and renewal callback outcomes ('renewing' / 'not_renewing').

-- =========================================================
-- 1. Equipment pickup flag & callback outcome extension
-- =========================================================
alter table partner_deployments add column if not exists pickup_requested_at timestamptz;

alter table callbacks drop constraint if exists callbacks_outcome_check;
alter table callbacks add constraint callbacks_outcome_check
  check (outcome in (
    'resolved', 'follow_up', 'wrong_number', 'not_needed',
    'accepted', 'still_declined', 'collected', 'override_requested',
    'renewing', 'not_renewing'
  ));

-- =========================================================
-- 2. trg_item_price(): allow app.renewing and safe INSERT price refresh
-- =========================================================
create or replace function trg_item_price() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  s record;
  c record;
  vo record;
  v_base_rental numeric;
  v_surcharge numeric;
  v_old_service_id uuid;
  v_old_vendor_offer_id uuid;
  v_old_vendor_id uuid;
  v_old_vendor_price numeric;
  v_old_vendor_variant text;
  v_old_vendor_chosen_at timestamptz;
  v_old_vendor_chosen_by uuid;
  v_old_unit_price numeric;
  v_old_service_code text;
  v_old_service_name text;
  v_old_category text;
  v_old_unit text;
  v_old_price_version int;
  v_old_price_tax_basis text;
  v_old_priced_at timestamptz;
begin
  select * into c from cases where id = new.case_id;
  if c.stage not in ('enquiry','pricing')
     and not is_service()
     and coalesce(current_setting('app.vendor_select', true), '') <> 'on'
     and coalesce(current_setting('app.renewing', true), '') <> 'on' then
    raise exception 'Services can only be changed during Enquiry or Pricing';
  end if;

  if tg_op = 'UPDATE' then
    v_old_service_id := old.service_id;
    v_old_vendor_offer_id := old.vendor_offer_id;
    v_old_vendor_id := old.vendor_id;
    v_old_vendor_price := old.vendor_price;
    v_old_vendor_variant := old.vendor_variant;
    v_old_vendor_chosen_at := old.vendor_chosen_at;
    v_old_vendor_chosen_by := old.vendor_chosen_by;
    v_old_unit_price := old.unit_price;
    v_old_service_code := old.service_code;
    v_old_service_name := old.service_name;
    v_old_category := old.category;
    v_old_unit := old.unit;
    v_old_price_version := old.price_version;
    v_old_price_tax_basis := old.price_tax_basis;
    v_old_priced_at := old.priced_at;
  end if;

  if tg_op = 'INSERT'
     or new.service_id is distinct from v_old_service_id
     or new.vendor_offer_id is distinct from v_old_vendor_offer_id
     or new.vendor_id is distinct from v_old_vendor_id
     or coalesce(current_setting('app.price_refresh', true), '') = 'on' then

    select * into s from services where id = new.service_id and workspace_id = c.workspace_id and active;
    if not found then raise exception 'Service is not on the approved rate card'; end if;

    if new.vendor_offer_id is not null then
      select * into vo from vendor_offers where id = new.vendor_offer_id and workspace_id = c.workspace_id;
      if not found then raise exception 'Vendor offer not found'; end if;
      new.unit_price := vo.price;
      new.price_tax_basis := vo.tax_basis;
      new.vendor_price := vo.price;
      new.vendor_id := vo.provider_id;
      new.vendor_variant := vo.variant;
    elsif (new.vendor_id is not null or v_old_vendor_id is not null)
       and coalesce(current_setting('app.price_refresh', true), '') = 'on' then
      select * into vo from vendor_offers
      where workspace_id = c.workspace_id
        and provider_id = coalesce(new.vendor_id, v_old_vendor_id)
        and service_id = new.service_id
        and status = 'active'
        and ws_today(c.workspace_id) >= effective_from
        and (effective_to is null or ws_today(c.workspace_id) < effective_to)
        and (c.zone_id is null or zone_ids is null or c.zone_id = any(zone_ids))
        and (coalesce(new.vendor_variant, v_old_vendor_variant) is null
             or variant is not distinct from coalesce(new.vendor_variant, v_old_vendor_variant))
      order by price asc limit 1;
      if found then
        new.vendor_offer_id := vo.id;
        new.unit_price := vo.price;
        new.price_tax_basis := vo.tax_basis;
        new.vendor_price := vo.price;
        new.vendor_id := vo.provider_id;
        new.vendor_variant := vo.variant;
      else
        new.vendor_offer_id := null;
        new.unit_price := coalesce(v_old_vendor_price, v_old_unit_price, s.price);
        new.price_tax_basis := coalesce(v_old_price_tax_basis, s.tax_basis);
      end if;
    else
      new.unit_price := s.price;
      new.price_tax_basis := s.tax_basis;
      new.vendor_price := null;
      new.vendor_id := null;
      new.vendor_offer_id := null;
      new.vendor_variant := null;
      new.vendor_chosen_at := null;
      new.vendor_chosen_by := null;
    end if;

    new.service_code := s.code; new.service_name := s.name; new.category := s.category;
    new.unit := coalesce(new.unit, s.unit); new.price_version := s.version; new.priced_at := now();
  else
    new.unit_price := v_old_unit_price; new.service_code := v_old_service_code; new.service_name := v_old_service_name;
    new.category := v_old_category; new.unit := v_old_unit; new.price_version := v_old_price_version;
    new.price_tax_basis := v_old_price_tax_basis; new.priced_at := v_old_priced_at;
    new.vendor_offer_id := v_old_vendor_offer_id; new.vendor_id := v_old_vendor_id;
    new.vendor_price := v_old_vendor_price; new.vendor_variant := v_old_vendor_variant;
    new.vendor_chosen_at := v_old_vendor_chosen_at; new.vendor_chosen_by := v_old_vendor_chosen_by;
  end if;

  new.staff_count := greatest(1, coalesce(new.staff_count, 1));

  if new.category in ('equipment','beds') and new.period_days is not null then
    if new.service_start_on is null then
      new.service_start_on := coalesce(c.requested_service_start_on, c.expected_discharge_on, ws_today(c.workspace_id));
    end if;
    new.qty := greatest(1, coalesce(new.staff_count * period_qty(new.unit, new.category, new.period_days, new.cover_per_day), 1));
    if unit_key(new.unit) = 'day' then
      v_base_rental := new.unit_price * new.qty;
    else
      v_base_rental := round((new.unit_price / 30.0) * new.period_days, 2) * new.staff_count;
    end if;
    if new.period_days < 30 then
      v_surcharge := round(v_base_rental * 0.15, 2);
    else
      v_surcharge := 0;
    end if;
    new.surcharge := v_surcharge;
    new.line_total := v_base_rental + v_surcharge;
  else
    new.surcharge := 0;
    if new.period_days is not null then
      if new.service_start_on is null then
        new.service_start_on := coalesce(c.requested_service_start_on, c.expected_discharge_on, ws_today(c.workspace_id));
      end if;
      new.qty := new.staff_count * period_qty(new.unit, new.category, new.period_days, new.cover_per_day);
      if new.qty is null then
        raise exception '% is not charged by time: enter a quantity instead of a service period', new.service_name;
      end if;
    else
      new.service_start_on := null;
      new.qty := coalesce(new.qty, new.staff_count, 1);
    end if;
    new.line_total := new.unit_price * new.qty;
  end if;
  return new;
end $$;

-- =========================================================
-- 3. update_provider_job: allow 'returned' when pickup_requested_at is set
-- =========================================================
create or replace function update_provider_job(p_id uuid, p_event uuid, p_version int, p_action text, p jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  d partner_deployments; r case_referrals; c cases; i case_items; ev provider_fulfilment_events; pr profiles;
  v_manage boolean; v_to text; v_when timestamptz; v_end timestamptz;
  v_hash text := md5(jsonb_build_object('version', p_version, 'action', p_action, 'p', p)::text);
  v_aggregate text; v_result jsonb;
  v_pname text; v_pphone text; v_prole text; v_pstart date; v_has_person boolean;
begin
  if jsonb_typeof(p) is distinct from 'object' or p_event is null or p_version is null then
    raise exception 'Event ID and current job version are required';
  end if;
  select * into d from partner_deployments where id = p_id and workspace_id = me_ws() and portal_managed;
  if d.id is null or not provider_portal_visible(d.referral_id) or (has_role('field_staff') and d.assigned_staff_id is distinct from app_uid()) then
    raise exception 'Job not found';
  end if;
  select * into c from cases where id = d.case_id for update;
  select * into r from case_referrals where id = d.referral_id for update;
  select * into d from partner_deployments where id = p_id for update;
  v_manage := provider_portal_manage(r.id);
  if not (v_manage or (has_role('field_staff') and d.assigned_staff_id = app_uid()
     and exists(select 1 from profiles actor_profile where actor_profile.id = app_uid() and actor_profile.active and actor_profile.provider_id = r.provider_id and actor_profile.workspace_id = r.workspace_id))) then
    raise exception 'Only assigned field staff or the provider manager can update this job';
  end if;
  select * into ev from provider_fulfilment_events where deployment_id = p_id and event_id = p_event;
  if ev.id is not null then
    if ev.payload_hash <> v_hash then raise exception 'Event ID already used with different data' using errcode = '23505'; end if;
    return jsonb_build_object('id', d.id, 'version', d.version, 'status', d.status, 'duplicate', true);
  end if;
  if d.version <> p_version then raise exception 'Job changed; reload before updating' using errcode = '23505'; end if;
  if length(coalesce(p->>'note','')) > 2000 or length(coalesce(p->>'confirmed_by','')) > 200 or length(coalesce(p->>'equipment_serial','')) > 200 then
    raise exception 'Note or confirmation is too long';
  end if;
  select * into i from case_items where id = d.case_item_id;
  if p_action not in ('returned','cancelled','report_issue','resolve_issue') and
    (not exists(select 1 from providers where id = r.provider_id and active) or c.stage in ('closed','cancelled') or r.status in ('cancelled','declined','completed') or i.excluded or (c.care_type = 'post_discharge' and c.signoff_at is null)) then
    raise exception 'This job is on hold or the case is closed';
  end if;

  v_pname  := coalesce(nullif(trim(p->>'assigned_person_name'),''), d.assigned_person_name, d.staff_name);
  v_pphone := coalesce(nullif(trim(p->>'assigned_person_phone'),''), d.assigned_person_phone);
  v_prole  := coalesce(nullif(trim(p->>'assigned_person_role'),''), d.assigned_person_role);
  v_pstart := coalesce(nullif(p->>'assigned_person_start','')::date, d.assigned_person_start);
  v_has_person := (coalesce(v_pname, '') <> '' and coalesce(v_pphone, '') <> '');

  v_to := d.status;
  if p_action = 'assign' then
    if not v_manage or d.status <> 'scheduled' then raise exception 'Only a manager can assign a scheduled job'; end if;
    if nullif(p->>'assigned_staff_id','') is not null then
      select * into pr from profiles where id = (p->>'assigned_staff_id')::uuid and workspace_id = r.workspace_id and provider_id = r.provider_id and role = 'field_staff' and active for update;
      if pr.id is null then raise exception 'Choose active field staff from this provider'; end if;
      v_pname := coalesce(nullif(trim(p->>'assigned_person_name'),''), pr.full_name);
      v_pphone := coalesce(nullif(trim(p->>'assigned_person_phone'),''), pr.phone);
      v_has_person := true;
      if d.resource_type = 'staff' and exists(select 1 from partner_deployments x where x.id <> d.id and x.assigned_staff_id = pr.id and x.portal_managed
        and x.resource_type = 'staff' and x.status not in ('completed','returned','cancelled')
        and tstzrange(x.scheduled_at, x.scheduled_end, '[)') && tstzrange(d.scheduled_at, d.scheduled_end, '[)')) then
        raise exception 'This staff member already has an overlapping shift';
      end if;
    elsif not v_has_person then
      raise exception 'Enter the assigned person name and phone (or choose field staff)';
    end if;
  elsif p_action = 'reschedule' then
    if not v_manage or d.status <> 'scheduled' then raise exception 'Only a manager can reschedule a planned job'; end if;
    v_when := (p->>'scheduled_at')::timestamptz; v_end := nullif(p->>'scheduled_end','')::timestamptz;
    if v_when is null or (v_end is not null and v_end <= v_when) or (d.resource_type = 'staff' and v_end is null) then raise exception 'Choose a valid scheduled window'; end if;
    if d.assigned_staff_id is not null then perform 1 from profiles where id = d.assigned_staff_id for update; end if;
    if d.resource_type = 'staff' and exists(select 1 from partner_deployments x where x.id <> d.id and x.portal_managed and x.assigned_staff_id = d.assigned_staff_id
      and x.resource_type = 'staff' and x.status not in ('completed','returned','cancelled')
      and tstzrange(x.scheduled_at, x.scheduled_end, '[)') && tstzrange(v_when, v_end, '[)')) then
      raise exception 'This staff member already has an overlapping shift';
    end if;
  elsif p_action in ('report_issue','resolve_issue') then
    if p_action = 'resolve_issue' and not v_manage then raise exception 'A manager must resolve the issue'; end if;
    if nullif(trim(p->>'note'),'') is null then raise exception 'Record the problem or its resolution'; end if;
  elsif p_action = 'cancelled' then
    if not v_manage or nullif(trim(p->>'note'),'') is null or d.status in ('completed','returned','cancelled') then raise exception 'Manager cancellation needs a reason and an open work order'; end if;
    if d.resource_type = 'equipment' and d.status not in ('scheduled','dispatched') then raise exception 'Confirm physical equipment return instead of cancelling delivered equipment'; end if;
    if d.status not in ('scheduled','dispatched') and (nullif(trim(p->>'confirmed_by'),'') is null or not coalesce((p->>'handover_confirmed')::boolean, false)) then
      raise exception 'Confirm safe handover before stopping active care';
    end if;
    v_to := 'cancelled';
  else
    if not (
      exists(select 1 from profiles worker where worker.id = d.assigned_staff_id and worker.active and worker.role = 'field_staff' and worker.provider_id = r.provider_id and worker.workspace_id = r.workspace_id)
      or v_has_person
      or (p_action = 'returned' and v_manage)
    ) then
      raise exception 'Assign field staff from this provider with an active login (or type person name and phone) before dispatch';
    end if;
    if d.issue_open then raise exception 'Resolve the reported issue before continuing'; end if;
    if not ((p_action = 'returned' and d.resource_type = 'equipment' and d.return_required
        and (c.stage = 'cancelled' or r.status = 'cancelled' or i.excluded or d.pickup_requested_at is not null)
        and d.status in ('delivered','installed','active','completed'))
      or case d.status when 'scheduled' then p_action = 'dispatched'
         when 'dispatched' then p_action = case when d.resource_type = 'staff' then 'arrived' else 'delivered' end
         when 'arrived' then p_action = 'active' when 'delivered' then p_action = case when d.setup_required then 'installed' when d.return_required then 'active' else 'completed' end
         when 'installed' then p_action = 'active' when 'active' then p_action = 'completed'
         when 'completed' then d.return_required and p_action = 'returned' else false end) then
      raise exception 'That work-order transition is not allowed';
    end if;
    if d.resource_type = 'equipment' and p_action = 'delivered' and nullif(trim(coalesce(p->>'equipment_serial', d.equipment_serial)),'') is null then
      raise exception 'Record the equipment serial number at delivery';
    end if;
    if p_action in ('completed','returned') and (nullif(trim(p->>'confirmed_by'),'') is null or not coalesce((p->>'handover_confirmed')::boolean, false)) then
      raise exception 'Record recipient confirmation and completed handover';
    end if;
    if p_action = 'completed' and d.scheduled_end > now() then raise exception 'The scheduled service period has not ended'; end if;
    v_to := p_action;
  end if;

  perform set_config('app.provider_job', d.id::text, true);
  update partner_deployments set status = v_to, version = version + 1, updated_at = now(),
    scheduled_at = case when p_action = 'reschedule' then v_when else scheduled_at end,
    scheduled_end = case when p_action = 'reschedule' then v_end else scheduled_end end,
    assigned_staff_id = case when p_action = 'assign' and pr.id is not null then pr.id else assigned_staff_id end,
    staff_name = case when p_action = 'assign' and resource_type = 'staff' then v_pname else coalesce(v_pname, staff_name) end,
    staff_ref = case when p_action = 'assign' and resource_type = 'staff' then coalesce(pr.id::text, v_pphone) else staff_ref end,
    assigned_person_name = v_pname,
    assigned_person_phone = v_pphone,
    assigned_person_role = v_prole,
    assigned_person_start = v_pstart,
    issue_open = case p_action when 'report_issue' then true when 'resolve_issue' then false else issue_open end,
    issue_note = case when p_action in ('report_issue','resolve_issue') then trim(p->>'note') else issue_note end,
    note = coalesce(nullif(trim(p->>'note'),''), note),
    equipment_serial = case when p_action = 'delivered' then coalesce(nullif(trim(p->>'equipment_serial'),''), equipment_serial) else equipment_serial end,
    confirmed_by = case when p_action = 'completed' or (p_action = 'cancelled' and d.status not in ('scheduled','dispatched')) then trim(p->>'confirmed_by') else confirmed_by end,
    return_confirmed_by = case when p_action = 'returned' then trim(p->>'confirmed_by') else return_confirmed_by end,
    dispatched_at = case when p_action = 'dispatched' then now() else dispatched_at end,
    arrived_at = case when p_action in ('arrived','delivered') then now() else arrived_at end,
    reached_patient_at = case when p_action in ('arrived','delivered') then coalesce(reached_patient_at, now()) else reached_patient_at end,
    delivered_at = case when p_action = 'delivered' then now() else delivered_at end,
    installed_at = case when p_action = 'installed' then now() else installed_at end,
    active_from = case when p_action = 'active' then now() else active_from end,
    completed_at = case when p_action = 'completed' then now() else completed_at end,
    ended_at = case when p_action in ('returned','cancelled') or (p_action = 'completed' and not return_required) then now() else ended_at end
  where id = d.id;

  insert into provider_fulfilment_events(workspace_id, deployment_id, event_id, action, from_status, to_status, actor_id, payload_hash, note)
  values (r.workspace_id, d.id, p_event, p_action, d.status, v_to, app_uid(), v_hash, nullif(trim(p->>'note'),''));
  perform log_interaction(r.case_id, 'system', 'internal', 'Provider fulfilment: ' || p_action, nullif(trim(p->>'note'),''), null,
    jsonb_build_object('referral_id', r.id, 'deployment_id', d.id, 'status', v_to));

  if p_action = 'report_issue' then
    if c.coordinator_id is not null then
      perform notify_user(c.coordinator_id, 'Fulfilment issue ' || c.case_no, coalesce(nullif(trim(p->>'note'),''), 'Review provider job'), '/cases/' || c.id, 'warn');
    elsif c.owner_id is not null then
      perform notify_user(c.owner_id, 'Fulfilment issue ' || c.case_no, coalesce(nullif(trim(p->>'note'),''), 'Review provider job'), '/cases/' || c.id, 'warn');
    else
      perform notify_role(r.workspace_id, 'coordinator', 'Fulfilment issue ' || c.case_no, 'Review provider job', '/fulfilment', 'warn');
    end if;
  end if;
  if p_action = 'assign' then
    if pr.id is not null then
      perform notify_user(pr.id, 'Fulfilment job assigned ' || c.case_no, i.service_name, '/fulfilment', 'info');
    end if;
    if c.owner_id is not null then
      perform notify_user(c.owner_id, 'Person assigned · ' || c.case_no, coalesce(v_pname, i.service_name), '/cases/' || c.id, 'info');
    end if;
    if c.coordinator_id is not null and c.coordinator_id is distinct from c.owner_id then
      perform notify_user(c.coordinator_id, 'Person assigned · ' || c.case_no, coalesce(v_pname, i.service_name), '/cases/' || c.id, 'info');
    end if;
  end if;
  if c.coordinator_id is not null and p_action not in ('report_issue','assign') then
    perform notify_user(c.coordinator_id, 'Provider progress ' || c.case_no, p_action, '/fulfilment', 'info');
  end if;

  if c.stage not in ('closed','cancelled') and r.status not in ('completed','declined','cancelled') and p_action not in ('assign','reschedule','report_issue','cancelled') then
    v_aggregate := case when provider_fulfilment_ready(r.id, true) then 'completed'
      when exists(select 1 from partner_deployments x where x.referral_id = r.id and x.portal_managed and x.status in ('active','completed','returned')) then 'in_progress'
      when exists(select 1 from partner_deployments x where x.referral_id = r.id and x.portal_managed and x.status in ('dispatched','arrived','delivered','installed')) then 'dispatched'
      else 'scheduled' end;
    if v_aggregate <> r.status or (v_aggregate = 'in_progress' and provider_fulfilment_ready(r.id, false)) then
      perform update_referral(r.id, v_aggregate, null, null);
    end if;
  end if;
  select jsonb_build_object('id', id, 'version', version, 'status', status, 'duplicate', false) into v_result from partner_deployments where id = d.id;
  return v_result;
end $$;
grant execute on function update_provider_job(uuid, uuid, integer, text, jsonb) to caredesk_app;

-- =========================================================
-- 4. renew_service(p_case, p_items, p_days)
--    Owning agent or coordinator renews active time-based lines from day after old service_end_on,
--    keeping vendor (at today's vendor price), taking fresh price/cost snapshots, calculating SQL totals,
--    and carrying on existing provider referrals. Blocked if case_amount_due > 0.
-- =========================================================
create or replace function renew_service(p_case uuid, p_items uuid[], p_days int) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c cases;
  it case_items;
  vo vendor_offers;
  v_uid uuid := app_uid();
  v_due numeric;
  v_today date;
  v_start date;
  v_offer_id uuid;
  v_new_id uuid;
  v_created uuid[] := array[]::uuid[];
  v_selected int;
  v_cnt int := 0;
  v_total numeric;
begin
  if not has_role('agent', 'coordinator', 'supervisor') then
    raise exception 'Not allowed';
  end if;

  select * into c from cases where id = p_case and workspace_id = me_ws() for update;
  if c.id is null then
    raise exception 'Case not found';
  end if;

  if has_role('agent') and not has_role('coordinator', 'supervisor') then
    if c.owner_id is distinct from v_uid then
      raise exception 'Only the owning agent or coordinator can renew services';
    end if;
  elsif has_role('coordinator') and not has_role('supervisor') then
    if c.coordinator_id is distinct from v_uid then
      raise exception 'Only the owning agent or coordinator can renew services';
    end if;
  end if;

  if c.stage not in ('booking', 'deployment', 'completion', 'payment', 'closure') then
    raise exception 'Renewal is only available on booked or active cases';
  end if;

  v_due := case_amount_due(p_case);
  if v_due > 0 then
    raise exception 'Pending payment of ₹% must be settled or overridden by coordinator before renewal', round(v_due, 2);
  end if;

  if p_days is null or p_days < 1 or p_days > 365 then
    raise exception 'Choose renewal days between 1 and 365';
  end if;

  select count(*) into v_selected
  from (select distinct unnest(coalesce(p_items, array[]::uuid[])) as id) x;
  if v_selected = 0 then
    raise exception 'Choose at least one time-based service line to renew';
  end if;

  v_today := ws_today(c.workspace_id);

  for it in
    select * from case_items
    where case_id = p_case
      and id = any(p_items)
      and not excluded
    order by created_at, id
  loop
    if it.period_days is null or it.service_end_on is null then
      raise exception 'Only time-based services with an end date can be renewed (% is per visit/unit)', it.service_name;
    end if;
    v_cnt := v_cnt + 1;
  end loop;

  if v_cnt <> v_selected then
    raise exception 'All chosen items must be active time-based lines on this case';
  end if;

  perform set_config('app.renewing', 'on', true);
  perform set_config('app.price_refresh', 'on', true);

  for it in
    select * from case_items
    where case_id = p_case
      and id = any(p_items)
      and not excluded
    order by created_at, id
  loop
    v_start := (it.service_end_on + 1)::date;
    v_offer_id := null;
    if it.vendor_id is not null then
      select * into vo from vendor_offers
      where workspace_id = c.workspace_id
        and provider_id = it.vendor_id
        and service_id = it.service_id
        and status = 'active'
        and v_today >= effective_from
        and (effective_to is null or v_today < effective_to)
        and (it.vendor_variant is null or variant is not distinct from it.vendor_variant)
      order by
        case when c.zone_id is null or zone_ids is null or c.zone_id = any(zone_ids) then 0 else 1 end asc,
        price asc
      limit 1;
      if found then
        v_offer_id := vo.id;
      end if;
    end if;

    insert into case_items (
      case_id, service_id, shift, period_days, service_start_on,
      cover_per_day, staff_count, unit,
      vendor_id, vendor_offer_id, vendor_variant, vendor_chosen_at, vendor_chosen_by
    ) values (
      p_case, it.service_id, it.shift, p_days, v_start,
      coalesce(it.cover_per_day, 1), coalesce(it.staff_count, 1), it.unit,
      it.vendor_id, v_offer_id, coalesce(vo.variant, it.vendor_variant),
      case when it.vendor_id is not null then now() end,
      case when it.vendor_id is not null then v_uid end
    ) returning id into v_new_id;

    if it.vendor_id is not null then
      perform capture_item_cost(v_new_id, it.vendor_id, 'renewal', 'Service renewed');
    end if;

    v_created := array_append(v_created, v_new_id);
  end loop;

  perform recalc_case(p_case);
  perform refresh_payment_status(p_case);

  perform set_config('app.routing', 'on', true);
  perform route_case(p_case);

  select total into v_total from cases where id = p_case;

  perform log_interaction(
    p_case,
    'system',
    'internal',
    'Service renewed · ' || v_cnt || case when v_cnt = 1 then ' line' else ' lines' end || ' extended by ' || p_days || ' days',
    null,
    null,
    jsonb_build_object('renewed_items', v_created, 'days', p_days, 'total', v_total)
  );

  if c.coordinator_id is not null and c.coordinator_id is distinct from v_uid then
    perform notify_user(c.coordinator_id, 'Service renewed · ' || c.case_no, v_cnt || ' line(s) for ' || p_days || ' days', '/cases/' || c.id, 'info');
  end if;
  if c.owner_id is not null and c.owner_id is distinct from v_uid and c.owner_id is distinct from c.coordinator_id then
    perform notify_user(c.owner_id, 'Service renewed · ' || c.case_no, v_cnt || ' line(s) for ' || p_days || ' days', '/cases/' || c.id, 'info');
  end if;

  return jsonb_build_object(
    'case_id', p_case,
    'days', p_days,
    'created_ids', v_created,
    'total', v_total
  );
end $$;
revoke all on function renew_service(uuid, uuid[], int) from public;
grant execute on function renew_service(uuid, uuid[], int) to caredesk_app;

-- =========================================================
-- 5. callback_close: support 'renewal' callbacks ('renewing' & 'not_renewing')
-- =========================================================
create or replace function callback_close(p_id uuid, p_outcome text, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  cb callbacks;
  v_case uuid;
  c cases;
  dep record;
  u record;
  v_decline_reason text;
  v_label text;
  v_pickup_count int := 0;
  v_names constant jsonb := '{"resolved":"Resolved","follow_up":"Follow-up needed","wrong_number":"Wrong number","not_needed":"No longer needed","accepted":"Accepted","still_declined":"Still declined","collected":"Payment collected","override_requested":"Coordinator override requested","renewing":"Renewing","not_renewing":"Not renewing"}';
  v_res jsonb;
begin
  if not is_ops() then raise exception 'Not allowed'; end if;
  select * into cb from callbacks where id = p_id and workspace_id = me_ws() for update;
  if cb.id is null then raise exception 'Callback not found'; end if;
  if cb.status not in ('pending','in_progress','reached') then raise exception 'This callback is already closed'; end if;

  if cb.reason = 'persuade' then
    if p_outcome is null or p_outcome not in ('accepted', 'still_declined') then
      raise exception 'Choose accepted or still_declined for a persuade callback';
    end if;
  elsif cb.reason = 'payment' then
    if p_outcome is null or p_outcome not in ('collected', 'follow_up', 'override_requested', 'not_needed', 'wrong_number') then
      raise exception 'Choose a payment callback outcome';
    end if;
    if p_outcome in ('follow_up', 'override_requested') and coalesce(btrim(p_note), '') = '' then
      raise exception 'Add a note for follow-up or coordinator override';
    end if;
  elsif cb.reason = 'renewal' then
    if p_outcome is null or p_outcome not in ('renewing', 'not_renewing', 'resolved', 'follow_up', 'not_needed', 'wrong_number') then
      raise exception 'Choose a renewal callback outcome';
    end if;
    if p_outcome = 'follow_up' and coalesce(btrim(p_note), '') = '' then
      raise exception 'Say what follow-up is needed';
    end if;
  else
    if p_outcome is null or not (v_names ? p_outcome) or p_outcome in ('accepted', 'still_declined', 'collected', 'override_requested', 'renewing', 'not_renewing') then
      raise exception 'Choose an outcome';
    end if;
    if p_outcome = 'follow_up' and coalesce(btrim(p_note), '') = '' then
      raise exception 'Say what follow-up is needed';
    end if;
  end if;

  update callbacks set status = 'done', outcome = p_outcome, outcome_note = nullif(btrim(p_note), ''),
    completed_at = now(), completed_by = app_uid(), assigned_to = coalesce(assigned_to, app_uid()), next_attempt_at = null
  where id = p_id returning * into cb;

  v_case := cb.case_id;
  if v_case is null and cb.patient_id is not null then
    select id into v_case from cases where patient_id = cb.patient_id and stage not in ('closed','cancelled')
    order by created_at desc limit 1;
  end if;

  if cb.patient_id is not null then
    select coalesce(agent_code, full_name) into v_label from profiles where id = app_uid();
    insert into interactions (workspace_id, case_id, patient_id, channel, direction, actor_id, actor_label, summary, body, call_id)
    values (cb.workspace_id, v_case, cb.patient_id, 'note', 'internal', app_uid(), v_label,
      'Callback closed: ' || (v_names->>p_outcome), cb.outcome_note, cb.reached_call_id);
  end if;

  if cb.reason = 'persuade' and v_case is not null then
    select * into c from cases where id = v_case;
    v_decline_reason := c.quote_decline_reason;
    if c.stage = 'pricing' then
      v_res := record_quote_response(
        v_case,
        case when p_outcome = 'accepted' then 'accepted' else 'declined' end,
        case when p_outcome = 'accepted' then null else coalesce(v_decline_reason, 'other') end,
        p_note
      );
      return jsonb_build_object('id', cb.id, 'status', cb.status, 'outcome', cb.outcome, 'quote_result', v_res);
    end if;
  end if;

  if cb.reason = 'payment' and p_outcome = 'override_requested' and v_case is not null then
    select * into c from cases where id = v_case;
    if c.coordinator_id is not null then
      insert into notifications(workspace_id, user_id, kind, title, body, link)
      values (
        c.workspace_id,
        c.coordinator_id,
        'payment_override_request',
        'Payment override requested · ' || c.case_no,
        coalesce(cb.outcome_note, 'Agent requested coordinator override for pending balance.'),
        '/cases/' || c.id
      );
    end if;
  end if;

  if cb.reason = 'renewal' and v_case is not null then
    select * into c from cases where id = v_case;
    if p_outcome = 'renewing' then
      perform log_interaction(c.id, 'system', 'internal',
        'Renewal confirmed by family · ready to renew service lines', cb.outcome_note, null);
      if coalesce(c.owner_id, c.coordinator_id) is not null then
        perform notify_user(coalesce(c.owner_id, c.coordinator_id),
          'Renewal requested · ' || c.case_no, 'Open case to extend services', '/cases/' || c.id, 'info');
      end if;
      return jsonb_build_object('id', cb.id, 'status', cb.status, 'outcome', cb.outcome, 'open_case_id', c.id);
    elsif p_outcome = 'not_renewing' then
      for dep in
        select d.id, d.referral_id, cr.provider_id
        from partner_deployments d
        left join case_referrals cr on cr.id = d.referral_id
        where d.case_id = c.id
          and d.resource_type = 'equipment'
          and d.status not in ('returned', 'cancelled')
      loop
        perform set_config('app.provider_job', dep.id::text, true);
        update partner_deployments
        set return_required = true,
            pickup_requested_at = coalesce(pickup_requested_at, now()),
            note = concat_ws(' · ', nullif(note, ''), coalesce(cb.outcome_note, 'Equipment pickup scheduled (not renewing)')),
            updated_at = now()
        where id = dep.id;
        v_pickup_count := v_pickup_count + 1;

        if dep.provider_id is not null then
          for u in select id from profiles where provider_id = dep.provider_id and active loop
            perform notify_user(u.id, 'Equipment pickup · ' || c.case_no,
              'Service not renewing; complete equipment return step.', '/leads', 'warn');
          end loop;
        end if;
      end loop;

      if c.coordinator_id is not null then
        perform notify_user(c.coordinator_id, 'Service not renewing · ' || c.case_no,
          case when v_pickup_count > 0 then 'Equipment pickup scheduled via returns step.' else 'Customer not renewing; proceed to closure.' end,
          '/cases/' || c.id, 'info');
      end if;

      perform log_interaction(c.id, 'system', 'internal',
        case when v_pickup_count > 0
          then 'Customer not renewing · equipment pickup scheduled (' || v_pickup_count || ' unit(s))'
          else 'Customer not renewing · no pending equipment pickup' end,
        cb.outcome_note, null);

      return jsonb_build_object('id', cb.id, 'status', cb.status, 'outcome', cb.outcome, 'pickup_scheduled', v_pickup_count);
    end if;
  end if;

  return jsonb_build_object('id', cb.id, 'status', cb.status, 'outcome', cb.outcome);
end $$;
grant execute on function callback_close(uuid, text, text) to caredesk_app;

select public.track_changes();
