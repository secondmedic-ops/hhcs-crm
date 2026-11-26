-- =====================================================================
-- 20261126170000_side_panel_access.sql
-- Side panels per login (Settings > Side panels, admin / administrator only).
-- The role still decides what a login MAY open (NAV roles in src/lib/auth.jsx, RLS for data). On top of that:
--   * workspaces.settings.nav_hidden_by_role: { role: [paths] } = the role preset, panels hidden from every login of
--     that role unless the login has its own list;
--   * profiles.nav_hidden: null = follow the role preset; an array = this login's own hidden panels.
-- Settings (/settings) is never hidden: it holds Profile & security.
-- Expand only, idempotent.
-- =====================================================================

alter table profiles add column if not exists nav_hidden text[];
comment on column profiles.nav_hidden is 'Side panels hidden for this login (paths such as /leads). Null = the role preset in workspaces.settings.nav_hidden_by_role. Admin only.';

-- Only the platform admin / an administrator changes which panels a login sees (a login could otherwise
-- give itself panels back through profiles_self).
create or replace function trg_profile_nav_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.nav_hidden is not null then
    new.nav_hidden := array(select distinct x from unnest(new.nav_hidden) x where x like '/%' and x <> '/settings' order by 1);
  end if;
  if tg_op = 'UPDATE' and new.nav_hidden is distinct from old.nav_hidden
     and current_user = 'caredesk_app' and not (is_service() or is_user_admin()) then
    raise exception 'Only the platform admin or an administrator can change which side panels a login sees' using errcode = 'P0001';
  end if;
  return new;
end $$;

drop trigger if exists profile_nav_guard on profiles;
create trigger profile_nav_guard before insert or update of nav_hidden on profiles for each row execute function trg_profile_nav_guard();

-- Role preset: one role's hidden panels, written into the caller's workspace settings without touching other keys.
create or replace function set_nav_preset(p_role text, p_hidden text[]) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  v_list text[];
  v_out jsonb;
begin
  if not is_user_admin() then
    raise exception 'Only the platform admin or an administrator can set side panel presets' using errcode = 'P0001';
  end if;
  if p_role is null or not exists (select 1 from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = 'app_role' and e.enumlabel = p_role) then
    raise exception 'Unknown role %', coalesce(p_role, '(none)') using errcode = 'P0001';
  end if;
  v_list := array(select distinct x from unnest(coalesce(p_hidden, '{}')) x where x like '/%' and x <> '/settings' order by 1);
  update workspaces
     set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{nav_hidden_by_role}',
           coalesce(settings -> 'nav_hidden_by_role', '{}'::jsonb) || jsonb_build_object(p_role, to_jsonb(v_list)))
   where id = v_ws
  returning settings -> 'nav_hidden_by_role' into v_out;
  return v_out;
end $$;

-- Starting presets: the call-centre roles take enquiries and hand them to a coordinator (Ship 1), so the partner
-- job boards are hidden from them; the hospital clinical desks do not run partner jobs either. Everything else
-- stays as the role allows. Set once: an admin's later changes are kept.
update workspaces
   set settings = coalesce(settings, '{}'::jsonb) || jsonb_build_object('nav_hidden_by_role', jsonb_build_object(
         'agent', jsonb_build_array('/fulfilment', '/leads'),
         'telecaller', jsonb_build_array('/fulfilment'),
         'medical_desk', jsonb_build_array('/fulfilment'),
         'client_clinical', jsonb_build_array('/fulfilment')))
 where not coalesce(settings, '{}'::jsonb) ? 'nav_hidden_by_role';
