-- Update vendor_offers_read RLS policy for dispatcher and field staff with provider_id (Ship 3, Dec 2026)

drop policy if exists vendor_offers_read on vendor_offers;
create policy vendor_offers_read on vendor_offers for select using (
  workspace_id = me_ws()
  and (
    has_role('agent', 'telecaller', 'coordinator', 'dispatcher', 'supervisor', 'administrator', 'admin')
    or ((has_role('provider') or has_role('field_staff')) and provider_id = me_provider())
  )
);

drop policy if exists vendor_offers_write on vendor_offers;
create policy vendor_offers_write on vendor_offers for all using (
  workspace_id = me_ws()
  and has_role('coordinator', 'dispatcher', 'supervisor', 'administrator', 'admin')
) with check (
  workspace_id = me_ws()
  and has_role('coordinator', 'dispatcher', 'supervisor', 'administrator', 'admin')
);

select public.track_changes();
