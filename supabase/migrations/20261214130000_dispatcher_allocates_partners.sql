-- The Dispatcher allocates the partners before the quote (user's decision, 14 Dec 2026).
-- 1. Coordinator review "Confirmed, provide service" (coordinator_complete_review, outcome confirm_service) sends the
--    case to the Dispatcher, not back to the agent: Dispatcher task, held by the one active Dispatcher, role notice kind
--    partner_needed. The coordinator adds the service lines (equipment / manpower) with the assessment.
-- 2. The Dispatcher (or a supervisor) chooses exactly one partner for each service line, then presses Submit to agent
--    (dispatcher_submit_partners): every line needs a partner; the hold ends, the case moves to Pricing when the
--    Enquiry gate is met, and the agent gets a "Partners allocated" hand-off notice to send the quotation and consent form.
--    The automatic hand-back when the last line got a partner (trigger zv_partner_found_hand_back) is gone: the
--    Dispatcher always submits.
-- 3. Only the Dispatcher or a supervisor chooses / changes a partner (choose_item_partner, choose_item_rate_partner,
--    clear_item_partner, choose_custom_partner); the agent asks the Dispatcher (ask_dispatcher_for_partner), also to change one.
-- 4. The customer no longer chooses a partner: the quote page (quote_terms_open) shows the allocated partner's name and
--    phone for each service, and quote_terms_respond ignores any choice.
-- 5. The consent form's point 10 is filled: "Service partner contact" (partner, phone, named staff or services) and
--    "Date / time of onboarding" (manpower visit, equipment arrival), from quote_terms_fields().
-- SecondMedic's own team shows as "Care@Home team" with the helpline, as before.

-- ---------------------------------------------------------------- shared: the allocated partner of every line
create or replace function public.case_partner_lines(p_case uuid)
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare v jsonb;
begin
  if not (is_service() or can_see_case(p_case)) then return '[]'::jsonb; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'item_id', ci.id,
      'name', coalesce(ci.service_name, s.name, 'Service'),
      'qty', ci.qty,
      'amount', ci.line_total,
      'kind', case when is_manpower_category(ci.category) then 'manpower'
                   when ci.category in ('equipment', 'beds') then 'equipment' else 'other' end,
      'partner_id', ci.partner_id,
      'partner_name', case when pv.id is null then null when pv.code = 'SM' then 'Care@Home team' else pv.name end,
      'partner_phone', case when pv.id is null then null
                            when pv.code = 'SM' then nullif(trim(w.support_number), '')
                            else coalesce(nullif(trim(pv.contact_phone), ''), nullif(trim(w.support_number), '')) end,
      'staff', coalesce((select jsonb_agg(distinct trim(d.staff_name)) from partner_deployments d
                          where d.case_item_id = ci.id and d.status <> 'cancelled' and nullif(trim(d.staff_name), '') is not null), '[]'::jsonb),
      'start_at', coalesce(
        (select min(d.scheduled_at) from partner_deployments d
          where d.case_item_id = ci.id and d.status <> 'cancelled' and d.scheduled_at is not null),
        ((coalesce(ci.service_start_on, c.requested_service_start_on, c.expected_discharge_on))::timestamp
          + coalesce((coalesce(c.booked_slot, c.preferred_slot) at time zone coalesce(nullif(w.timezone, ''), 'Asia/Kolkata'))::time, time '09:00'))
          at time zone coalesce(nullif(w.timezone, ''), 'Asia/Kolkata'))
    ) order by ci.created_at, ci.id), '[]'::jsonb)
    into v
  from case_items ci
  join cases c on c.id = ci.case_id
  join workspaces w on w.id = c.workspace_id
  left join services s on s.id = ci.service_id
  left join providers pv on pv.id = ci.partner_id
  where ci.case_id = p_case and not ci.excluded;
  return v;
end $$;
revoke all on function public.case_partner_lines(uuid) from public;
grant execute on function public.case_partner_lines(uuid) to caredesk_app;

