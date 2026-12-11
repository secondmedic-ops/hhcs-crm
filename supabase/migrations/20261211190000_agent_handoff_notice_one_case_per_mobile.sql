-- Agent hand-off notice, and one open case per mobile number (11 Dec 2026).
-- 1. A case that becomes pending with the agent (cases.pending_with = 'agent') tells that agent with a notice of kind
--    'case_handoff', which the agent's screen shows as a card until opened or dismissed (Shell.jsx). Before this only
--    the coordinator and the Dispatcher had such a notice. Goes to pending_with_user when an active agent, else the
--    case owner, else the intake agent, else all agents (role notice). Not for a new case's first step, not about a
--    hand-off by the agent themself; the "Case assigned to you" line of the same hand-off becomes this notice.
-- 2. A mobile number has at most one open case. create_enquiry() returns the open case instead of a second one
--    ({duplicate: true, open_case: true, ...}); a ward request, an import row or a reopen that would make a second
--    one is refused. A number whose cases are all closed or cancelled can get a new case. Two clicks (or two people)
--    at the same moment are serialised by a lock on the number. Before this only a repeat within 5 seconds was caught.

-- ---------- 1. agent hand-off notice ----------
create or replace function trg_case_pending_agent_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_to uuid;
  v_me uuid := coalesce(app_uid(), '00000000-0000-0000-0000-000000000000'::uuid);
  v_link text := '/cases/' || new.id;
begin
  if new.pending_with is distinct from 'agent' then return null; end if;
  if old.pending_with is null then return null; end if;  -- a new case's first step is not a hand-off
  if old.pending_with = 'agent' and new.pending_with_user is not distinct from old.pending_with_user then return null; end if;
  if new.stage::text in ('closed', 'cancelled') then return null; end if;
  -- set_case_task() keeps the previous holder's id and the owner can be the coordinator: only an active agent counts
  select p.id into v_to from profiles p
   where p.id in (new.pending_with_user, new.owner_id, new.intake_agent_id) and p.active and p.role::text in ('agent', 'telecaller')
   order by (p.id = new.pending_with_user) desc nulls last, (p.id = new.owner_id) desc nulls last
   limit 1;
  if v_to = v_me then return null; end if;
  if v_to is not null then
    update notifications set kind = 'case_handoff', title = 'Case passed to you · ' || new.case_no,
           body = 'The case is now with you. Open it to continue.'
     where user_id = v_to and link = v_link and kind = 'case_assignment' and created_at = now();
    if found then return null; end if;
    if exists (select 1 from notifications n where n.user_id = v_to and n.link = v_link and n.kind = 'case_handoff' and n.created_at = now()) then
      return null;
    end if;
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (new.workspace_id, v_to, 'case_handoff', 'Case passed to you · ' || new.case_no,
            'The case is now with you. Open it to continue.', v_link);
  elsif not exists (select 1 from profiles p where p.id = v_me and p.role::text in ('agent', 'telecaller')) then
    insert into notifications(workspace_id, role, kind, title, body, link)
    values (new.workspace_id, 'agent', 'case_handoff', 'Case waiting for an agent · ' || new.case_no,
            'The case has no agent yet. Open it to continue.', v_link);
  end if;
  return null;
end $$;

drop trigger if exists case_pending_agent_notify on cases;
create trigger case_pending_agent_notify after update on cases
  for each row when (new.pending_with = 'agent'
    and (old.pending_with is distinct from new.pending_with or old.pending_with_user is distinct from new.pending_with_user))
  execute function trg_case_pending_agent_notify();

