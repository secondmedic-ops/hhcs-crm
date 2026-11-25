-- Speed (25 Nov 2026): v_whatsapp_chats (WhatsApp chats screen and the sidebar "awaiting reply" badge) joined its
-- per-patient totals to its per-patient last message with a nested loop that re-read the totals once per patient
-- (493 chats = 243,000 row comparisons, ~300 ms, growing with the square of the chats). Same columns, same rows,
-- same row security (security_invoker): the totals and the last message now come from one pass with window functions,
-- as in email_threads_rows(). Only the view is replaced; no table or policy is touched.

create or replace view v_whatsapp_chats with (security_invoker = true) as
with wa as (
  select
    i.id,
    i.workspace_id,
    coalesce(i.patient_id, cs.patient_id) as patient_id,
    i.case_id,
    i.direction,
    i.actor_id,
    i.actor_label,
    i.summary,
    i.body,
    i.template_id,
    i.occurred_at,
    i.meta
  from interactions i
  left join cases cs on cs.id = i.case_id
  where i.channel = 'whatsapp'
    and coalesce(i.patient_id, cs.patient_id) is not null
),
ranked as (
  select
    w.*,
    row_number() over (partition by w.workspace_id, w.patient_id order by w.occurred_at desc, w.id desc) as rn,
    count(*) over t as message_count,
    count(*) filter (where w.direction = 'inbound') over t as inbound_count,
    count(*) filter (where w.direction = 'outbound') over t as outbound_count,
    max(w.occurred_at) over t as last_message_at,
    max(w.occurred_at) filter (where w.direction = 'inbound') over t as last_inbound_at,
    max(w.occurred_at) filter (where w.direction = 'outbound') over t as last_outbound_at
  from wa w
  window t as (partition by w.workspace_id, w.patient_id)
)
select
  p.id,
  p.id as patient_id,
  p.workspace_id,
  p.full_name as patient_name,
  p.mrn as patient_mrn,
  case when has_role('agent') then mask_mobile(p.mobile) else p.mobile end as patient_mobile,
  p.locality as patient_locality,
  p.pincode as patient_pincode,
  p.address as patient_address,
  c.id as case_id,
  c.case_no,
  c.stage as case_stage,
  c.priority,
  c.branch,
  c.services_requested,
  c.sla_state,
  c.owner_id,
  o.full_name as owner_name,
  (select min(t.due_at) from sla_timers t where t.case_id = c.id and t.status = 'running') as next_sla_due,
  (select t.policy_key from sla_timers t where t.case_id = c.id and t.status = 'running' order by t.due_at limit 1) as next_sla_key,
  r.id as last_message_id,
  r.last_message_at,
  r.direction as last_direction,
  r.summary as last_summary,
  coalesce(nullif(r.body, ''), r.summary) as last_body,
  r.actor_label as last_actor,
  coalesce(r.meta->>'delivery_status', case when r.direction = 'outbound' then 'sent' else 'received' end) as last_status,
  r.last_inbound_at,
  r.last_outbound_at,
  (r.last_inbound_at is not null and r.last_inbound_at > now() - interval '24 hours') as window_open,
  (r.direction = 'inbound') as needs_reply,
  r.inbound_count::int as inbound_count,
  r.outbound_count::int as outbound_count,
  r.message_count::int as message_count
from ranked r
join patients p on p.id = r.patient_id and p.workspace_id = r.workspace_id
left join lateral (
  select cs.*
  from cases cs
  where cs.patient_id = p.id
  order by (cs.id = r.case_id and cs.stage not in ('closed','cancelled')) desc,
           (cs.stage not in ('closed','cancelled')) desc,
           cs.created_at desc
  limit 1
) c on true
left join profiles o on o.id = c.owner_id
where r.rn = 1
  and has_role('agent','coordinator','supervisor','medical_desk','client_manager','client_clinical');

grant select on public.v_whatsapp_chats to caredesk_app;
