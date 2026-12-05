-- Ship 3: field_staff linked to a provider keep working as the provider's operational login.
-- Provider logins are gone. A field_staff with a provider_id is treated as has_role('provider') so the
-- provider RPC gate, provider portal and product-knowledge isolation all apply to it. The one guard that
-- must NOT treat a field_staff as its own manager is set_location_sharing (a field login cannot switch on
-- its own live tracking), fixed below.

create or replace function has_role(variadic roles app_role[]) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select role = any(roles)
      or (role::text = 'administrator'
          and roles && array['supervisor','client_manager','client_clinical','coordinator','dispatcher','medical_desk']::app_role[])
      or ('provider' = any(roles) and role::text = 'field_staff' and provider_id is not null)
    from profiles where id = app_uid() and active), false)
$$;

create or replace function has_role(variadic roles text[]) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((
    select role::text = any(roles)
      or (role::text = 'administrator'
          and roles && array['supervisor','client_manager','client_clinical','coordinator','dispatcher','medical_desk'])
      or ('provider' = any(roles) and role::text = 'field_staff' and provider_id is not null)
    from profiles where id = app_uid() and active
  ), false)
$$;

grant execute on function has_role(app_role[]), has_role(text[]) to caredesk_app;

-- Product knowledge: a field_staff linked to a provider sees only that provider's categories.
drop policy if exists service_knowledge_read on service_knowledge;
create policy service_knowledge_read on service_knowledge for select using (
  workspace_id = me_ws() and (
    not has_role('provider')
    or category = any(me_provider_categories())
    or exists (select 1 from services s where s.id = service_knowledge.service_id and s.category = any(me_provider_categories()))
  )
);

-- A field_staff login cannot switch on its own live location sharing; only a manager (a different
-- provider login / field_staff of the same provider), a supervisor or an administrator can.
create or replace function set_location_sharing(p_staff uuid, p_on boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare s profiles;
begin
  if p_on is null then raise exception 'Choose on or off'; end if;
  select * into s from profiles where id = p_staff and workspace_id = me_ws();
  if s.id is null or s.role <> 'field_staff' then raise exception 'Field staff login not found'; end if;
  if not (has_role('admin','supervisor') or (has_role('provider') and s.provider_id is not null and s.provider_id = me_provider() and app_uid() <> p_staff)) then
    raise exception 'Only the provider manager, a supervisor or an administrator can change live location' using errcode = '42501';
  end if;
  update profiles set location_sharing = p_on where id = p_staff;
  return jsonb_build_object('id', p_staff, 'location_sharing', p_on);
end $$;

grant execute on function set_location_sharing(uuid, boolean) to caredesk_app;

select public.track_changes();