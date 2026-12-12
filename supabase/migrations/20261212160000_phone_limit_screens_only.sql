-- The 10-digit phone limit stays on the screens only (user's decision of 12 Dec 2026). Undoes the database side of
-- 20261212140000_phone_max_10_digits: every *_max_10_digits check constraint and phone_digits_ok() are dropped, so
-- the database, imports, the Worker and other systems accept phone numbers as they come. The screens still stop a
-- typed number at 10 digits (+91 / a leading 0 not counted): PhoneInput / capPhone in src/components/ui.jsx.
do $$
declare
  r record;
begin
  for r in select k.conrelid::regclass as tbl, k.conname from pg_constraint k
            where k.contype = 'c' and k.conname like '%\_max\_10\_digits' and k.connamespace = 'public'::regnamespace loop
    execute format('alter table %s drop constraint %I', r.tbl, r.conname);
  end loop;
end $$;

drop function if exists public.phone_digits_ok(text);