-- consent form point 10: "Service partner contact (if shared)"
create or replace function public.quote_partner_contact(p_case uuid)
returns text
language plpgsql stable security definer
set search_path = public
as $$
declare v text;
begin
  select string_agg(x.txt, '; ' order by x.first) into v
  from (
    select l->>'partner_name' || coalesce(' (' || (l->>'partner_phone') || ')', '') || ': '
             || string_agg(coalesce((select string_agg(st, ', ') from jsonb_array_elements_text(l->'staff') st), l->>'name'), ', ' order by o) as txt,
           min(o) as first
    from jsonb_array_elements(case_partner_lines(p_case)) with ordinality t(l, o)
    where l->>'partner_name' is not null
    group by l->>'partner_name', l->>'partner_phone'
  ) x;
  return nullif(left(v, 190), '');
end $$;

-- consent form point 10: "Date / time of onboarding explanation"
create or replace function public.quote_onboarding(p_case uuid)
returns text
language plpgsql stable security definer
set search_path = public
as $$
declare v_tz text; v_man timestamptz; v_eqp timestamptz;
begin
  select coalesce(nullif(w.timezone, ''), 'Asia/Kolkata') into v_tz
    from cases c join workspaces w on w.id = c.workspace_id where c.id = p_case;
  select min((l->>'start_at')::timestamptz) filter (where l->>'kind' = 'manpower'),
         min((l->>'start_at')::timestamptz) filter (where l->>'kind' = 'equipment')
    into v_man, v_eqp
  from jsonb_array_elements(case_partner_lines(p_case)) l;
  return nullif(concat_ws('; ',
    'Manpower visit: ' || to_char(v_man at time zone v_tz, 'DD Mon YYYY, HH12:MI AM'),
    'Equipment arrival: ' || to_char(v_eqp at time zone v_tz, 'DD Mon YYYY, HH12:MI AM')), '');
end $$;
revoke all on function public.quote_partner_contact(uuid) from public;
revoke all on function public.quote_onboarding(uuid) from public;

-- ---------------------------------------------------------------- 1. coordinator review -> Dispatcher
create or replace function public.coordinator_complete_review(p_case uuid, p jsonb default '{}'::jsonb)
returns jsonb
language plpgsql security definer
set search_path to 'public'
as $function$
declare
  c       record;
  v_agent uuid;
  v_agent_name text;
  v_inv_name text;
  v_note text;
  v_assessment_diagnosis text;
  v_outcome text;
  v_number text;
  v_cb uuid;
  v_disp uuid;
