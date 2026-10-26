-- Close Supabase's public Data API (/rest/v1/rpc, /graphql/v1) to CareDesk functions.
-- 20261008100300_caredesk_rls revoked EXECUTE from PUBLIC with `alter default privileges in schema public ...`, but a
-- per-schema default cannot remove a global one (Postgres grants EXECUTE on new functions to PUBLIC globally), so every
-- function created after that migration was callable by anon / authenticated (72 on 26 Oct 2026, 62 SECURITY DEFINER).
-- Fix the global default for the migrating role, then take EXECUTE back from PUBLIC, anon and authenticated.
-- caredesk_app (Worker requests) and service_role keep their explicit grants; nothing here grants anything.

alter default privileges revoke execute on functions from public;

revoke execute on all functions in schema public from public;

do $$ declare r text; begin
  foreach r in array array['anon','authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke execute on all functions in schema public from %I', r);
      execute format('alter default privileges revoke execute on functions from %I', r);
    end if;
  end loop;
end $$;
