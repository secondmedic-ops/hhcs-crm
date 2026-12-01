// Supabase supplies this role in production; standalone PGlite databases do not.
// Keep it unable to log in, with no superuser or RLS-bypass privileges.
export const STANDALONE_ROLES = `do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin nosuperuser nobypassrls;
  end if;
end $$;`;