begin
  if not has_role('coordinator') then
    raise exception 'Only coordinators can complete a case review';
  end if;

  v_note := nullif(trim(p->>'note'), '');
  if v_note is not null and length(v_note) > 2000 then
    raise exception 'Clinical notes / review note cannot exceed 2000 characters';
  end if;

  v_assessment_diagnosis := nullif(trim(p->>'assessment_diagnosis'), '');
  if v_assessment_diagnosis is not null and length(v_assessment_diagnosis) > 2000 then
    raise exception 'Assessment & diagnosis cannot exceed 2000 characters';
  end if;

  v_outcome := p->>'outcome';
  if v_outcome is null or v_outcome not in ('recheck_with_patient', 'confirm_service') then
    raise exception 'Outcome must be recheck_with_patient or confirm_service';
  end if;

  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  select full_name into v_inv_name from profiles where id = app_uid();

  -- Auto-claim if no coordinator assigned yet
  if c.coordinator_id is null then
    perform rpc_on();
    update cases set coordinator_id = app_uid() where id = p_case;
  elsif c.coordinator_id is distinct from app_uid() then
    raise exception 'You are not the coordinator for this case';
  end if;

  -- The agent who shares the quote: the intake agent, else the case's agent owner, else the least-loaded agent
  if c.intake_agent_id is not null then
    select id, full_name into v_agent, v_agent_name from profiles
    where id = c.intake_agent_id and workspace_id = c.workspace_id and active and role = 'agent';
  end if;
  if v_agent is null and c.owner_id is not null then
    select id, full_name into v_agent, v_agent_name from profiles
    where id = c.owner_id and workspace_id = c.workspace_id and active and role = 'agent';
  end if;
  if v_agent is null then
    select p.id, p.full_name into v_agent, v_agent_name
    from profiles p
    where p.workspace_id = c.workspace_id and p.role = 'agent' and p.active
    order by (
      select count(*) from cases x where x.owner_id = p.id and x.stage not in ('closed','cancelled')
    ), p.full_name, p.id
    limit 1;
  end if;

  perform rpc_on();
  update cases set
    requirements_reviewed_at = now(),
    requirements_reviewed_by = app_uid(),
    review_note = v_note,
    clinical_notes = coalesce(v_note, clinical_notes),
    assessment_diagnosis = coalesce(v_assessment_diagnosis, assessment_diagnosis),
    review_outcome = v_outcome,
    on_hold = false,
    owner_id = coalesce(v_agent, owner_id)
  where id = p_case;

  perform log_interaction(p_case, 'system', 'internal',
    'Coordinator review complete (' || case v_outcome when 'recheck_with_patient' then 'Re-check with patient' else 'Confirm service' end || ')'
      || coalesce(' by ' || v_inv_name, '')
      || case when v_outcome = 'confirm_service' then ' · sent to the Dispatcher to allocate partners'
              else coalesce(' · sent to agent ' || v_agent_name, ' · no active agent to send to') end,
    v_note);

  if v_outcome = 'confirm_service' then
    -- 20261214130000: the Dispatcher allocates a partner for every service, then submits the case to the agent
    perform set_case_task(p_case, 'dispatcher_task', 'Allocate a partner for every service, then Submit to agent');
    select case when count(*) = 1 then (array_agg(x.id))[1] end into v_disp
      from profiles x where x.workspace_id = c.workspace_id and x.role = 'dispatcher' and x.active;
    perform rpc_on();
    update cases set pending_with_user = v_disp where id = p_case and pending_with_user is distinct from v_disp;
    perform notify_role(c.workspace_id, 'dispatcher'::app_role, 'Allocate partners · ' || c.case_no,
      'The coordinator confirmed the service. Choose one partner for each service, then press Submit to agent.',
      '/cases/' || p_case, 'partner_needed');
  elsif v_agent is not null then
    select coalesce(nullif(c.decision_maker_mobile, ''), nullif(c.caller_mobile, ''), nullif(pt.mobile, ''), nullif(pt.alt_mobile, ''))
      into v_number from patients pt where pt.id = c.patient_id;
    if v_number is not null then
      insert into callbacks(workspace_id, case_id, number, patient_id, reason, due_at, assigned_to, notes)
      values (c.workspace_id, p_case, v_number, c.patient_id, 'recheck_with_patient', now(), v_agent,
        'Re-check with patient · ' || c.case_no || ' · the coordinator asked for re-confirmation with the patient')
      returning id into v_cb;
    end if;
    perform notify_user(v_agent, 'Re-check with patient · ' || c.case_no,
      'The coordinator asked you to re-confirm the requirement with the patient. Please call now.',
      '/cases/' || p_case, 'warning');
  end if;

  return jsonb_build_object('ok', true, 'case_id', p_case, 'outcome', v_outcome, 'owner_id', v_agent,
    'callback_id', v_cb, 'dispatcher', v_disp, 'reviewed_at', now());
end $function$;

-- ---------------------------------------------------------------- 2. Dispatcher: Submit to agent
create or replace function public.dispatcher_submit_partners(p_case uuid, p_note text default null)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  c record;
  v_missing text;
  v_link text;
  v_title text;
  v_body text;
  v_rows int;
  v_owner uuid;
  v_summary text;
