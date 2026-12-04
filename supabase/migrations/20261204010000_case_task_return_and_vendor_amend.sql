-- Two fixes found by the GitHub test run (4 Dec):
--  1. set_case_task() ended with `return case_step_of(p_case)`. case_step_of returns jsonb
--     on production but a row on databases built from migrations only, where the cast to
--     jsonb failed ("invalid input syntax for type json"); production returns rows too, so
--     the Hand off button failed there as well. Build the jsonb from the row's columns.
--     (case_step_fields() exists only on databases built from migrations: not used here;
--     both functions read case_step_of() through to_jsonb, so either return shape works.)
--  1b. trg_case_step_recompute() overwrote a manual hand-off in the same update that set it,
--     and on the next touch compared the manual holder with the derived one (always
--     different), so a hand-off never stuck. A manual hand-off now stays until the derived
--     step changes, as refresh_case_step() already does.
--  2. choose_item_vendor(): 20261203020000 made vendor assignment agent-only, but put that
--     check before the "prices agreed: only a supervisor can amend the vendor" rule, so an
--     agreed booking could no longer be amended by anyone. The agent still makes every first
--     assignment; a supervisor may amend (with a reason) only once prices are agreed.

-- ---------- 1. set_case_task ----------
create or replace function set_case_task(p_case uuid, p_task text, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_task text := p_task;
  v_holder text;
begin
  select * into c from cases where id = p_case for update;
  if not found then
    return jsonb_build_object('error', 'Case not found');
  end if;

  v_holder := case v_task
    when 'agent_task' then 'agent'
    when 'coordinator_task' then 'coordinator'
    when 'bmm_task' then 'bmm'
    when 'doctor_task' then 'doctor'
    when 'field_task' then 'field'
  end;

  if v_holder is null then
    return jsonb_build_object('error', 'Invalid task value: ' || coalesce(v_task, '(empty)'));
  end if;

  perform rpc_on();

  update cases set
    pending_with = v_holder,
    pending_manual = true,
    pending_since = now()
  where id = p_case;

  insert into case_handoffs(workspace_id, case_id, kind, from_user, to_user, note)
  values (c.workspace_id, p_case, 'manual_hand_off', app_uid(), null, 'Handed to ' || v_holder || coalesce(': ' || p_note, ''));

  perform log_interaction(p_case, 'system', 'internal', 'Handed to ' || v_holder, p_note);

  -- to_jsonb(s) works whether case_step_of returns jsonb or rows (step, holder, holder_user).
  return coalesce(
    (select jsonb_build_object('step', j->>'step', 'holder', j->>'holder', 'user', coalesce(j->>'holder_user', j->>'user'))
       from (select to_jsonb(s) as j from case_step_of(p_case) s limit 1) x),
    jsonb_build_object('step', null, 'holder', null, 'user', null));
end $$;
grant execute on function set_case_task(uuid, text, text) to caredesk_app;

-- ---------- 1b. trg_case_step_recompute: keep manual hand-offs ----------
create or replace function trg_case_step_recompute() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_step text;
  v_holder text;
  v_holder_user uuid;
begin
  -- This update sets a manual hand-off (set_case_task): keep it as given.
  if new.pending_manual and (not old.pending_manual or new.pending_with is distinct from old.pending_with
                             or new.pending_with_user is distinct from old.pending_with_user) then
    new.pending_since := coalesce(new.pending_since, now());
    return new;
  end if;

  -- to_jsonb(s) works whether case_step_of returns jsonb or rows (step, holder, holder_user).
  select j->>'step', j->>'holder', coalesce(j->>'holder_user', j->>'user')::uuid
    into v_step, v_holder, v_holder_user
  from (select to_jsonb(s) as j from case_step_of(new.id) s limit 1) x;

  -- A manual hand-off stays until the workflow moves to another step.
  if old.pending_manual and v_step is not distinct from old.current_step then
    new.current_step := old.current_step;
    new.pending_with := old.pending_with;
    new.pending_with_user := old.pending_with_user;
    new.pending_manual := true;
    new.pending_since := coalesce(old.pending_since, now());
    return new;
  end if;

  if v_step is distinct from old.current_step
     or v_holder is distinct from old.pending_with
     or v_holder_user is distinct from old.pending_with_user
     or old.pending_manual then
    new.current_step := v_step;
    new.pending_with := v_holder;
    new.pending_with_user := v_holder_user;
    new.pending_manual := false;
    new.pending_since := now();
  end if;

  return new;
end $$;

-- ---------- 2. choose_item_vendor: supervisor amendment of agreed bookings ----------
do $$
declare
  d text;
  pat text := '  if not has_role(''agent'') then raise exception ''Only the agent can assign a vendor''; end if;';
  rep text := '  if not has_role(''agent'') and not (has_role(''supervisor'') and exists (select 1 from case_items y join cases x on x.id = y.case_id where y.id = p_item and (x.stage not in (''enquiry'',''pricing'') or x.signoff_at is not null))) then raise exception ''Only the agent can assign a vendor''; end if;';
begin
  d := replace(coalesce(pg_get_functiondef('public.choose_item_vendor(uuid,uuid,text)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if (length(d) - length(replace(d, pat, ''))) / length(pat) <> 1 then
    raise exception 'choose_item_vendor: agent-only check not found exactly once; patch not applied';
  end if;
  execute replace(d, pat, rep);
end $$;
revoke all on function choose_item_vendor(uuid, uuid, text) from public;
grant execute on function choose_item_vendor(uuid, uuid, text) to caredesk_app;
