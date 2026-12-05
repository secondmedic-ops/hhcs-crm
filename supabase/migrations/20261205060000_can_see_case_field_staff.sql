-- can_see_case for dispatcher and field_staff with provider_id (Ship 3, Dec 2026).
-- Coordinator scoping is UNCHANGED from 20261202220000 (as restored by 20261203010000):
-- own created + unrouted + SecondMedic leads + own coordinator_id + own discharge assessments.
-- Dispatcher gets exactly the coordinator's patient-data access. Field staff linked to a
-- provider keep their assigned visits and can also see their provider's cases at booking+.

create or replace function can_see_case(p_case uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from profiles me join cases c on c.id = p_case and c.workspace_id = me.workspace_id
    where me.id = app_uid() and me.active and (
      -- Senior roles always see everything
      me.role::text in ('supervisor','medical_desk','client_manager','client_clinical','administrator')
      -- Agent/telecaller: own created/owned cases, or recent unassigned
      or (me.role::text in ('agent','telecaller') and (
            c.created_by = me.id
            or c.owner_id = me.id
            or c.intake_agent_id = me.id
            or c.owner_id is null
            or (c.stage not in ('closed','cancelled') and c.created_at > now() - interval '2 days')))
      -- Coordinator / Dispatcher: cases they created + all SM cases + cases they coordinate + discharge assessments
      or (me.role::text in ('coordinator','dispatcher') and (
            c.created_by = me.id
            or not exists (select 1 from case_referrals r where r.case_id = c.id and r.status <> 'cancelled')
            or exists (select 1 from case_referrals r join providers pv on pv.id = r.provider_id
                        where r.case_id = c.id and pv.code = 'SM' and r.status <> 'cancelled')
            or c.coordinator_id = me.id
            or exists (select 1 from discharge_assessments d where d.case_id = c.id and d.nurse_id = me.id and d.status <> 'cancelled')))
      -- Field staff: assigned visits (assignments OR discharge_assessments) or provider link
      or (me.role::text in ('field_staff','phlebotomist','nurse','physiotherapist','icu_nurse','eldercare_attendant','delivery_executive','doctor')
          and (
              exists (select 1 from assignments a where a.case_id = c.id and a.staff_id = me.id
                      and (a.status in ('assigned','en_route','started','checked_in','reached','collected','handed_to_lab')
                           or (a.status = 'completed' and a.checkout_at > now() - interval '12 hours')))
              or exists (select 1 from discharge_assessments d where d.case_id = c.id and d.nurse_id = me.id and d.status <> 'cancelled')
              or (me.provider_id is not null and c.stage in ('booking','deployment','completion','payment','closure','closed')
                  and exists (select 1 from case_referrals r where r.case_id = c.id and r.provider_id = me.provider_id and r.status <> 'cancelled'))
          ))
      -- Provider (legacy / fallback)
      or (me.role::text = 'provider'
          and c.stage in ('booking','deployment','completion','payment','closure','closed')
          and exists (select 1 from case_referrals r where r.case_id = c.id and r.provider_id = me.provider_id
                                                               and r.status <> 'cancelled'))
      -- Accounts: cases with payments
      or (me.role::text = 'accounts' and (
            exists (select 1 from payments py where py.case_id = c.id)
            or c.payment_status in ('paid', 'partial', 'unpaid', 'reconciled')))
      -- Lab staff: cases with samples
      or (me.role::text = 'lab_staff' and exists (select 1 from samples sm where sm.case_id = c.id))
      -- Manual hand-off: the specific user it was handed to
      or (c.pending_manual and c.pending_with_user = me.id)
    )
  )
$$;

revoke all on function can_see_case(uuid) from public;
grant execute on function can_see_case(uuid) to caredesk_app;

select public.track_changes();