begin
  if not has_role('dispatcher', 'supervisor') then
    raise exception 'Only the Dispatcher or a supervisor can submit the partners';
  end if;
  select id, workspace_id, case_no, stage::text as stage, owner_id into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then raise exception 'Case not found'; end if;
  if c.stage not in ('enquiry', 'pricing') then
    raise exception 'Partners are submitted before the quote is accepted (Enquiry or Pricing)';
  end if;
  if not exists (select 1 from case_items where case_id = p_case and not excluded) then
    raise exception 'The case has no services yet: the coordinator adds them with the assessment';
  end if;
  select string_agg(coalesce(service_name, 'Service'), ', ' order by created_at) into v_missing
    from case_items where case_id = p_case and not excluded and partner_id is null;
  if v_missing is not null then
    raise exception 'Choose a partner for every service first: %', v_missing;
  end if;
  if p_note is not null and length(p_note) > 500 then raise exception 'Note cannot exceed 500 characters'; end if;

  v_link := '/cases/' || c.id;
  perform rpc_on();
  update cases set pending_manual = false where id = c.id;
  perform refresh_case_step(c.id);

  -- the agent sends the quote in Pricing: move there when the Enquiry gate is met (else the agent moves it)
  if c.stage = 'enquiry' and coalesce((case_gates(c.id)->>'ready')::boolean, false) then
    begin
      perform advance_case(c.id, 'Partners allocated by the Dispatcher');
    exception when others then
      null;
    end;
  end if;

  select string_agg(x.txt, '; ') into v_summary from (
    select (l->>'name') || ': ' || coalesce(l->>'partner_name', '-') as txt
    from jsonb_array_elements(case_partner_lines(c.id)) l) x;

  insert into case_handoffs(workspace_id, case_id, kind, from_user, to_user, note)
  select c.workspace_id, c.id, 'manual_hand_off', app_uid(), x.pending_with_user,
         'Partners allocated: back to ' || coalesce(x.pending_with, 'the case team') || coalesce(' · ' || nullif(trim(p_note), ''), '')
    from cases x where x.id = c.id;
  perform log_interaction(c.id, 'system', 'internal', 'Partners allocated by the Dispatcher', concat_ws(' · ', v_summary, nullif(trim(p_note), '')));

  -- the hand-off notice the step change wrote (trg_case_pending_agent_notify) says why; else tell the agent here
  v_title := 'Partners allocated · ' || c.case_no;
  v_body := 'The Dispatcher allocated a partner for every service. Send the quotation and consent form to the patient.'
            || coalesce(' Note: ' || nullif(trim(p_note), ''), '');
  update notifications set title = v_title, body = v_body
   where link = v_link and kind = 'case_handoff' and created_at = now();
  get diagnostics v_rows = row_count;
  select owner_id into v_owner from cases where id = c.id;
  if v_rows = 0 and v_owner is not null and v_owner is distinct from app_uid() then
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (c.workspace_id, v_owner, 'case_handoff', v_title, v_body, v_link);
  end if;
  update notifications set read_at = now()
   where workspace_id = c.workspace_id and link = v_link and kind = 'partner_needed' and read_at is null;

  return (select jsonb_build_object('ok', true, 'stage', x.stage, 'pending_with', x.pending_with, 'owner_id', x.owner_id)
            from cases x where x.id = c.id);
end $$;
revoke all on function public.dispatcher_submit_partners(uuid, text) from public;
grant execute on function public.dispatcher_submit_partners(uuid, text) to caredesk_app;

drop trigger if exists zv_partner_found_hand_back on public.case_items;
drop function if exists public.trg_partner_found_hand_back();

-- ---------------------------------------------------------------- 3. agent asks the Dispatcher (also to change a partner)
create or replace function public.ask_dispatcher_for_partner(p_case uuid, p_note text default null::text)
returns jsonb
language plpgsql security definer
set search_path to 'public'
as $function$
declare
  c record;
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

  select string_agg(coalesce(service_name, 'Service'), ', ' order by created_at) into v_missing
    from case_items where case_id = p_case and not excluded and partner_id is null;
  v_note := coalesce('Find a partner for: ' || v_missing, 'Check the partners')
            || coalesce('. ' || nullif(trim(p_note), ''), '') || '. Then Submit to agent';
  perform set_case_task(p_case, 'dispatcher_task', v_note);

  -- the one active Dispatcher holds the case; with several (or none) it waits for any of them
  select case when count(*) = 1 then (array_agg(p.id))[1] end into v_disp
    from profiles p where p.workspace_id = c.workspace_id and p.role = 'dispatcher' and p.active;
  perform rpc_on();
  update cases set pending_with_user = v_disp where id = p_case and pending_with_user is distinct from v_disp;

  perform notify_role(c.workspace_id, 'dispatcher'::app_role,
                      case when v_missing is null then 'Check partners · ' else 'Find a partner · ' end || c.case_no, v_note,
                      '/cases/' || p_case, 'partner_needed');
  return jsonb_build_object('missing', v_missing, 'dispatcher', v_disp);
