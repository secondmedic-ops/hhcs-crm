-- Migration: 20261203050000_comprehensive_repair.sql
-- Comprehensive forward repair restoring full logic for create_enquiry, trg_item_price,
-- set_item_period, v_cases, set_case_task, and case_handoffs_kind_check.

-- =========================================================
-- 0. case_handoffs_kind_check: allow manual_hand_off
-- =========================================================
alter table public.case_handoffs drop constraint if exists case_handoffs_kind_check;
alter table public.case_handoffs add constraint case_handoffs_kind_check
  check (kind in ('coordinator_changed', 'review_done', 'sent_back', 'extra_round', 'review_outcome', 'manual_hand_off'));

-- =========================================================
-- 1. v_cases view (including sub-step / pending_with columns)
-- =========================================================
drop view if exists v_cases;

create view v_cases with (security_invoker = true) as
select c.id, c.workspace_id, c.case_no, c.patient_id, c.caller_name,
  case
    when c.caller_relation = 'other' and nullif(trim(c.caller_relation_other), '') is not null
      then trim(c.caller_relation_other)
    else c.caller_relation
  end as caller_relation,
  c.caller_relation_other,
  c.caller_mobile, c.source_channel, c.stage, c.priority,
  c.services_requested, c.clinical_notes, c.preferred_slot, c.booked_slot,
  c.address, c.pincode, c.zone_id, c.owner_id, c.coordinator_id,
  c.subtotal, c.discount_pct, c.discount_amount, c.tax_amount, c.total,
  c.quote_status, c.quote_template_id, c.quote_sent_at, c.booking_confirmed_at,
  c.service_completed_at, c.amount_collected, c.payment_status, c.report_status,
  c.report_delivered_at, c.feedback_rating, c.feedback_text, c.cancel_reason,
  c.reopen_reason, c.closed_at, c.closed_by, c.sla_state, c.ai_brief,
  c.created_by, c.created_at, c.updated_at, c.branch, c.additional_info,
  c.external_ref, c.intake_disposition, c.spoke_with, c.expected_discharge_on,
  c.care_type, c.validation_status, c.signoff_at, c.signoff_by_name, c.signoff_mode, c.signoff_note, c.plan_days, c.assessment_type, c.journey_state, c.journey_at,
  c.requested_service_start_on, c.referral_subtype,
  c.action_taken, c.order_status, c.patient_followup_status, c.patient_followup_due_at,
  c.patient_followup_sent_at, c.patient_followup_callback_id, c.requested_service_end_on, c.billing_type,
  c.payment_override_at, c.payment_override_reason,
  c.hospital_name, c.hospital_building, c.hospital_floor, c.hospital_block, c.hospital_ward, c.hospital_room, c.hospital_bed, c.hospital_location_id,
  c.treating_doctor, c.referring_doctor_id,
  c.review_outcome, c.send_back_reason, c.coordinator_rounds, c.extra_rounds,
  c.deliver_by, c.has_equipment, c.quote_response, c.service_location,
  c.requirements_reviewed_at, c.requirements_reviewed_by, c.review_note,
  c.intake_agent_id,
  c.on_hold,
  c.current_step, c.pending_with, c.pending_with_user, c.pending_since, c.pending_manual,
  p.full_name   as patient_name,
  p.age         as patient_age,
  p.gender      as patient_gender,
  case when has_role('agent') then mask_mobile(p.mobile) else p.mobile end as patient_mobile,
  case when has_role('agent') then mask_mobile(c.caller_mobile) else c.caller_mobile end as caller_mobile_display,
  p.locality    as patient_locality,
  p.landmark    as patient_landmark,
  p.lat         as patient_lat,
  p.lng         as patient_lng,
  p.consent_verbal_at, p.consent_digital_at,
  z.name        as zone_name,
  o.full_name   as owner_name,
  o.agent_code  as owner_code,
  co.full_name  as coordinator_name,
  (select string_agg(i.service_name, ', ' order by i.created_at) from case_items i where i.case_id = c.id and not i.excluded) as service_names,
  (select string_agg(distinct i.category, ',') from case_items i where i.case_id = c.id and not i.excluded) as service_categories,
  (select min(t.due_at) from sla_timers t where t.case_id = c.id and t.status = 'running') as next_sla_due,
  (select t.policy_key from sla_timers t where t.case_id = c.id and t.status = 'running' order by t.due_at limit 1) as next_sla_key,
  (select count(*) from escalations e where e.case_id = c.id and e.status <> 'resolved') as open_escalations,
  (select count(*) from complaints k where k.case_id = c.id and k.status in ('open','acknowledged')) as open_complaints,
  (select string_agg(pv.name, ', ' order by pv.code desc) from case_referrals r join providers pv on pv.id = r.provider_id
    where r.case_id = c.id and r.status <> 'cancelled') as provider_names,
  (select jsonb_agg(jsonb_build_object('provider', pv.name, 'code', pv.code, 'status', r.status) order by pv.code desc)
     from case_referrals r join providers pv on pv.id = r.provider_id where r.case_id = c.id and r.status <> 'cancelled') as providers_status,
  (select count(*) from case_items i where i.case_id = c.id and i.recommended) as items_recommended,
  (select count(*) from case_items i where i.case_id = c.id and not i.excluded) as items_agreed,
  case
    when c.decision_maker_relation = 'other' and nullif(trim(c.decision_maker_relation_other), '') is not null
      then trim(c.decision_maker_relation_other)
    else c.decision_maker_relation
  end as decision_maker_relation,
  c.decision_maker_relation_other,
  case when has_role('agent') then mask_mobile(c.decision_maker_mobile) else c.decision_maker_mobile end as decision_maker_mobile_display,
  doc.full_name as referring_doctor_name,
  ia.full_name  as intake_agent_name,
  rb.full_name  as requirements_reviewed_by_name,
  (c.coordinator_id is null and c.stage not in ('closed','cancelled')) as needs_coordinator,
  case_amount_due(c.id) as amount_due
