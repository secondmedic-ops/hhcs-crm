-- Allow dispatcher to update vendor details (Dec 2026)

create or replace function admin_update_vendor(p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  v_id uuid := (p->>'id')::uuid;
  v_name text := nullif(trim(p->>'name'), '');
  v_phone text := nullif(trim(p->>'contact_phone'), '');
  v_categories text[];
  pv providers;
begin
  if not has_role('administrator', 'dispatcher') then
    raise exception 'Only an administrator or dispatcher can update a vendor';
  end if;
  if v_ws is null then raise exception 'Not allowed'; end if;
  if v_id is null then raise exception 'Vendor id is required'; end if;

  select * into pv from providers where id = v_id and workspace_id = v_ws for update;
  if pv.id is null then raise exception 'Vendor not found'; end if;

  if p ? 'categories' and jsonb_typeof(p->'categories') = 'array' then
    select array_agg(value::text) into v_categories
    from jsonb_array_elements_text(p->'categories') where value is not null and value <> '';
  end if;

  update providers set
    name = coalesce(v_name, pv.name),
    contact_phone = coalesce(v_phone, pv.contact_phone),
    categories = coalesce(v_categories, pv.categories)
  where id = v_id;

  insert into access_log (workspace_id, user_id, action, entity, entity_id, meta)
  values (v_ws, app_uid(), 'update', 'provider', v_id, jsonb_build_object(
    'code', pv.code,
    'old_name', pv.name,
    'new_name', coalesce(v_name, pv.name),
    'old_contact_phone', pv.contact_phone,
    'new_contact_phone', coalesce(v_phone, pv.contact_phone),
    'old_categories', pv.categories,
    'new_categories', coalesce(v_categories, pv.categories)
  ));

  return v_id;
end $$;

revoke all on function admin_update_vendor(jsonb) from public;
grant execute on function admin_update_vendor(jsonb) to caredesk_app;

select public.track_changes();