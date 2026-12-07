-- Take a case back from the Dispatcher / BMM to add or change services (Dec 2026).
-- Once the customer accepts, a case moves to Booking and services are locked (trg_item_price: Enquiry or Pricing
-- only). When the customer then wants another service, nothing could move it back: the agent's "Hand off" only
-- relabelled pending_with, so the agent saw the case but could not change it (HHC-261207-00002).
--
-- take_back_for_service_change(p_case, p_reason): agent (the case owner or intake agent), supervisor or dispatcher,
-- any open stage after Pricing. Moves the case back to Pricing; the old customer acceptance and sign-off are cleared
-- and the quote is set to approved, so the agent adds the services, sends the revised quotation and it returns to the
-- Dispatcher the usual way: the customer accepts online, or the agent records "Customer accepted"
-- (record_quote_response -> Booking -> route_case). Vendor picks, referrals and booked slot are kept.

--
-- Coordinator observation: a taken-back case is a requirement change, so the case coordinator (or a supervisor) must
-- confirm the changed services before the agent can send the revised quotation or record the customer's acceptance
-- (confirm_service_change). A later change to the services needs a new confirmation. Accepting closes the change.

alter table cases add column if not exists service_change_open boolean not null default false;
alter table cases add column if not exists service_change_reason text;
alter table cases add column if not exists service_change_confirmed_at timestamptz;
alter table cases add column if not exists service_change_confirmed_by uuid references profiles(id);

alter table case_handoffs drop constraint if exists case_handoffs_kind_check;
alter table case_handoffs add constraint case_handoffs_kind_check check (kind = any (array[
  'coordinator_changed', 'review_done', 'sent_back', 'extra_round', 'review_outcome', 'pulled_back', 'manual_hand_off',
  'taken_back', 'change_confirmed'
]));