from cases c
join patients p on p.id = c.patient_id
left join zones z on z.id = c.zone_id
left join profiles o on o.id = c.owner_id
left join profiles co on co.id = c.coordinator_id
left join profiles doc on doc.id = c.referring_doctor_id
left join profiles ia on ia.id = c.intake_agent_id
left join profiles rb on rb.id = c.requirements_reviewed_by;

grant select on v_cases to caredesk_app;

-- =========================================================
-- 2. trg_item_price(): full vendor pricing and equipment surcharge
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
-- 3. set_item_period(): with visit_time and returning full keys
-- =========================================================
drop function if exists set_item_period(uuid, int, date, int, text, int);
drop function if exists set_item_period(uuid, int, date, int, text, int, time);

create or replace function set_item_period(
  p_item uuid,
  p_days int,
  p_start date default null,
  p_cover int default null,
  p_shift text default null,
  p_staff_count int default null,
  p_visit_time time default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare i record; c record;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  select * into i from case_items where id = p_item;
  if not found or not can_see_case(i.case_id) then raise exception 'Item not found'; end if;
  select * into c from cases where id = i.case_id;
  if c.stage not in ('enquiry','pricing') then raise exception 'Services can only be changed during Enquiry or Pricing'; end if;
  if p_days is not null and (p_days < 1 or p_days > 365) then
    raise exception 'Service period must be 1 to 365 days';
  end if;
  if p_cover is not null and p_cover not in (1, 2) then
    raise exception 'Cover must be 1 or 2 shifts a day';
  end if;
  if p_staff_count is not null and p_staff_count < 1 then
    raise exception 'Quantity must be at least 1';
  end if;

  update case_items
  set period_days = p_days,
      service_start_on = case when p_days is null then null else coalesce(p_start, service_start_on) end,
      cover_per_day = coalesce(p_cover, cover_per_day),
      shift = coalesce(p_shift, shift),
      staff_count = coalesce(p_staff_count, staff_count),
      visit_time = coalesce(p_visit_time, visit_time)
  where id = p_item;

  select * into i from case_items where id = p_item;
  select * into c from cases where id = i.case_id;

  perform log_interaction(i.case_id, 'system', 'internal',
    'Service period: ' || i.service_name || case
      when p_days is null then ' cleared'
      else ' ' || i.period_days || ' days' || coalesce(', shift ' || i.shift, '') || coalesce(', ' || i.staff_count || ' staff', '')
           || coalesce(', visit ' || to_char(i.visit_time, 'HH24:MI'), '')
           || ', ' || to_char(i.service_start_on, 'DD Mon YYYY') || ' to ' || to_char(i.service_end_on, 'DD Mon YYYY')
    end, null);

  return jsonb_build_object(
    'id', i.id, 'item_id', i.id, 'service_name', i.service_name, 'category', i.category, 'unit', i.unit,
    'unit_price', i.unit_price, 'qty', i.qty, 'line_total', i.line_total,
    'period_days', i.period_days, 'service_start_on', i.service_start_on, 'service_end_on', i.service_end_on,
    'cover_per_day', i.cover_per_day, 'shift', i.shift, 'staff_count', i.staff_count, 'visit_time', i.visit_time,
    'subtotal', c.subtotal, 'total', c.total
  );
end $$;
grant execute on function set_item_period(uuid, int, date, int, text, int, time) to caredesk_app;

-- =========================================================
-- 4. create_enquiry(): full logic + coordinator rename + 3 Dec item fields
-- =========================================================
create or replace function create_enquiry(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_pat uuid;
  v_case uuid;
  v_no text;
  v_ws uuid := coalesce(me_ws(), (p->>'workspace_id')::uuid);
  v_branch text;
  v_discharge date;
  v_start date;
  v_end date;
  v_source text;
  v_subtype text;
  v_disp text;
  v_act text;
  v_care_type text;
  v_dm_name text;
  v_dm_rel text;
  v_dm_rel_other text;
  v_dm_mobile text;
  v_spoke_with text;
  v_val_status text;
  v_rel text;
  v_rel_other text;
  v_days jsonb := coalesce(p->'service_days', '{}'::jsonb);
  v_it jsonb;
  v_service_location text;
  v_case_address text;
  v_case_pincode text;
  v_branch_addr jsonb;
  v_hosp_name text;
  v_hosp_building text;
  v_hosp_floor text;
  v_hosp_block text;
  v_hosp_ward text;
  v_hosp_room text;
  v_hosp_bed text;
  v_hosp_loc_id uuid;
  v_hosp_typed boolean := false;
  v_pat_lookup uuid;
  v_existing_case uuid;
  v_coord uuid;
  v_intake_agent uuid;
  v_has_equipment boolean := false;
  v_equipment_items jsonb;
begin
  if not (is_ops() or is_service() or (coalesce(current_setting('app.doctor_intake', true), '') = 'on' and has_role('ward_doctor')) or coalesce(current_setting('app.email_intake', true), '') = 'on') then
    raise exception 'Not allowed for your role';
  end if;

  if coalesce(current_setting('app.doctor_intake', true), '') <> 'on'
     and coalesce(current_setting('app.email_intake', true), '') <> 'on'
     and p ? 'consent' and coalesce((p->>'consent')::boolean, false) is false then
    raise exception 'Caller verbal consent is required to create an enquiry';
  end if;

  v_discharge := parse_day(p->>'expected_discharge_on', 'Expected discharge date');
  v_start := parse_day(p->>'requested_service_start_on', 'Requested service start date');
  v_end := parse_day(p->>'requested_service_end_on', 'Requested service end date');

  if v_start is not null and v_end is not null and v_end < v_start then
    raise exception 'Requested service end date cannot be before start date';
  end if;
  if jsonb_typeof(v_days) <> 'object' then raise exception 'Service days must be given per service'; end if;
  if exists (select 1 from jsonb_each(v_days) d
              where jsonb_typeof(d.value) <> 'null'
                and (jsonb_typeof(d.value) <> 'number' or d.value::text::numeric not between 1 and 365
                     or d.value::text::numeric <> trunc(d.value::text::numeric))) then
    raise exception 'Service period must be 1 to 365 days';
  end if;

  if p ? 'items' and jsonb_typeof(p->'items') = 'array' then
    if exists (
      select 1 from jsonb_array_elements(p->'items') it
      left join services sv on sv.id = nullif(it->>'service_id', '')::uuid and sv.workspace_id = v_ws
      where it ? 'staff_count'
        and jsonb_typeof(it->'staff_count') <> 'null'
        and (jsonb_typeof(it->'staff_count') <> 'number'
             or (it->'staff_count')::text::numeric not between 1 and case when sv.category in ('equipment', 'beds') then 20 else 10 end
             or (it->'staff_count')::text::numeric <> trunc((it->'staff_count')::text::numeric))
    ) then
      raise exception 'Staff count must be 1 to 10; equipment quantity must be 1 to 20';
    end if;
    v_equipment_items := (
      select jsonb_agg(it) from jsonb_array_elements(p->'items') it
      left join services sv on sv.id = nullif(it->>'service_id', '')::uuid and sv.workspace_id = v_ws
      where sv.category in ('equipment', 'beds', 'consumables', 'icu', 'homecare')
    );
    if v_equipment_items is not null and jsonb_array_length(v_equipment_items) > 0 then
      v_has_equipment := true;
    end if;
  end if;
  if p ? 'staff_counts' and jsonb_typeof(p->'staff_counts') = 'object' then
    if exists (
      select 1 from jsonb_each(p->'staff_counts') sc
      left join services sv on sv.id = sc.key::uuid and sv.workspace_id = v_ws
      where jsonb_typeof(sc.value) <> 'null'
        and (jsonb_typeof(sc.value) <> 'number'
             or sc.value::text::numeric not between 1 and case when sv.category in ('equipment', 'beds') then 20 else 10 end
             or sc.value::text::numeric <> trunc(sc.value::text::numeric))
    ) then
      raise exception 'Staff count must be 1 to 10; equipment quantity must be 1 to 20';
    end if;
  end if;

  v_rel := nullif(trim(p->>'caller_relation'), '');
  v_rel_other := nullif(trim(p->>'caller_relation_other'), '');
  if lower(coalesce(v_rel, '')) = 'other' then
    if v_rel_other is null then
      raise exception 'Please specify the relationship when Other is selected';
    end if;
  end if;

  v_pat_lookup := nullif(p->'patient'->>'patient_id', '')::uuid;
  if v_pat_lookup is null and nullif(p->>'call_id', '') is not null then
    select patient_id into v_pat_lookup from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws;
  end if;
  if v_pat_lookup is null and nullif(p->'patient'->>'mobile', '') is not null then
    select id into v_pat_lookup from patients where workspace_id = v_ws and mobile = norm_mobile(p->'patient'->>'mobile');
  end if;

  if p ? 'service_location' then
    v_service_location := lower(nullif(trim(p->>'service_location'), ''));
    if v_service_location is null or v_service_location not in ('home', 'hospital') then
      raise exception 'Select service location: Home or Hospital';
    end if;

    if v_service_location = 'home' then
      v_case_address := coalesce(
        nullif(trim(p->'patient'->>'address'), ''),
        case when v_pat_lookup is not null then (select address from patients where id = v_pat_lookup and workspace_id = v_ws) else null end
      );
      v_case_pincode := coalesce(
        nullif(trim(p->'patient'->>'pincode'), ''),
        case when v_pat_lookup is not null then (select pincode from patients where id = v_pat_lookup and workspace_id = v_ws) else null end
      );
      v_branch := null;
      v_hosp_name := null;
      v_hosp_building := null;
      v_hosp_floor := null;
      v_hosp_block := null;
      v_hosp_ward := null;
      v_hosp_room := null;
      v_hosp_bed := null;
      v_hosp_loc_id := null;
    else
      v_branch := nullif(trim(p->>'branch'), '');
      if v_branch is null and nullif(p->>'call_id','') is not null then
        select b into v_branch from calls cl, workspaces w, jsonb_array_elements_text(coalesce(w.settings->'branches', '[]'::jsonb)) b
         where cl.id = (p->>'call_id')::uuid and w.id = cl.workspace_id and cl.department ilike '%' || b || '%' limit 1;
      end if;
      if v_branch is null then
        raise exception 'Pick the hospital branch';
      end if;

      select w.settings->'branch_addresses'->v_branch into v_branch_addr
      from workspaces w where w.id = v_ws;

      v_case_address := coalesce(nullif(trim(v_branch_addr->>'address'), ''), 'P. D. Hinduja Hospital, ' || v_branch);
      v_case_pincode := nullif(trim(v_branch_addr->>'pincode'), '');
      v_hosp_name := coalesce(nullif(trim(p->>'hospital_name'), ''), 'P. D. Hinduja Hospital, ' || v_branch);
      v_hosp_building := nullif(trim(p->>'hospital_building'), '');
      v_hosp_floor := nullif(trim(p->>'hospital_floor'), '');
      v_hosp_block := nullif(trim(p->>'hospital_block'), '');
      v_hosp_ward := nullif(trim(p->>'hospital_ward'), '');
      v_hosp_room := nullif(trim(p->>'hospital_room'), '');
      v_hosp_bed := nullif(trim(p->>'hospital_bed'), '');
      v_hosp_typed := v_hosp_building is not null or v_hosp_floor is not null or v_hosp_ward is not null
                      or v_hosp_room is not null or v_hosp_bed is not null;
      v_hosp_loc_id := case when v_hosp_typed then null else nullif(p->>'hospital_location_id', '')::uuid end;
    end if;
  else
    v_service_location := case
      when coalesce(current_setting('app.doctor_intake', true), '') = 'on' then 'hospital'
      when nullif(trim(p->>'hospital_ward'), '') is not null or nullif(trim(p->>'hospital_location_id'), '') is not null then 'hospital'
      when nullif(trim(p->>'branch'), '') is not null then 'hospital'
      else 'home'
    end;

    if v_service_location = 'hospital' then
      v_branch := nullif(trim(p->>'branch'), '');
      if v_branch is null and nullif(p->>'call_id','') is not null then
        select b into v_branch from calls cl, workspaces w, jsonb_array_elements_text(coalesce(w.settings->'branches', '[]'::jsonb)) b
         where cl.id = (p->>'call_id')::uuid and w.id = cl.workspace_id and cl.department ilike '%' || b || '%' limit 1;
      end if;
      v_branch := coalesce(v_branch, 'Mahim');
      select w.settings->'branch_addresses'->v_branch into v_branch_addr
      from workspaces w where w.id = v_ws;

      v_case_address := coalesce(nullif(trim(v_branch_addr->>'address'), ''), 'P. D. Hinduja Hospital, ' || v_branch);
      v_case_pincode := nullif(trim(v_branch_addr->>'pincode'), '');
      v_hosp_name := coalesce(nullif(trim(p->>'hospital_name'), ''), 'P. D. Hinduja Hospital, ' || v_branch);
      v_hosp_building := nullif(trim(p->>'hospital_building'), '');
      v_hosp_floor := nullif(trim(p->>'hospital_floor'), '');
      v_hosp_block := nullif(trim(p->>'hospital_block'), '');
      v_hosp_ward := nullif(trim(p->>'hospital_ward'), '');
      v_hosp_room := nullif(trim(p->>'hospital_room'), '');
      v_hosp_bed := nullif(trim(p->>'hospital_bed'), '');
      v_hosp_typed := v_hosp_building is not null or v_hosp_floor is not null or v_hosp_ward is not null
                      or v_hosp_room is not null or v_hosp_bed is not null;
      v_hosp_loc_id := case when v_hosp_typed then null else nullif(p->>'hospital_location_id', '')::uuid end;
    else
      v_branch := null;
      v_case_address := coalesce(
        nullif(trim(p->'patient'->>'address'), ''),
        case when v_pat_lookup is not null then (select address from patients where id = v_pat_lookup and workspace_id = v_ws) else null end
      );
      v_case_pincode := coalesce(
        nullif(trim(p->'patient'->>'pincode'), ''),
        case when v_pat_lookup is not null then (select pincode from patients where id = v_pat_lookup and workspace_id = v_ws) else null end
      );
      v_hosp_name := null;
      v_hosp_building := null;
      v_hosp_floor := null;
      v_hosp_block := null;
      v_hosp_ward := null;
      v_hosp_room := null;
      v_hosp_bed := null;
      v_hosp_loc_id := null;
    end if;
  end if;

  v_source := coalesce(nullif(p->>'source_channel',''), 'phone');
  v_subtype := case when v_source = 'referral' then nullif(trim(p->>'referral_subtype'), '') else null end;

  v_care_type := coalesce(nullif(trim(p->>'care_type'), ''), 'standard');
  v_disp := coalesce(nullif(trim(p->>'intake_disposition'), ''), case when v_care_type = 'post_discharge' then 'requirement_captured' else null end);
  v_act := coalesce(nullif(trim(p->>'action_taken'), ''), 'Case created');
  v_dm_name := coalesce(nullif(trim(p->>'decision_maker_name'), ''), nullif(trim(p->>'caller_name'), ''));
  v_dm_rel := coalesce(nullif(trim(p->>'decision_maker_relation'), ''), v_rel);
  v_dm_rel_other := coalesce(nullif(trim(p->>'decision_maker_relation_other'), ''), v_rel_other);
  v_dm_mobile := coalesce(norm_mobile(nullif(p->>'decision_maker_mobile', '')), norm_mobile(nullif(p->>'caller_mobile', '')));
  v_spoke_with := nullif(trim(p->>'spoke_with'), '');
  v_val_status := case when v_care_type = 'post_discharge' then 'pending' else 'not_required' end;

  if nullif(p->'patient'->>'patient_id','') is null
     and nullif(p->'patient'->>'mobile','') is null
     and nullif(trim(p->'patient'->>'full_name'),'') is null
     and nullif(p->>'call_id','') is not null then
    p := jsonb_set(p, '{patient,patient_id}', coalesce(to_jsonb((select patient_id from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws)), 'null'::jsonb));
  end if;

  if nullif(p->'patient'->>'patient_id','') is null
     and nullif(p->'patient'->>'mobile','') is null
     and nullif(p->>'call_id','') is not null then
    p := jsonb_set(p, '{patient,mobile}', coalesce(to_jsonb((select customer_number from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws)), 'null'::jsonb));
  end if;

  if nullif(p->>'caller_mobile','') is null and nullif(p->>'call_id','') is not null then
    p := p || jsonb_build_object('caller_mobile', (select customer_number from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws));
  end if;

  if v_case_address is not null and nullif(trim(p->'patient'->>'address'), '') is null then
    p := jsonb_set(p, '{patient,address}', to_jsonb(v_case_address));
    if v_case_pincode is not null and nullif(trim(p->'patient'->>'pincode'), '') is null then
      p := jsonb_set(p, '{patient,pincode}', to_jsonb(v_case_pincode));
    end if;
  end if;

  v_pat := upsert_patient(p->'patient' || jsonb_build_object('workspace_id', v_ws));

  if nullif(p->>'call_id', '') is not null then
    select case_id into v_existing_case from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws;
    if v_existing_case is not null then
      select case_no into v_no from cases where id = v_existing_case;
      return jsonb_build_object('case_id', v_existing_case, 'case_no', v_no, 'patient_id', v_pat, 'duplicate', true);
    end if;
  end if;

  if coalesce(current_setting('app.doctor_intake', true), '') <> 'on'
     and coalesce(current_setting('app.email_intake', true), '') <> 'on' then
    select id, case_no into v_existing_case, v_no
    from cases
    where workspace_id = v_ws
      and patient_id = v_pat
      and created_by = app_uid()
      and created_at > now() - interval '5 seconds'
      and caller_relation is not distinct from v_rel
      and caller_mobile is not distinct from norm_mobile(nullif(p->>'caller_mobile',''))
      and service_location is not distinct from v_service_location
    order by created_at desc
    limit 1;

    if v_existing_case is not null then
      return jsonb_build_object('case_id', v_existing_case, 'case_no', v_no, 'patient_id', v_pat, 'duplicate', true);
    end if;
  end if;

  update patients set consent_verbal_at = coalesce(consent_verbal_at, now()),
                      consent_verbal_call_id = coalesce(nullif(p->>'call_id','')::uuid, consent_verbal_call_id)
  where id = v_pat;

  v_intake_agent := case when coalesce(current_setting('app.doctor_intake', true), '') = 'on' then null else app_uid() end;

  if v_has_equipment and v_discharge is null and v_service_location is distinct from 'hospital' then
    raise exception 'Expected discharge date is required when equipment is selected';
  end if;

  perform set_config('app.routing', 'off', true);
  insert into cases(workspace_id, patient_id, caller_name, caller_relation, caller_relation_other, caller_mobile, source_channel, referral_subtype, priority,
                    services_requested, clinical_notes, additional_info, branch, preferred_slot, address, pincode, owner_id,
                    expected_discharge_on, requested_service_start_on, requested_service_end_on, intake_disposition, action_taken,
                    care_type, decision_maker_name, decision_maker_relation, decision_maker_relation_other, decision_maker_mobile, spoke_with,
                    hospital_name, hospital_building, hospital_floor, hospital_block, hospital_ward, hospital_room, hospital_bed, hospital_location_id,
                    treating_doctor, validation_status, created_by, service_location,
                    intake_agent_id, coordinator_id, deliver_by, has_equipment)
  values (v_ws, v_pat, nullif(p->>'caller_name',''), v_rel, case when lower(coalesce(v_rel,'')) = 'other' then v_rel_other else null end, norm_mobile(nullif(p->>'caller_mobile','')),
          v_source, v_subtype, 'urgent',
          nullif(p->>'services_requested',''), nullif(p->>'clinical_notes',''), nullif(p->>'additional_info',''), v_branch,
          nullif(p->>'preferred_slot','')::timestamptz,
          v_case_address, v_case_pincode,
          case when coalesce(current_setting('app.doctor_intake', true), '') = 'on' then null else coalesce(nullif(p->>'owner_id','')::uuid, app_uid()) end,
          v_discharge, v_start, v_end, v_disp, v_act,
          v_care_type, v_dm_name, v_dm_rel, case when lower(coalesce(v_dm_rel,'')) = 'other' then v_dm_rel_other else null end, v_dm_mobile, v_spoke_with,
          v_hosp_name, v_hosp_building, v_hosp_floor,
          v_hosp_block, v_hosp_ward, v_hosp_room,
          v_hosp_bed, v_hosp_loc_id, nullif(trim(p->>'treating_doctor'),''), v_val_status, app_uid(), v_service_location,
          v_intake_agent, null,
          case when v_discharge is not null then (v_discharge - interval '6 hours')::timestamptz else null end,
          v_has_equipment)
  returning id, case_no into v_case, v_no;

  if v_care_type = 'post_discharge' then
    perform sla_start(v_ws, 'validation', v_case, null, null);
  end if;

  insert into case_stage_history(case_id, from_stage, to_stage, changed_by, note) values (v_case, null, 'enquiry', app_uid(), 'Case created');
  if nullif(p->>'call_id','') is not null then
    update calls set
      case_id = v_case,
      patient_id = v_pat,
      disposition = coalesce(disposition, v_disp),
      action_taken = coalesce(action_taken, 'Case ' || v_no || ' created')
    where id = (p->>'call_id')::uuid;
    perform log_interaction(v_case, 'phone', 'inbound', 'Enquiry captured from call · case ID generated', p->>'services_requested', null, jsonb_build_object('call_id', p->>'call_id'));
  else
    perform log_interaction(v_case, 'system', 'internal', 'Case ' || v_no || ' created', p->>'services_requested', null);
  end if;

  if p ? 'items' and jsonb_typeof(p->'items') = 'array' and jsonb_array_length(p->'items') > 0 then
    for v_it in select * from jsonb_array_elements(p->'items') loop
      if nullif(v_it->>'service_id', '') is not null then
        insert into case_items(case_id, service_id, shift, staff_count, period_days, qty, visit_time, duty_location, pickup_hospital_location_id, pickup_ward, pickup_room, pickup_bed, discharge_at)
        values (v_case, (v_it->>'service_id')::uuid, nullif(v_it->>'shift', ''),
                coalesce((v_it->>'staff_count')::int, 1), nullif(v_it->>'period_days', '')::int,
                greatest(1, coalesce((v_it->>'qty')::int, 1)),
                nullif(v_it->>'visit_time', '')::time,
                nullif(v_it->>'duty_location', ''),
                nullif(v_it->>'pickup_hospital_location_id', '')::uuid,
                nullif(v_it->>'pickup_ward', ''),
                nullif(v_it->>'pickup_room', ''),
                nullif(v_it->>'pickup_bed', ''),
                parse_day(v_it->>'discharge_at', 'Discharge date'));
      end if;
    end loop;
  elsif p ? 'service_ids' and jsonb_typeof(p->'service_ids') = 'array' then
    insert into case_items(case_id, service_id, staff_count, period_days)
    select v_case, ids.sid,
           coalesce((p->'staff_counts'->>ids.sid::text)::int, 1),
           case when period_qty(sv.unit, sv.category, (v_days->>ids.sid::text)::int, 1) is not null then (v_days->>ids.sid::text)::int end
    from (select distinct (x.value #>> '{}')::uuid as sid from jsonb_array_elements(p->'service_ids') x where nullif(x.value #>> '{}', '') is not null) ids
    left join services sv on sv.id = ids.sid;
  end if;

  perform set_config('app.routing', 'on', true);
  perform route_case(v_case);
  perform recalc_case(v_case);

  if coalesce(current_setting('app.doctor_intake', true), '') <> 'on' then
    v_coord := assign_case_coordinator(v_case);
  end if;

  if v_coord is not null then
    update notifications
    set title = 'New case ' || v_no || ' forwarded for review',
        body = 'Forwarded for requirement review',
        link = '/cases/' || v_case
    where workspace_id = v_ws and user_id = v_coord and link = '/cases/' || v_case and kind = 'case_assignment';
    if not found then
      perform notify_user(v_coord, 'New case ' || v_no || ' forwarded for review',
        'Forwarded for requirement review',
        '/cases/' || v_case, 'info');
    end if;
  end if;

  return jsonb_build_object(
    'case_id', v_case,
    'case_no', v_no,
    'patient_id', v_pat,
    'coordinator_id', v_coord,
    'coordinator_name', (select full_name from profiles where id = v_coord),
    'no_coordinator', v_coord is null,
    'deliver_by', case when v_discharge is not null then (v_discharge - interval '6 hours')::timestamptz else null end,
    'has_equipment', v_has_equipment,
    'equipment_warning', case when v_has_equipment and v_discharge is not null and (v_discharge - interval '6 hours')::timestamptz <= now() + interval '2 hours' then 'Deliver by is less than 2 hours away or already past' else null end
  );
end $$;
grant execute on function create_enquiry(jsonb) to caredesk_app;

-- =========================================================
-- 5. set_case_task(): fix return(text) expression bug + coordinator task mapping
-- =========================================================
drop function if exists set_case_task(uuid, case_stage, text);

create or replace function set_case_task(p_case uuid, p_task text, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_task text := p_task;
  v_holder text;
begin
  select * into c from cases where id = p_case for update;
  if not found then
    return ('{"error": "Case not found"}')::jsonb;
  end if;

  if v_task = 'agent_task' then
    v_holder := 'agent';
  elsif v_task = 'coordinator_task' then
    v_holder := 'coordinator';
  elsif v_task = 'bmm_task' then
    v_holder := 'bmm';
  elsif v_task = 'doctor_task' then
    v_holder := 'doctor';
  elsif v_task = 'field_task' then
    v_holder := 'field';
  else
    v_holder := null;
  end if;

  if v_holder is null then
    return jsonb_build_object('error', 'Invalid task value: ' || v_task);
  end if;

  perform rpc_on();

  update cases set
    pending_with = v_holder,
    pending_manual = true,
    pending_since = now()
  where id = p_case;

  insert into case_handoffs(workspace_id, case_id, kind, from_user, to_user, note)
  values (c.workspace_id, p_case, 'manual_hand_off', app_uid(), null, 'Handed to ' || v_holder || coalesce(': ' || p_note, ''));

  perform log_interaction(p_case, 'system', 'internal', 'Handed to ' || v_holder, p_note);

  return case_step_of(p_case);
end $$;
grant execute on function set_case_task(uuid, text, text) to caredesk_app;

select public.track_changes();
