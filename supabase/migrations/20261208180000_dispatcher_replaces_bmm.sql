-- Book My Medicare is now only a vendor. The SecondMedic Dispatcher (equipment, manpower and the rest) does the
-- vendor side of every vendor-served case once the agent and coordinator have confirmed the requirements
-- (decision of 8 Dec 2026). 20261208070000 only relabelled existing cases; the rules still said 'bmm'.
--   1. The Dispatcher gets the vendor lead and job actions a supervisor has (provider portal, accept, plan and update
--      work orders, deployments, reached, live location, lead status, sheet import).
--   2. "Pending with": a case served by any vendor other than SecondMedic is pending with the Dispatcher at B2
--      (vendor accepts and assigns), D2 (reached patient) and Z1 (equipment pickup); never 'bmm' again.
--   3. Hand-offs: set_case_task takes dispatcher_task (the screen's "Dispatcher" choice was refused); bmm_task maps to it.
-- Functions are patched in place: each pattern must be found, unless the patch is already there (idempotent).
-- Patterns use \s+ for line breaks: function bodies have CRLF in some databases and LF in others.

-- 0. cases.pending_with only allowed 'bmm', so no case could ever be pending with the Dispatcher.
alter table public.cases drop constraint if exists cases_pending_with_check;
update public.cases set pending_with = 'dispatcher' where pending_with = 'bmm';
alter table public.cases add constraint cases_pending_with_check
  check (pending_with in ('agent', 'coordinator', 'dispatcher', 'doctor', 'field'));

create or replace function pg_temp.dispatcher_patch(p_fn text, p_pattern text, p_repl text, p_done text) returns void
language plpgsql as $$
declare v_fn regprocedure := to_regprocedure(p_fn); d text;
begin
  if v_fn is null then return; end if;  -- hand_off_case exists only in some databases
  d := pg_get_functiondef(v_fn);
  if d !~ p_pattern then
    if position(p_done in d) > 0 then return; end if;
    raise exception 'dispatcher_replaces_bmm: pattern not found in %: %', p_fn, p_pattern;
  end if;
  execute regexp_replace(d, p_pattern, p_repl, 'g');
end $$;

-- 1. Vendor lead and job actions
select pg_temp.dispatcher_patch('public.provider_portal_manage(uuid)',
  $p$\(has_role\('supervisor'\) or \(has_role\('coordinator'\)$p$,
  $r$(has_role('supervisor','dispatcher') or (has_role('coordinator')$r$, $d$has_role('supervisor','dispatcher')$d$);
select pg_temp.dispatcher_patch('public.provider_portal_visible(uuid)',
  $p$has_role\('supervisor','client_manager','client_clinical','medical_desk'\)$p$,
  $r$has_role('supervisor','dispatcher','client_manager','client_clinical','medical_desk')$r$, $d$'supervisor','dispatcher','client_manager'$d$);
select pg_temp.dispatcher_patch('public.provider_portal(uuid)',
  $p$has_role\('provider','field_staff','supervisor',$p$,
  $r$has_role('provider','field_staff','dispatcher','supervisor',$r$, $d$'field_staff','dispatcher','supervisor'$d$);
select pg_temp.dispatcher_patch('public.import_referral_updates(jsonb)',
  $p$has_role\('provider','supervisor','client_manager'\)$p$,
  $r$has_role('provider','dispatcher','supervisor','client_manager')$r$, $d$'provider','dispatcher','supervisor'$d$);
select pg_temp.dispatcher_patch('public.log_deployment(uuid,jsonb)',
  $p$has_role\('supervisor','client_manager','coordinator'\)$p$,
  $r$has_role('supervisor','dispatcher','client_manager','coordinator')$r$, $d$'supervisor','dispatcher','client_manager','coordinator'$d$);
select pg_temp.dispatcher_patch('public.provider_mark_reached(uuid,timestamptz,text)',
  $p$or has_role\('supervisor'\)$p$,
  $r$or has_role('supervisor','dispatcher')$r$, $d$has_role('supervisor','dispatcher')$d$);
select pg_temp.dispatcher_patch('public.set_location_sharing(uuid,boolean)',
  $p$has_role\('admin','supervisor'\)$p$,
  $r$has_role('admin','supervisor','dispatcher')$r$, $d$has_role('admin','supervisor','dispatcher')$d$);
select pg_temp.dispatcher_patch('public.update_referral(uuid,text,text,timestamptz)',
  $p$is_service\(\) or has_role\('supervisor','client_manager'\)$p$,
  $r$is_service() or has_role('supervisor','dispatcher','client_manager')$r$, $d$has_role('supervisor','dispatcher','client_manager')$d$);

-- 2. Pending with: vendor work is the Dispatcher's. The rules live in case_step_of() in production; in a database
-- built from the migrations alone case_step_of() only wraps case_step_fields(), which holds them.
do $$
declare v_fn text := case when to_regprocedure('public.case_step_fields(uuid)') is not null
                            and pg_get_functiondef('public.case_step_of(uuid)'::regprocedure) like '%case_step_fields%'
                          then 'public.case_step_fields(uuid)' else 'public.case_step_of(uuid)' end;
begin
  perform pg_temp.dispatcher_patch(v_fn,
    $p$v_referral\.pv_code = 'BMM'$p$, $r$v_referral.pv_code <> 'SM'$r$, $d$v_referral.pv_code <> 'SM'$d$);
  -- Z1 had the test the wrong way round (SecondMedic cases went to BMM); equipment pickup is vendor work.
  perform pg_temp.dispatcher_patch(v_fn,
    $p$if v_has_sm_referral then(\s+)v_step := 'Z1';(\s+)v_holder := 'bmm';$p$,
    $r$if true then -- equipment pickup goes to the Dispatcher\1v_step := 'Z1';\2v_holder := 'dispatcher';$r$,
    $d$equipment pickup goes to the Dispatcher$d$);
  perform pg_temp.dispatcher_patch(v_fn,
    $p$v_holder := 'bmm';$p$, $r$v_holder := 'dispatcher';$r$, $d$v_holder := 'dispatcher';$d$);
end $$;

-- 3. Hand-offs
select pg_temp.dispatcher_patch('public.set_case_task(uuid,text,text)',
  $p$when 'bmm_task' then 'bmm'$p$,
  $r$when 'bmm_task' then 'dispatcher' when 'dispatcher_task' then 'dispatcher'$r$, $d$'dispatcher_task'$d$);
select pg_temp.dispatcher_patch('public.hand_off_case(uuid,text,uuid,text)',
  $p$p_to not in \('agent','coordinator','bmm','doctor','field'\)$p$,
  $r$p_to not in ('agent','coordinator','dispatcher','doctor','field')$r$, $d$'coordinator','dispatcher','doctor','field'$d$);
select pg_temp.dispatcher_patch('public.hand_off_case(uuid,text,uuid,text)',
  $p$Hand off to agent, coordinator, bmm, doctor or field$p$,
  $r$Hand off to agent, coordinator, dispatcher, doctor or field$r$, $d$coordinator, dispatcher, doctor$d$);
select pg_temp.dispatcher_patch('public.hand_off_case(uuid,text,uuid,text)',
  $p$when 'bmm' then pr\.role = 'provider'$p$,
  $r$when 'dispatcher' then pr.role = 'dispatcher'$r$, $d$when 'dispatcher' then pr.role = 'dispatcher'$d$);
select pg_temp.dispatcher_patch('public.hand_off_case(uuid,text,uuid,text)',
  $p$when 'bmm' then 'BMM'$p$,
  $r$when 'dispatcher' then 'Dispatcher'$r$, $d$when 'dispatcher' then 'Dispatcher'$d$);
select pg_temp.dispatcher_patch('public.hand_off_case(uuid,text,uuid,text)',
  $p$elsif p_to in \('agent','coordinator','doctor'\) then$p$,
  $r$elsif p_to in ('agent','coordinator','doctor','dispatcher') then$r$, $d$'coordinator','doctor','dispatcher'$d$);

-- Open cases: vendor steps recomputed with the new rule (manual hand-offs are kept).
do $$
declare r record;
begin
  for r in select id from cases where stage in ('booking','deployment','closure') and not coalesce(pending_manual, false) loop
    perform refresh_case_step(r.id);
  end loop;
end $$;
