-- "Send to Dispatcher" (no vendor for a service) reaches the Dispatcher and comes back (12 Dec 2026).
-- 1. ask_dispatcher_for_vendor() now names the Dispatcher as the case's holder (pending_with_user) when the workspace
--    has exactly one active Dispatcher, else no one (set_case_task() kept the agent's id, so the case showed
--    "With the Dispatcher · <agent>" and never appeared under the Dispatcher's "Pending with me").
--    The role notice (kind vendor_needed) stays; the screen shows it as a card until opened or dismissed, and the
--    Dispatcher workspace lists the cases under "Vendor needed".
-- 2. Once every service of a case still before Booking that is with the Dispatcher has a chosen vendor (any path ends in
--    case_items.vendor_id), the case goes back to its normal step holder (the agent, who sends the quote): the manual
--    hold is lifted, the step is worked out again, the agent's hand-off notice says the vendor was found, and the
--    Dispatcher's vendor_needed notices for the case are marked read.

create or replace function ask_dispatcher_for_vendor(p_case uuid, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_matrix jsonb;
  v_missing text;
  v_note text;
  v_disp uuid;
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

  -- the one active Dispatcher holds the case; with several (or none) it waits for any of them
  select case when count(*) = 1 then (array_agg(p.id))[1] end into v_disp
    from profiles p where p.workspace_id = c.workspace_id and p.role = 'dispatcher' and p.active;
  perform rpc_on();
  update cases set pending_with_user = v_disp where id = p_case and pending_with_user is distinct from v_disp;

  perform notify_role(c.workspace_id, 'dispatcher'::app_role, 'Find a vendor · ' || c.case_no, v_note,
                      '/cases/' || p_case, 'vendor_needed');
  return jsonb_build_object('missing', v_missing, 'dispatcher', v_disp);
end $$;

create or replace function trg_vendor_found_hand_back() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_link text;
  v_prev text;
begin
  select id, workspace_id, case_no, stage::text as stage, pending_with, pending_manual into c from cases where id = new.case_id;
  if not found or c.pending_with is distinct from 'dispatcher' or not c.pending_manual then return null; end if;
  if c.stage not in ('enquiry', 'pricing') then return null; end if;
  if exists (select 1 from case_items ci where ci.case_id = c.id and not ci.excluded and ci.vendor_id is null) then
    return null;
  end if;

  v_link := '/cases/' || c.id;
  v_prev := current_setting('app.rpc', true);
  perform rpc_on();
  update cases set pending_manual = false where id = c.id;
  perform refresh_case_step(c.id);
  perform set_config('app.rpc', coalesce(v_prev, ''), true);

  insert into case_handoffs(workspace_id, case_id, kind, from_user, to_user, note)
  select c.workspace_id, c.id, 'manual_hand_off', app_uid(), x.pending_with_user,
         'Vendor found for every service: back to ' || coalesce(x.pending_with, 'the case team')
    from cases x where x.id = c.id;
  perform log_interaction(c.id, 'system', 'internal', 'Vendor found by the Dispatcher', 'Every service has a vendor; the quote can be sent');

  -- the hand-off notice the step change just wrote (trg_case_pending_agent_notify) says why
  update notifications set title = 'Vendor found · ' || c.case_no,
         body = 'The Dispatcher chose a vendor for every service. Open the case to go on with the quote.'
   where link = v_link and kind = 'case_handoff' and created_at = now();
  update notifications set read_at = now()
   where workspace_id = c.workspace_id and link = v_link and kind = 'vendor_needed' and read_at is null;
  return null;
end $$;

drop trigger if exists zv_vendor_found_hand_back on case_items;
create trigger zv_vendor_found_hand_back after insert or update of vendor_id on case_items
  for each row when (new.vendor_id is not null) execute function trg_vendor_found_hand_back();