create or replace function take_back_for_service_change(p_case uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_uid uuid := app_uid();
  v_agent uuid;
  v_who text;
begin
  select * into c from cases where id = p_case for update;
  -- dispatchers and supervisors work every case of their workspace (can_see_case hides BMM-routed cases from dispatchers)
  if not found or not (can_see_case(p_case) or (has_role('supervisor', 'dispatcher') and c.workspace_id = me_ws())) then
    raise exception 'Case not found';
  end if;

  if not has_role('agent', 'supervisor', 'dispatcher') then
    raise exception 'Only the agent, a supervisor or a dispatcher can take a case back to add services';
  end if;
  if has_role('agent') and not has_role('supervisor', 'dispatcher')
     and v_uid is distinct from c.owner_id and v_uid is distinct from c.intake_agent_id then
    raise exception 'Only the agent who owns this case can take it back';
  end if;

  if nullif(trim(p_reason), '') is null then
    raise exception 'Reason is required (what the customer wants to add or change)';
  end if;
  if length(p_reason) > 2000 then
    raise exception 'Reason cannot exceed 2000 characters';
  end if;

  if c.stage not in ('booking', 'deployment', 'completion', 'payment', 'closure') then
    raise exception 'Only an open case that has left Pricing can be taken back (currently %)', c.stage;
  end if;

  -- the agent who works the revised quote: the owner if that is an active agent, else the intake agent,
  -- else the agent taking it back
  select id into v_agent from profiles
  where workspace_id = c.workspace_id and active and role = 'agent'
    and id = any (array[c.owner_id, c.intake_agent_id, case when has_role('agent') then v_uid end])
  order by (id = c.owner_id) desc, (id = c.intake_agent_id) desc
  limit 1;

  select full_name into v_who from profiles where id = v_uid;

  perform rpc_on();
  update cases set
    stage = 'pricing',
    owner_id = coalesce(v_agent, owner_id),
    on_hold = false,
    quote_status = 'approved',
    quote_sent_at = null,
    quote_response = null,
    quote_response_at = null,
    quote_response_by = null,
    quote_decline_reason = null,
    signoff_at = null,
    signoff_mode = null,
    signoff_note = null,
    signoff_by_name = null,
    pending_manual = false,
    service_change_open = true,
    service_change_reason = trim(p_reason),
    service_change_confirmed_at = null,
    service_change_confirmed_by = null
  where id = p_case;

  insert into case_stage_history (case_id, from_stage, to_stage, changed_by, note)
  values (p_case, c.stage, 'pricing', v_uid, 'Taken back to add services: ' || trim(p_reason));

  insert into case_handoffs (workspace_id, case_id, kind, from_user, to_user, note)
  values (c.workspace_id, p_case, 'taken_back', v_uid, v_agent, trim(p_reason));

  if v_agent is not null and v_agent is distinct from v_uid then
    perform notify_user(v_agent, 'Case back with you to add services · ' || c.case_no,
      coalesce(v_who, 'Dispatcher') || ': ' || trim(p_reason) || '. Add the services; once the coordinator confirms them, send the revised quotation. It returns to the Dispatcher when the customer accepts.',
      '/cases/' || p_case, 'warning');
  end if;
  if c.coordinator_id is not null and c.coordinator_id is distinct from v_uid then
    perform notify_user(c.coordinator_id, 'Service change to confirm · ' || c.case_no,
      trim(p_reason) || '. The agent is changing the services; confirm them on the case before the revised quotation can be sent.',
      '/cases/' || p_case, 'warning');
  end if;

  perform log_interaction(p_case, 'system', 'internal',
    'Taken back from ' || initcap(c.stage::text) || ' to Pricing to add services: ' || trim(p_reason),
    null, null,
    jsonb_build_object('from_stage', c.stage, 'reason', trim(p_reason), 'by', v_uid));

  return jsonb_build_object('ok', true, 'case_id', p_case, 'from_stage', c.stage, 'stage', 'pricing', 'agent', v_agent);
end $$;

revoke all on function take_back_for_service_change(uuid, text) from public;
grant execute on function take_back_for_service_change(uuid, text) to caredesk_app;

-- ---------- coordinator confirms the changed services ----------
create or replace function confirm_service_change(p_case uuid, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_uid uuid := app_uid();
begin
  select * into c from cases where id = p_case for update;
  if not found or not (can_see_case(p_case) or (has_role('supervisor') and c.workspace_id = me_ws())) then
    raise exception 'Case not found';
  end if;
  if not (has_role('supervisor') or (has_role('coordinator') and c.coordinator_id = v_uid)) then
    raise exception 'Only the case coordinator or a supervisor can confirm the changed services';
  end if;
  if not c.service_change_open or c.stage <> 'pricing' then
    raise exception 'No service change is waiting for confirmation on this case';
  end if;
  if c.service_change_confirmed_at is not null then
    raise exception 'The changed services are already confirmed';
  end if;
  if not exists (select 1 from case_items where case_id = p_case and not excluded) then
    raise exception 'The case has no services yet: the agent adds them first';
  end if;

  perform rpc_on();
  update cases set service_change_confirmed_at = now(), service_change_confirmed_by = v_uid where id = p_case;

  insert into case_handoffs (workspace_id, case_id, kind, from_user, to_user, note)
  values (c.workspace_id, p_case, 'change_confirmed', v_uid, c.owner_id, coalesce(nullif(trim(p_note), ''), 'Changed services confirmed'));

  if c.owner_id is not null and c.owner_id is distinct from v_uid then
    perform notify_user(c.owner_id, 'Changed services confirmed · ' || c.case_no,
      'The coordinator confirmed the services' || coalesce(': ' || nullif(trim(p_note), ''), '') || '. Send the revised quotation to the customer.',
      '/cases/' || p_case, 'info');
  end if;

  perform log_interaction(p_case, 'system', 'internal',
    'Coordinator confirmed the changed services' || coalesce(': ' || nullif(trim(p_note), ''), ''),
    null, null, jsonb_build_object('by', v_uid, 'total', c.total));

  return jsonb_build_object('ok', true, 'case_id', p_case, 'confirmed_at', now());
end $$;

revoke all on function confirm_service_change(uuid, text) from public;
grant execute on function confirm_service_change(uuid, text) to caredesk_app;

-- ---------- a later change to the services needs a new confirmation ----------
create or replace function trg_case_item_service_change() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_case uuid := coalesce(new.case_id, old.case_id);
begin
  -- the customer's vendor pick while accepting, and vendor-only changes, are not requirement changes
  if coalesce(current_setting('app.customer_choice', true), '') = 'on' then return null; end if;
  if tg_op = 'UPDATE' and new.service_id is not distinct from old.service_id and new.qty is not distinct from old.qty
     and new.period_days is not distinct from old.period_days and new.staff_count is not distinct from old.staff_count
     and new.excluded is not distinct from old.excluded then
    return null;
  end if;
  update cases set service_change_confirmed_at = null, service_change_confirmed_by = null
  where id = v_case and service_change_open and service_change_confirmed_at is not null;
  return null;
end $$;

drop trigger if exists zy_service_change on case_items;
create trigger zy_service_change after insert or update or delete on case_items
  for each row execute function trg_case_item_service_change();

-- ---------- accepting the revised quotation closes the change ----------
create or replace function trg_case_service_change_close() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.service_change_open and new.stage is distinct from old.stage and new.stage <> 'pricing' then
    new.service_change_open := false;
  end if;
  return new;
end $$;

drop trigger if exists service_change_close on cases;
create trigger service_change_close before update of stage on cases
  for each row execute function trg_case_service_change_close();

-- ---------- gates: no revised quotation / acceptance before the coordinator confirms ----------
-- In-place patches of the live definitions (single-line patterns: the test database keeps CRLF line ends).
do $$
declare
  d text;
  pat text;
  rep text;
begin
  d := replace(pg_get_functiondef('public.send_quote(uuid,uuid)'::regprocedure), chr(13) || chr(10), chr(10));
  pat := 'if c.stage <> ''pricing'' then raise exception ''Move the case to Pricing first''; end if;';
  rep := pat || ' if c.service_change_open and c.service_change_confirmed_at is null then raise exception ''Waiting for the coordinator to confirm the changed services''; end if;';
  if (length(d) - length(replace(d, pat, ''))) / length(pat) <> 1 then
    raise exception 'send_quote: patch anchor not found exactly once';
  end if;
  execute replace(d, pat, rep);

  d := replace(pg_get_functiondef('public.record_quote_response(uuid,text,text,text)'::regprocedure), chr(13) || chr(10), chr(10));
  pat := 'raise exception ''Case must be in Pricing to record quote response (currently %)'', c.stage;';
  rep := pat || ' end if; if p_response = ''accepted'' and c.service_change_open and c.service_change_confirmed_at is null then raise exception ''Waiting for the coordinator to confirm the changed services'';';
  if (length(d) - length(replace(d, pat, ''))) / length(pat) <> 1 then
    raise exception 'record_quote_response: patch anchor not found exactly once';
  end if;
  execute replace(d, pat, rep);
end $$;

select public.track_changes();
