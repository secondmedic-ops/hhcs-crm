-- Allow contact centre agents (is_ops) to assign custom vendor and manual price directly via choose_custom_vendor
create or replace function choose_custom_vendor(p_item uuid, p_provider uuid, p_price numeric, p_variant text default 'Standard') returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  i case_items;
  c cases;
  v_offer uuid;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  select * into i from case_items where id = p_item;
  if i.id is null or not can_see_case(i.case_id) then raise exception 'Item not found'; end if;
  select * into c from cases where id = i.case_id;

  insert into vendor_offers (workspace_id, provider_id, service_id, unit, price, variant, effective_from, status)
  values (c.workspace_id, p_provider, i.service_id, i.unit, p_price, coalesce(nullif(trim(p_variant), ''), 'Standard'), ws_today(c.workspace_id), 'active')
  returning id into v_offer;

  return choose_item_vendor(p_item, v_offer, 'Assigned manually by agent');
end $$;

grant execute on function choose_custom_vendor(uuid, uuid, numeric, text) to caredesk_app;
select public.track_changes();
