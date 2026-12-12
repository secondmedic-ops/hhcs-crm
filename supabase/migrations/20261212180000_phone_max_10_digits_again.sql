-- The 10-digit phone limit is back in the database and the Worker (user's decision of 12 Dec 2026, evening): the calling
-- trouble that led to 20261212160000_phone_limit_screens_only was on MyOperator's side, not caused by this rule.
-- Same rule and constraint names as 20261212140000_phone_max_10_digits, re-created after that undo:
-- Phone numbers hold at most 10 digits (user's rule, 12 Dec 2026), as the screens already enforce (capPhone /
-- PhoneInput in src/components/ui.jsx). Not counted: a country code after "+" ("+91"), a leading "91" on a longer
-- number, a leading trunk "0". Applies to every phone column people type or import; numbers that come from MyOperator
-- (calls.customer_number, calls.did_number) are left as the telephony sends them. A refused value reads
-- "Phone number: no more than 10 digits" (constraint names end in max_10_digits, mapped in the Worker).
create or replace function phone_digits_ok(p text) returns boolean
language sql immutable set search_path = public as $$
  select p is null or btrim(p) = '' or (
    with d as (select regexp_replace(p, '\D', '', 'g') as d)
    select length(d) - case when btrim(p) like '+%' then 2
                            when length(d) > 10 and d like '91%' then 2
                            when d like '0%' then 1
                            else 0 end <= 10
      from d)
$$;

do $$
declare
  r record;
begin
  for r in select * from (values
      ('patients', 'mobile'), ('patients', 'alt_mobile'),
      ('cases', 'caller_mobile'), ('cases', 'decision_maker_mobile'),
      ('profiles', 'phone'), ('providers', 'contact_phone'),
      ('partner_deployments', 'assigned_person_phone'), ('escalation_matrix', 'contact_phone'),
      ('workspaces', 'support_number')) v(tbl, col)
  loop
    if exists (select 1 from information_schema.columns c
                where c.table_schema = 'public' and c.table_name = r.tbl and c.column_name = r.col)
       and not exists (select 1 from pg_constraint k
                        where k.conrelid = ('public.' || r.tbl)::regclass and k.conname = r.tbl || '_' || r.col || '_max_10_digits') then
      execute format('alter table public.%I add constraint %I check (phone_digits_ok(%I))',
                     r.tbl, r.tbl || '_' || r.col || '_max_10_digits', r.col);
    end if;
  end loop;
end $$;
