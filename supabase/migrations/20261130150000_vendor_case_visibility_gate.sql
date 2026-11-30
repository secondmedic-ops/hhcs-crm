-- Enforce strict vendor visibility gate: providers must never see any case or items while in Agent's bucket (enquiry or pricing).
-- They only gain visibility after the agent passes the case past pricing (stage moves to booking+).

create or replace function can_see_case(p_case uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from profiles me join cases c on c.id = p_case and c.workspace_id = me.workspace_id
    where me.id = app_uid() and me.active and (
      me.role::text in ('supervisor','medical_desk','client_manager','client_clinical','administrator')
      or (me.role::text in ('coordinator','agent','telecaller') and (c.created_by = me.id or c.owner_id = me.id))
      or (me.role::text = 'coordinator' and (
            not exists (select 1 from case_referrals r where r.case_id = c.id and r.status <> 'cancelled')
            or exists (select 1 from case_referrals r join providers pv on pv.id = r.provider_id
                        where r.case_id = c.id and pv.code = 'SM' and r.status <> 'cancelled')))
      or (me.role::text in ('coordinator','field_staff','nurse','doctor','physiotherapist') and (
            c.coordinator_id = me.id
            or exists (select 1 from discharge_assessments d where d.case_id = c.id and d.nurse_id = me.id and d.status <> 'cancelled')))
      or (me.role::text in ('agent','telecaller') and (c.owner_id = me.id or c.created_by = me.id or c.intake_agent_id = me.id or c.owner_id is null
                                 or (c.stage not in ('closed','cancelled') and c.created_at > now() - interval '2 days')))
      or (me.role::text in ('field_staff','phlebotomist','nurse','physiotherapist','icu_nurse','eldercare_attendant','delivery_executive','doctor')
          and exists (select 1 from assignments a where a.case_id = c.id and a.staff_id = me.id
                      and (a.status in ('assigned','en_route','started','checked_in','reached','collected','handed_to_lab')
                           or (a.status = 'completed' and a.checkout_at > now() - interval '12 hours'))))
      or (me.role::text = 'provider' and c.stage not in ('enquiry', 'pricing') and exists (select 1 from case_referrals r where r.case_id = c.id and r.provider_id = me.provider_id
                                                                         and r.status <> 'cancelled'))
      or (me.role::text = 'accounts' and (
            exists (select 1 from payments py where py.case_id = c.id)
            or c.payment_status in ('paid', 'partial', 'unpaid', 'reconciled')))
      or (me.role::text = 'lab_staff' and exists (select 1 from samples sm where sm.case_id = c.id))
    ))
$$;
grant execute on function can_see_case(uuid) to caredesk_app;
select public.track_changes();
