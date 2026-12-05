-- Dispatcher full access: routes, staff workspace, RLS and RPCs across Worker, DB and frontend.
-- Idempotent forward migration; does not modify previously published files.

-- 1. is_ops() now includes dispatcher
create or replace function is_ops() returns boolean
language sql stable as $$ select has_role('agent','coordinator','dispatcher','supervisor','medical_desk') $$;

-- 2. RLS: asg_read on assignments — dispatcher can see dispatch board data
drop policy if exists asg_read on assignments;
create policy asg_read on assignments for select using (
  workspace_id = me_ws() and (
    staff_id = app_uid()
    or has_role('coordinator','supervisor','medical_desk','client_manager','client_clinical','agent','dispatcher')
    or (has_role('provider') and exists (
      select 1 from profiles p where p.id = assignments.staff_id and p.provider_id = me_provider() and p.workspace_id = me_ws()
    ))
  )
);

-- 3. RLS: staff_locations_read — dispatcher can see live staff locations
drop policy if exists staff_locations_read on staff_locations;
create policy staff_locations_read on staff_locations for select using (
  workspace_id = me_ws() and (
    has_role('coordinator','supervisor','admin','client_manager','client_clinical','medical_desk','dispatcher')
    or staff_id = app_uid()
    or (has_role('provider') and exists (
      select 1 from profiles p where p.id = staff_locations.staff_id and p.provider_id = me_provider() and p.workspace_id = me_ws()
    ))
  )
);

-- 4. RLS: staff_locations_insert — dispatcher can log staff locations (preserves location_allowed check)
drop policy if exists staff_locations_insert on staff_locations;
create policy staff_locations_insert on staff_locations for insert with check (
  workspace_id = me_ws() and (
    (staff_id = app_uid() and location_allowed(app_uid()))
    or has_role('coordinator','supervisor','admin','dispatcher')
  )
);

-- 5. field_update — dispatcher can update field staff status
do $$
declare
  d text;
  pat text := 'if not (a.staff_id = app_uid() or has_role(''coordinator'',''supervisor'')) then raise exception ''Not your visit''; end if;';
  rep text := 'if not (a.staff_id = app_uid() or has_role(''coordinator'',''supervisor'',''dispatcher'')) then raise exception ''Not your visit''; end if;';
begin
  d := replace(coalesce(pg_get_functiondef('public.field_update(uuid,text,jsonb)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if d <> '' and (length(d) - length(replace(d, pat, rep))) / length(pat) = 1 then
    execute replace(d, pat, rep);
  end if;
end $$;

-- 6. assign_staff — dispatcher can assign field staff after booking
do $$
declare
  d text;
  pat text := 'if not has_role(''agent'',''supervisor'') then';
  rep text := 'if not has_role(''agent'',''supervisor'',''dispatcher'') then';
begin
  d := replace(coalesce(pg_get_functiondef('public.assign_staff(uuid,uuid,text,timestamptz,uuid,text,text)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if d <> '' and (length(d) - length(replace(d, pat, rep))) / length(pat) = 1 then
    execute replace(d, pat, rep);
  end if;
end $$;

-- 7. reassign_staff — dispatcher can reassign field staff
do $$
declare
  d text;
  pat text := 'if not has_role(''agent'',''supervisor'') then';
  rep text := 'if not has_role(''agent'',''supervisor'',''dispatcher'') then';
begin
  d := replace(coalesce(pg_get_functiondef('public.reassign_staff(uuid,uuid,uuid,text,timestamptz,text,text)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if d <> '' and (length(d) - length(replace(d, pat, rep))) / length(pat) = 1 then
    execute replace(d, pat, rep);
  end if;
end $$;

-- 8. refer_case — dispatcher can refer a case to a vendor (agent or dispatcher)
do $$
declare
  d text;
  pat text := 'if not has_role(''agent'') then raise exception ''Only the agent can submit a case to a vendor''; end if;';
  rep text := 'if not has_role(''agent'',''dispatcher'') then raise exception ''Only the agent or dispatcher can submit a case to a vendor''; end if;';
begin
  d := replace(coalesce(pg_get_functiondef('public.refer_case(uuid,uuid,text)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if d <> '' and (length(d) - length(replace(d, pat, rep))) / length(pat) = 1 then
    execute replace(d, pat, rep);
  end if;
end $$;

-- 9. choose_item_vendor — dispatcher can assign a vendor on a case line
--    Preserves the post-freeze supervisor amendment rule and the on_hold check from 20261203020000 / 20261204010000.
do $$
declare
  d text;
  pat text := 'if not has_role(''agent'') then raise exception ''Only the agent can assign a vendor''; end if;';
  rep text := 'if not has_role(''agent'',''dispatcher'') then raise exception ''Only the agent or dispatcher can assign a vendor''; end if;';
begin
  d := replace(coalesce(pg_get_functiondef('public.choose_item_vendor(uuid,uuid,text)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if d <> '' and (length(d) - length(replace(d, pat, rep))) / length(pat) = 1 then
    execute replace(d, pat, rep);
  end if;
end $$;

-- 10. update_referral — dispatcher can update referral status
do $$
declare
  d text;
  pat text := 'if not (is_service() or has_role(''supervisor'',''client_manager'')';
  rep text := 'if not (is_service() or has_role(''supervisor'',''client_manager'',''dispatcher'')';
begin
  d := replace(coalesce(pg_get_functiondef('public.update_referral(uuid,text,text,timestamptz)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if d <> '' and (length(d) - length(replace(d, pat, rep))) / length(pat) = 1 then
    execute replace(d, pat, rep);
  end if;
end $$;

-- 11. confirm_assigned_person — dispatcher can confirm assigned caregiver
do $$
declare
  d text;
  pat text := 'if not (has_role(''agent'', ''coordinator'') or is_service()) then';
  rep text := 'if not (has_role(''agent'', ''coordinator'', ''dispatcher'') or is_service()) then';
begin
  d := replace(coalesce(pg_get_functiondef('public.confirm_assigned_person(uuid,text)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if d <> '' and (length(d) - length(replace(d, pat, rep))) / length(pat) = 1 then
    execute replace(d, pat, rep);
  end if;
end $$;

-- 12. set_assigned_person — dispatcher can edit assigned person on a deployment
do $$
declare
  d text;
  pat text := 'if not (has_role(''supervisor'',''client_manager'',''investigator'')';
  rep text := 'if not (has_role(''supervisor'',''client_manager'',''dispatcher'',''investigator'')';
begin
  d := replace(coalesce(pg_get_functiondef('public.set_assigned_person(uuid,jsonb)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if d <> '' and (length(d) - length(replace(d, pat, rep))) / length(pat) = 1 then
    execute replace(d, pat, rep);
  end if;
end $$;

select public.track_changes();
