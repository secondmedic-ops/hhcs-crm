-- 20261026183000_field_staff_customer_call.sql
-- Allow field staff to call the customer directly from their visit details.
-- Exposes customer_mobile, caller_mobile, patient_mobile, caller_name, and caller_relation on v_assignments.
-- Preserves masking for the agent role.

drop view if exists v_assignments cascade;
create view v_assignments with (security_invoker = true) as
select
  a.*,
  a.id as visit_id,
  s.full_name as staff_name,
  s.phone as staff_phone,
  s.role as staff_role,
  s.provider_id as staff_provider_id,
  c.case_no,
  c.booked_slot,
  c.priority,
  c.stage,
  c.order_status,
  c.address,
  c.pincode,
  c.caller_name,
  c.caller_relation,
  case when has_role('agent') then mask_mobile(c.caller_mobile) else c.caller_mobile end as caller_mobile,
  p.full_name as patient_name,
  p.age as patient_age,
  p.gender as patient_gender,
  case when has_role('agent') then mask_mobile(p.mobile) else p.mobile end as patient_mobile,
  case when has_role('agent') then mask_mobile(p.alt_mobile) else p.alt_mobile end as patient_alt_mobile,
  case when has_role('agent') then mask_mobile(coalesce(c.caller_mobile, p.mobile)) else coalesce(c.caller_mobile, p.mobile) end as customer_mobile,
  case when has_role('agent') then mask_mobile(coalesce(c.caller_mobile, p.mobile)) else coalesce(c.caller_mobile, p.mobile) end as customer_phone,
  p.landmark,
  p.lat as patient_lat,
  p.lng as patient_lng,
  z.name as zone_name,
  (select string_agg(i.service_name, ', ') from case_items i where i.case_id = c.id) as service_names,
  lat_log.latest_log_text,
  lat_log.latest_log_at,
  lat_backup.backup_assignment_id,
  lat_backup.backup_staff_id,
  lat_backup.backup_staff_name,
  lat_backup.backup_status,
  lat_backup.backup_eta
from assignments a
join profiles s on s.id = a.staff_id
join cases c on c.id = a.case_id
join patients p on p.id = c.patient_id
left join zones z on z.id = c.zone_id
left join lateral (
  select i.summary as latest_log_text, i.occurred_at as latest_log_at
  from interactions i
  where i.case_id = c.id and i.channel = 'field'
  order by i.occurred_at desc limit 1
) lat_log on true
left join lateral (
  select b.id as backup_assignment_id, b.staff_id as backup_staff_id, bp.full_name as backup_staff_name, b.status as backup_status, b.eta as backup_eta
  from assignments b
  join profiles bp on bp.id = b.staff_id
  where b.backup_for = a.id and b.status not in ('cancelled', 'reassigned')
  order by b.assigned_at desc limit 1
) lat_backup on true;

grant select on v_assignments to caredesk_app;
