-- Speed (31 Oct 2026): the sidebar's "Email awaiting reply" badge took 1.5-8 s per load (v_email_threads) and held up
-- every screen read batched with it. Row security called can_see_case() once per e-mail row (~7,800), and each call
-- nested me_ws() / has_role() lookups. Same rules, less work:
--   1. can_see_case() reads the caller's profile once (checked against the old version: same answer for every login
--      and every case on the live data).
--   2. Helpers whose answer is the same for every row are wrapped in (select ...) so Postgres runs them once per query
--      (integration_confinement on every table that has it, interactions_read).
--   3. v_email_threads keeps its columns and stays security_invoker, but reads email_threads_rows(), which applies the
--      interactions / cases / patients / profiles read rules once per case instead of once per message.

create or replace function can_see_case(p_case uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from profiles me join cases c on c.id = p_case and c.workspace_id = me.workspace_id
    where me.id = app_uid() and me.active and (
      me.role::text in ('supervisor','medical_desk','client_manager','client_clinical','administrator')
      or (me.role::text = 'coordinator' and (
            not exists (select 1 from case_referrals r where r.case_id = c.id and r.status <> 'cancelled')
            or exists (select 1 from case_referrals r join providers pv on pv.id = r.provider_id
                        where r.case_id = c.id and pv.code = 'SM' and r.status <> 'cancelled')))
      or (me.role::text in ('coordinator','field_staff','nurse','doctor','physiotherapist') and (
            c.coordinator_id = me.id
            or exists (select 1 from discharge_assessments d where d.case_id = c.id and d.nurse_id = me.id and d.status <> 'cancelled')))
      or (me.role::text in ('agent','telecaller') and (c.owner_id = me.id or c.created_by = me.id or c.owner_id is null
                                 or (c.stage not in ('closed','cancelled') and c.created_at > now() - interval '2 days')))
      or (me.role::text in ('field_staff','phlebotomist','nurse','physiotherapist','icu_nurse','eldercare_attendant','delivery_executive','doctor')
          and exists (select 1 from assignments a where a.case_id = c.id and a.staff_id = me.id
                      and (a.status in ('assigned','en_route','started','checked_in','reached','collected','handed_to_lab')
                           or (a.status = 'completed' and a.checkout_at > now() - interval '12 hours'))))
      or (me.role::text = 'provider' and exists (select 1 from case_referrals r where r.case_id = c.id and r.provider_id = me.provider_id
                                                                         and r.status <> 'cancelled'))
      or (me.role::text = 'accounts' and (
            exists (select 1 from payments py where py.case_id = c.id)
            or c.payment_status in ('paid', 'partial', 'unpaid', 'reconciled')))
      or (me.role::text = 'lab_staff' and exists (select 1 from samples sm where sm.case_id = c.id))
    ))
$$;

-- only where the policy already exists (tables added later were never confined; that stays as it is)
do $$ declare t text; begin
  for t in select tablename from pg_policies where schemaname = 'public' and policyname = 'integration_confinement' loop
    execute format('drop policy if exists integration_confinement on public.%I', t);
    execute format('create policy integration_confinement on public.%I as restrictive for all to caredesk_app using (not (select integration_principal())) with check (not (select integration_principal()))', t);
  end loop;
end $$;

drop policy if exists interactions_read on interactions;
create policy interactions_read on interactions for select using (
  workspace_id = (select me_ws())
  and ((case_id is not null and can_see_case(case_id))
       or (case_id is null and (select has_role('agent','coordinator','supervisor','medical_desk','client_manager','client_clinical'))))
);