end $function$;

-- ---------------------------------------------------------------- patches (single lines: the test database has CRLF)
do $$
declare
  v_def text;
  v_new text;
  r record;
begin
  for r in select * from (values
      ('choose_item_partner', 'has_role(''agent'',''dispatcher'',''coordinator'',''supervisor'')', 'has_role(''dispatcher'',''supervisor'')'),
      ('choose_item_partner', 'Only the agent, coordinator or supervisor can choose a partner', 'Only the Dispatcher or a supervisor can choose a partner'),
      ('clear_item_partner', 'has_role(''agent'',''dispatcher'',''coordinator'',''supervisor'')', 'has_role(''dispatcher'',''supervisor'')'),
      ('clear_item_partner', 'Only the agent, coordinator or supervisor can change the partner', 'Only the Dispatcher or a supervisor can change the partner'),
      ('choose_item_rate_partner', 'has_role(''agent'', ''dispatcher'', ''coordinator'', ''supervisor'')', 'has_role(''dispatcher'', ''supervisor'')'),
      ('choose_item_rate_partner', 'Only the agent, coordinator or supervisor can choose a partner', 'Only the Dispatcher or a supervisor can choose a partner'),
      ('choose_custom_partner', 'has_role(''agent'', ''dispatcher'', ''supervisor'')', 'has_role(''dispatcher'', ''supervisor'')'),
      ('quote_terms_respond', 'if p_response = ''accepted'' and p_choices is not null and jsonb_typeof(p_choices) = ''array'' then',
                              'if false then  -- 20261214130000: the Dispatcher allocates the partner; the customer no longer chooses'),
      ('quote_terms_fields', '''hcs_email'', nullif(trim(w.support_email), '''')));',
                             '''hcs_email'', nullif(trim(w.support_email), ''''), ''partner_contact'', quote_partner_contact(p_case), ''onboarding'', quote_onboarding(p_case)));')
    ) t(fn, old, new)
  loop
    select pg_get_functiondef(p.oid) into v_def from pg_proc p
     where p.pronamespace = 'public'::regnamespace and p.proname = r.fn;
    if v_def is null or position(r.old in v_def) = 0 then
      raise exception '20261214130000: % does not contain the expected text: %', r.fn, r.old;
    end if;
    v_new := replace(v_def, r.old, r.new);
    execute v_new;
  end loop;
end $$;

-- ---------------------------------------------------------------- 4. the quote page shows the allocated partner
create or replace function public.quote_terms_open(p_hash text)
returns jsonb
language plpgsql security definer
set search_path to 'public'
as $function$
declare r quote_acceptances; c cases; v_state text;
begin
  if not is_service() then raise exception 'Not allowed'; end if;
  select * into r from quote_acceptances where token_hash = p_hash;
  if not found then return jsonb_build_object('error', 'invalid'); end if;
  select * into c from cases where id = r.case_id;
  v_state := case when r.status in ('accepted', 'rejected') then r.status
                  when r.status = 'superseded' then 'superseded'
                  when r.expires_at <= now() then 'expired'
                  else 'pending' end;
  return jsonb_build_object(
    'state', v_state, 'case_no', c.case_no, 'expires_at', r.expires_at, 'responded_at', r.responded_at,
    'terms_document_id', r.terms_document_id, 'terms_version', r.terms_version,
    'terms_title', (select title from terms_documents where id = r.terms_document_id),
    'subtotal', c.subtotal, 'discount', c.discount_amount, 'tax', c.tax_amount, 'total', r.quote_total,
    'items', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', l->>'item_id', 'name', l->>'name', 'qty', l->'qty', 'amount', l->'amount',
        'partner_name', l->>'partner_name', 'partner_phone', l->>'partner_phone') order by o), '[]'::jsonb)
      from jsonb_array_elements(case_partner_lines(c.id)) with ordinality t(l, o)
    )
  );
end $function$;
