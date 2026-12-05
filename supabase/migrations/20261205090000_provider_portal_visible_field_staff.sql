-- Update provider_portal_visible so field_staff with matching provider_id can see referral/jobs (Ship 3, Dec 2026)

create or replace function provider_portal_visible(p_referral uuid) returns boolean
language sql stable security definer set search_path=public as $$
 select exists(select 1 from case_referrals r join providers pv on pv.id=r.provider_id
 where r.id=p_referral and r.workspace_id=me_ws() and pv.workspace_id=me_ws() and pv.code<>'SM'
 and (has_role('supervisor','client_manager','client_clinical','medical_desk')
   or (has_role('coordinator','agent') and can_see_case(r.case_id))
   or (has_role('provider') and r.provider_id=me_provider())
   or (has_role('field_staff') and r.provider_id = me_provider())
   or (has_role('field_staff') and exists(select 1 from partner_deployments d join profiles pr on pr.id=app_uid()
      where d.referral_id=r.id and d.portal_managed and d.assigned_staff_id=app_uid()
        and pr.active and pr.provider_id=r.provider_id and pr.workspace_id=r.workspace_id))))
$$;

revoke all on function provider_portal_visible(uuid) from public;
grant execute on function provider_portal_visible(uuid) to caredesk_app;

select public.track_changes();
