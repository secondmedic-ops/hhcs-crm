-- Supabase security advisor 0011 (function_search_path_mutable): pin search_path on every public function that has
-- none, so a function cannot be steered to another schema's objects by the caller's search_path.
-- Kept unpinned on purpose: app_uid, app_claim_role, is_ops, is_service. They are the one-line SQL helpers inside the
-- RLS policies; a SET clause stops Postgres inlining them, which would cost a function call per row on every read.
-- None of them is SECURITY DEFINER. A later `create or replace` without `set search_path` unpins a function again:
-- cloudflare/test/function-search-path.test.mjs catches that.
do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f'
      and p.proname not in ('app_uid', 'app_claim_role', 'is_ops', 'is_service')
      and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
  loop
    execute format('alter function %s set search_path = public, extensions, pg_temp', f);
  end loop;
end $$;