-- ---------- 2. one open case per mobile number ----------
-- The number of a case: its patient's mobile, else the caller's mobile. Locks the number until the transaction ends,
-- then returns the open case that already has it (or null).
create or replace function open_case_for_mobile(p_ws uuid, p_patient uuid, p_mobile text, p_except uuid default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_mob text := coalesce((select mobile from patients where id = p_patient and workspace_id = p_ws), norm_mobile(p_mobile));
  v_case uuid;
begin
  if p_patient is null and v_mob is null then return null; end if;
  perform pg_advisory_xact_lock(hashtextextended('case-mobile:' || p_ws || ':' || coalesce(v_mob, p_patient::text), 0));
  select c.id into v_case
  from cases c join patients pt on pt.id = c.patient_id
  where c.workspace_id = p_ws and c.stage::text not in ('closed', 'cancelled')
    and c.id is distinct from p_except
    and (c.patient_id = p_patient or coalesce(pt.mobile, c.caller_mobile) = v_mob)
  order by c.created_at desc limit 1;
  return v_case;
end $$;
revoke all on function open_case_for_mobile(uuid, uuid, text, uuid) from public, caredesk_app;

-- What create_enquiry() answers when the number already has an open case; null when it has none. Runs before the patient
-- is written, so the existing patient's details are not overwritten by a form that is not saved.
create or replace function enquiry_open_case(p_ws uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_mob text := norm_mobile(p->'patient'->>'mobile');
  v_pat uuid;
  v_case uuid;
  c record;
begin
  select id into v_pat from patients where workspace_id = p_ws and id = nullif(p->'patient'->>'patient_id', '')::uuid;
  if v_pat is null then
    select id into v_pat from patients where workspace_id = p_ws
      and (mobile = v_mob or (v_mob is null and lower(email) = lower(nullif(p->'patient'->>'email', '')))) limit 1;
  end if;
  -- on its own line: after waiting for another click's lock, the read below must see the case that click saved
  v_case := open_case_for_mobile(p_ws, v_pat, coalesce(v_mob, p->>'caller_mobile'));
  if v_case is null then return null; end if;
  select x.id, x.case_no, x.stage, x.patient_id, x.created_by, x.created_at, o.full_name as owner_name into c
  from cases x left join profiles o on o.id = x.owner_id
  where x.id = v_case;
  if coalesce(current_setting('app.doctor_intake', true), '') = 'on' then
    raise exception 'This mobile number already has an open case: %. The homecare team is already working on it.', c.case_no;
  end if;
  return jsonb_build_object('case_id', c.id, 'case_no', c.case_no, 'patient_id', c.patient_id, 'duplicate', true, 'open_case', true,
    'stage', c.stage, 'owner_name', c.owner_name,
    'just_created', c.created_by is not distinct from app_uid() and c.created_at > now() - interval '2 minutes');
end $$;
revoke all on function enquiry_open_case(uuid, jsonb) from public, caredesk_app;

-- Patched in place on single lines, which read the same with CRLF and LF line breaks.
do $$
declare
  d text;
  pat text;
begin
  d := pg_get_functiondef('public.create_enquiry(jsonb)'::regprocedure);
  if position('enquiry_open_case' in d) = 0 then
    pat := 'v_pat := upsert_patient(p->''patient'' || jsonb_build_object(''workspace_id'', v_ws));';
    if (length(d) - length(replace(d, pat, ''))) / length(pat) <> 1 then
      raise exception 'one_case_per_mobile: patient line not found exactly once in create_enquiry';
    end if;
    execute replace(d, pat,
      'declare v_open jsonb := enquiry_open_case(v_ws, p); begin if v_open is not null then return v_open; end if; end; ' || pat);
  end if;

  d := pg_get_functiondef('public.import_cases(jsonb)'::regprocedure);
  if position('open_case_for_mobile' in d) = 0 then
    pat := 'perform set_config(''app.routing'', ''off'', true);';
    if (length(d) - length(replace(d, pat, ''))) / length(pat) <> 1 then
      raise exception 'one_case_per_mobile: routing line not found exactly once in import_cases';
    end if;
    execute replace(d, pat,
      'if v_stage = ''enquiry'' and open_case_for_mobile(v_ws, v_pat, v_mob) is not null then raise exception ''This mobile number already has an open case''; end if; ' || pat);
  end if;

  d := pg_get_functiondef('public.reopen_case(uuid, text)'::regprocedure);
  if position('open_case_for_mobile' in d) = 0 then
    pat := 'if c.stage not in (''closed'',''cancelled'') then raise exception ''Case is not closed''; end if;';
    if (length(d) - length(replace(d, pat, ''))) / length(pat) <> 1 then
      raise exception 'one_case_per_mobile: stage line not found exactly once in reopen_case';
    end if;
    execute replace(d, pat, pat ||
      ' if open_case_for_mobile(c.workspace_id, c.patient_id, c.caller_mobile, p_case) is not null then raise exception ''This mobile number already has another open case; close that one first''; end if;');
  end if;
end $$;
