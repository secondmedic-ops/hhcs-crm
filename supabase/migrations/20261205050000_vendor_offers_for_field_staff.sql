-- Update vendor_offers_for to restrict for field_staff with provider_id (Ship 3, Dec 2026)

create or replace function vendor_offers_for(
  p_service uuid,
  p_zone uuid default null,
  p_day date default null
)
returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', o.id,
        'workspace_id', o.workspace_id,
        'provider_id', o.provider_id,
        'provider_name', p.name,
        'provider_code', p.code,
        'service_id', o.service_id,
        'unit', o.unit,
        'price', o.price,
        'tax_basis', o.tax_basis,
        'variant', o.variant,
        'lead_time_hours', o.lead_time_hours,
        'zone_ids', o.zone_ids,
        'note', o.note,
        'effective_from', o.effective_from,
        'effective_to', o.effective_to,
        'status', o.status
      )
      order by o.price asc, o.created_at asc
    ),
    '[]'::jsonb
  )
  from vendor_offers o
  join providers p on p.id = o.provider_id and p.active
  where o.workspace_id = me_ws()
    and o.service_id = p_service
    and o.status = 'active'
    and o.effective_from <= coalesce(p_day, (now() at time zone 'Asia/Kolkata')::date)
    and (o.effective_to is null or o.effective_to > coalesce(p_day, (now() at time zone 'Asia/Kolkata')::date))
    and (p_zone is null or o.zone_ids is null or cardinality(o.zone_ids) = 0 or p_zone = any(o.zone_ids))
    and (not ((has_role('provider') or has_role('field_staff')) and me_provider() is not null) or o.provider_id = me_provider());
$$;

revoke all on function vendor_offers_for(uuid, uuid, date) from public;
grant execute on function vendor_offers_for(uuid, uuid, date) to caredesk_app;

select public.track_changes();
