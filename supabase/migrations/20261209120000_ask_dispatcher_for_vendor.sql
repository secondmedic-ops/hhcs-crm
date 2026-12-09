-- No vendor for a service: the case goes to the Dispatcher (9 Dec 2026).
-- The case screen no longer offers one fixed vendor (the old "Choose BMM" button). When a service of the case has no
-- active vendor offer that serves the case's area (case_vendor_matrix), the agent sends the case to the Dispatcher, who
-- finds or adds a vendor and its price and chooses it. This hands the case over (set_case_task 'dispatcher_task'),
-- writes the services on the timeline and notifies every Dispatcher of the workspace.
create or replace function ask_dispatcher_for_vendor(p_case uuid, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_matrix jsonb;
  v_missing text;
  v_note text;
begin
  if not has_role('agent', 'telecaller', 'coordinator', 'supervisor', 'medical_desk') then
    raise exception 'Not allowed for your role';
  end if;
  select id, workspace_id, case_no, stage::text as stage into c from cases where id = p_case;
  if not found or not can_see_case(p_case) then raise exception 'Case not found'; end if;
  if c.stage in ('closed', 'cancelled') then raise exception 'The case is closed'; end if;

  v_matrix := case_vendor_matrix(p_case);
  select string_agg(l->>'service_name', ', ' order by l->>'service_name') into v_missing
    from jsonb_array_elements(coalesce(v_matrix->'lines', '[]'::jsonb)) l
   where nullif(l->>'current_vendor_id', '') is null
     and not exists (select 1 from jsonb_array_elements(coalesce(l->'offers', '[]'::jsonb)) o
                      where coalesce((o->>'serves_area')::boolean, false));
  if v_missing is null then
    raise exception 'Every service already has a vendor offer for this area: choose one in Vendor selection';
  end if;

  v_note := 'Find a vendor for: ' || v_missing || coalesce('. ' || nullif(trim(p_note), ''), '');
  perform set_case_task(p_case, 'dispatcher_task', v_note);
  perform notify_role(c.workspace_id, 'dispatcher'::app_role, 'Find a vendor · ' || c.case_no, v_note,
                      '/cases/' || p_case, 'vendor_needed');
  return jsonb_build_object('missing', v_missing);
end $$;
