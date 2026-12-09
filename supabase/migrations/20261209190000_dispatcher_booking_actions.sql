-- The Dispatcher does the Booking work on vendor-served cases (user, 9 Dec 2026): assigns and reassigns field staff,
-- records / edits the person a vendor sends, confirms that person (Booking gate "Assigned person confirmed"), updates a
-- field visit and submits a case to a vendor.
-- 20261205120000_dispatcher_full_access meant to do this but none of its function patches ever ran: its check
-- (length(d) - length(replace(d, pat, rep))) / length(pat) = 1 is negative when the new text is longer, so every patch
-- was skipped. This applies the same changes with a plain "pattern found once" check.

do $$
declare
  t record;
  d text;
  n int;
begin
  for t in select * from (values
    ('public.assign_staff(uuid,uuid,text,timestamptz,uuid,text,text)',
      'if not has_role(''agent'',''supervisor'') then',
      'if not has_role(''agent'',''supervisor'',''dispatcher'') then'),
    ('public.assign_staff(uuid,uuid,text,timestamptz,uuid,text,text)',
      'raise exception ''Only agents or supervisors assign field staff'';',
      'raise exception ''Only agents, the Dispatcher or supervisors assign field staff'';'),
    ('public.reassign_staff(uuid,uuid,uuid,text,timestamptz,text,text)',
      'if not has_role(''agent'',''supervisor'') then',
      'if not has_role(''agent'',''supervisor'',''dispatcher'') then'),
    ('public.reassign_staff(uuid,uuid,uuid,text,timestamptz,text,text)',
      'raise exception ''Only agents or supervisors assign field staff'';',
      'raise exception ''Only agents, the Dispatcher or supervisors assign field staff'';'),
    ('public.confirm_assigned_person(uuid,text)',
      'if not (has_role(''agent'', ''coordinator'') or is_service()) then',
      'if not (has_role(''agent'', ''coordinator'', ''dispatcher'') or is_service()) then'),
    ('public.set_assigned_person(uuid,jsonb)',
      'if not (has_role(''supervisor'',''client_manager'',''coordinator'')',
      'if not (has_role(''supervisor'',''client_manager'',''coordinator'',''dispatcher'')'),
    ('public.field_update(uuid,text,jsonb)',
      'if not (a.staff_id = app_uid() or has_role(''coordinator'',''supervisor'',''admin'')) then',
      'if not (a.staff_id = app_uid() or has_role(''coordinator'',''supervisor'',''admin'',''dispatcher'')) then'),
    ('public.refer_case(uuid,uuid,text)',
      'if not has_role(''agent'') then raise exception ''Only the agent can submit a case to a vendor''; end if;',
      'if not has_role(''agent'',''dispatcher'') then raise exception ''Only the agent or the Dispatcher can submit a case to a vendor''; end if;')
  ) as v(sig, pat, rep)
  loop
    if to_regprocedure(t.sig) is null then
      raise notice 'dispatcher_booking_actions: % not found, skipped', t.sig;
      continue;
    end if;
    d := replace(pg_get_functiondef(to_regprocedure(t.sig)), chr(13) || chr(10), chr(10));
    n := (length(d) - length(replace(d, t.pat, ''))) / length(t.pat);
    if n = 1 then
      execute replace(d, t.pat, t.rep);
    elsif position(t.rep in d) > 0 then
      null; -- already applied
    else
      raise notice 'dispatcher_booking_actions: pattern found % times in %, skipped', n, t.sig;
    end if;
  end loop;
end $$;

select public.track_changes();
