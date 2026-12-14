-- "Vendor" is called "Partner" everywhere (user's decision, 14 Dec 2026).
-- Renames every database name that says vendor (tables, columns, constraints, indexes, triggers, policies,
-- functions) and rewrites every function body that says vendor / Vendor / VENDOR, so messages, notices,
-- JSON keys and log actions say partner. Stored data that screens read follows: notification kinds / titles /
-- bodies / links, offer notes, rate-unit mappings, the workspace setting quote_show_vendor.
-- History is left as it was: audit_log, access_log and deployments keep the words they were written with.
-- Works by name pattern, so it renames the same objects in production and in the test database (built from
-- migrations), whose function bodies can differ (case_step_of / case_step_fields).

set check_function_bodies = off;

do $$
declare
  r record;
begin
  -- 1. tables and views (their row types follow)
  for r in
    select c.relname, c.relkind from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm') and c.relname ~* 'vendor'
  loop
    execute format('alter %s public.%I rename to %I',
      case r.relkind when 'v' then 'view' when 'm' then 'materialized view' else 'table' end,
      r.relname, replace(replace(replace(r.relname, 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER'));
  end loop;

  -- 2. columns (row-level policies, views, indexes and foreign keys follow the rename by themselves)
  for r in
    select c.relname, a.attname from pg_attribute a join pg_class c on c.oid = a.attrelid
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm')
      and a.attnum > 0 and not a.attisdropped and a.attname ~* 'vendor'
  loop
    execute format('alter table public.%I rename column %I to %I', r.relname, r.attname,
      replace(replace(replace(r.attname, 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER'));
  end loop;

  -- 3. constraints (a key's index is renamed with it)
  for r in
    select c.conname, c.conrelid::regclass as tbl from pg_constraint c
    where c.connamespace = 'public'::regnamespace and c.conrelid <> 0 and c.conname ~* 'vendor'
  loop
    execute format('alter table %s rename constraint %I to %I', r.tbl, r.conname,
      replace(replace(replace(r.conname, 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER'));
  end loop;

  -- 4. other indexes and sequences
  for r in
    select c.relname, c.relkind from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('i', 'I', 'S') and c.relname ~* 'vendor'
  loop
    execute format('alter %s public.%I rename to %I',
      case when r.relkind = 'S' then 'sequence' else 'index' end,
      r.relname, replace(replace(replace(r.relname, 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER'));
  end loop;

  -- 5. triggers
  for r in
    select t.tgname, t.tgrelid::regclass as tbl from pg_trigger t join pg_class c on c.oid = t.tgrelid
    where c.relnamespace = 'public'::regnamespace and not t.tgisinternal and t.tgname ~* 'vendor'
  loop
    execute format('alter trigger %I on %s rename to %I', r.tgname, r.tbl,
      replace(replace(replace(r.tgname, 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER'));
  end loop;

  -- 6. row-level policies
  for r in
    select p.policyname, p.tablename from pg_policies p where p.schemaname = 'public' and p.policyname ~* 'vendor'
  loop
    execute format('alter policy %I on public.%I rename to %I', r.policyname, r.tablename,
      replace(replace(replace(r.policyname, 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER'));
  end loop;

  -- 7. function names (renaming keeps grants and the triggers that call them)
  for r in
    select p.oid::regprocedure as sig, p.proname from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' and p.proname ~* 'vendor'
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  loop
    execute format('alter function %s rename to %I', r.sig,
      replace(replace(replace(r.proname, 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER'));
  end loop;

  -- 8. function bodies: same signature (no parameter or result column says vendor), so create or replace keeps grants
  for r in
    select p.oid from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' and p.prosrc ~* 'vendor'
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  loop
    execute replace(replace(replace(pg_get_functiondef(r.oid), 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER');
  end loop;
end
$$;

reset check_function_bodies;

-- 9. stored words that screens show or code reads
update notifications set
  kind = replace(replace(replace(kind, 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER'),
  title = replace(replace(replace(title, 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER'),
  body = replace(replace(replace(body, 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER'),
  link = replace(replace(replace(link, 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER')
where concat_ws(' ', kind, title, body, link) ~* 'vendor';

update partner_offers set note = replace(replace(replace(note, 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER')
where note ~* 'vendor';

update rate_unit_mappings set
  code = replace(replace(replace(code, 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER'),
  service_name = replace(replace(replace(service_name, 'vendor', 'partner'), 'Vendor', 'Partner'), 'VENDOR', 'PARTNER')
where concat_ws(' ', code, service_name) ~* 'vendor';

update workspaces
   set settings = (settings - 'quote_show_vendor') || jsonb_build_object('quote_show_partner', settings -> 'quote_show_vendor')
 where settings ? 'quote_show_vendor';
