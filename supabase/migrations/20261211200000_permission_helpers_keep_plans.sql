-- Speed only: the rules are exactly the same, word for word.
--
-- Every read runs the row rules (RLS) below, dozens of times per query. They were LANGUAGE sql functions that are
-- SECURITY DEFINER / pin their search_path, so Postgres can never inline them, and it plans such a function again at
-- EVERY place it appears in EVERY query: can_see_case() cost ~2.2 ms per place, so opening one case or the case list
-- spent 40-200 ms planning the same rules again. A plpgsql function keeps its plan for the connection.
-- Each function's own text (as it stands in this database) is wrapped in "return ( ... )"; volatility, SECURITY DEFINER,
-- search_path, arguments and grants stay as they are. The user is read when the function runs (app_uid()), never stored
-- in the plan.
do $mig$
declare
  f record;
  d text;
begin
  for f in
    select p.oid, p.prosrc
    from pg_proc p
    join pg_language l on l.oid = p.prolang
    where p.pronamespace = 'public'::regnamespace
      and l.lanname = 'sql' and p.prokind = 'f' and not p.proretset
      and p.proname in ('has_role', 'me_ws', 'me_role', 'me_provider', 'me_provider_categories',
                        'integration_principal', 'is_user_admin', 'can_see_case', 'ws_today', 'mask_mobile')
  loop
    d := pg_get_functiondef(f.oid);
    d := left(d, position('AS $function$' in d) - 1);
    d := regexp_replace(d, '\mLANGUAGE sql\M', 'LANGUAGE plpgsql');
    execute d || E'AS $function$\nbegin\n  return (\n' || regexp_replace(f.prosrc, ';\s*$', '') || E'\n  );\nend\n$function$';
  end loop;
end $mig$;