-- One row per patient with e-mail on the timeline, for the caller only (app_uid()). Owner rights, so the read rules are
-- written out here: interactions_read + integration_confinement, cases_read (can_see_case, once per case), patients_read
-- and profiles_read for the roles v_email_threads admits.
create or replace function email_threads_rows()
returns table (id uuid, patient_id uuid, workspace_id uuid, patient_name text, patient_mrn text, patient_email text,
  patient_mobile text, case_id uuid, case_no text, case_stage case_stage, priority text, branch text, sla_state text,
  owner_id uuid, owner_name text, last_message_id uuid, last_message_at timestamptz, last_direction text, last_subject text,
  last_body text, last_actor text, last_status text, last_inbound_at timestamptz, last_outbound_at timestamptz,
  needs_reply boolean, inbound_count int, outbound_count int, message_count int)
language sql stable security definer set search_path = public as $$
  with me as materialized (
    select me_ws() as ws,
           has_role('agent','coordinator','supervisor','medical_desk','client_manager','client_clinical') as ok,
           has_role('supervisor','medical_desk','client_manager','client_clinical') as senior,
           has_role('agent') as masked
    where not integration_principal()
  ),
  vis as materialized (
    select c.id, c.patient_id from cases c, me
    where me.ok and c.workspace_id = me.ws and (me.senior or can_see_case(c.id))
  ),
  em as (
    select i.id, i.workspace_id, coalesce(i.patient_id, v.patient_id) as patient_id, i.case_id, i.direction, i.actor_label,
      i.summary, i.body, i.occurred_at, i.meta,
      row_number() over w as rn,
      count(*) over w_all as message_count,
      count(*) filter (where i.direction = 'inbound') over w_all as inbound_count,
      count(*) filter (where i.direction = 'outbound') over w_all as outbound_count,
      max(i.occurred_at) over w_all as last_message_at,
      max(i.occurred_at) filter (where i.direction = 'inbound') over w_all as last_inbound_at,
      max(i.occurred_at) filter (where i.direction = 'outbound') over w_all as last_outbound_at
    from interactions i
    cross join me
    left join vis v on v.id = i.case_id
    where me.ok and i.channel = 'email' and i.workspace_id = me.ws
      and (v.id is not null or i.case_id is null)
      and coalesce(i.patient_id, v.patient_id) is not null
    window w as (partition by i.workspace_id, coalesce(i.patient_id, v.patient_id) order by i.occurred_at desc, i.id desc),
           w_all as (partition by i.workspace_id, coalesce(i.patient_id, v.patient_id))
  )
  select
    p.id,
    p.id,
    p.workspace_id,
    p.full_name,
    p.mrn,
    p.email,
    case when me.masked then mask_mobile(p.mobile) else p.mobile end,
    c.id,
    c.case_no,
    c.stage,
    c.priority,
    c.branch,
    c.sla_state,
    c.owner_id,
    o.full_name,
    e.id,
    e.last_message_at,
    e.direction,
    coalesce(nullif(e.meta->>'subject', ''), regexp_replace(coalesce(e.summary, ''), '^Email: ', '')),
    coalesce(nullif(e.body, ''), e.summary),
    e.actor_label,
    coalesce(e.meta->>'delivery_status', case when e.direction = 'outbound' then 'sent' else 'received' end),
    e.last_inbound_at,
    e.last_outbound_at,
    (e.direction = 'inbound'),
    e.inbound_count::int,
    e.outbound_count::int,
    e.message_count::int
  from em e
  cross join me
  join patients p on p.id = e.patient_id and p.workspace_id = e.workspace_id and p.workspace_id = me.ws
  left join lateral (
    select cs.*
    from cases cs
    where cs.patient_id = p.id and cs.id in (select v.id from vis v where v.patient_id = p.id)
    order by (cs.id = e.case_id and cs.stage not in ('closed','cancelled')) desc,
             (cs.stage not in ('closed','cancelled')) desc,
             cs.created_at desc
    limit 1
  ) c on true
  left join profiles o on o.id = c.owner_id and (o.workspace_id = me.ws or o.id = app_uid())
  where e.rn = 1
$$;

create or replace view v_email_threads with (security_invoker = true) as
  select * from email_threads_rows();

grant select on public.v_email_threads to caredesk_app;
