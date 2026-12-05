-- Dispatcher role & provider login removal (Ship 3, Dec 2026)
-- 1. Add 'dispatcher' to app_role enum
do $$
begin
  if not exists (select 1 from pg_enum join pg_type on pg_enum.enumtypid = pg_type.oid where pg_type.typname = 'app_role' and pg_enum.enumlabel = 'dispatcher') then
    alter type app_role add value 'dispatcher';
  end if;
end $$;

-- 2. Deactivate all existing provider role logins (providers no longer log in)
update profiles set active = false where role = 'provider' and active;

drop trigger if exists profile_provider_prevent on profiles;
drop function if exists trg_profile_provider_prevent();

select public.track_changes();
