-- Coordinator -> Homecare Patient Investigator, database side. Targeted: renames only what says "coordinator".
--   1. role value: app_role 'coordinator' renamed in place to 'investigator' (every profile and every enum-typed
--      policy/constraint follows automatically; no ADD VALUE, which cannot be used in the same transaction)
--   2. columns: cases.coordinator_id / coordinator_rounds, hospital_locations.coordinator_id, v_cases output columns
--   3. data: workspace settings keys, case_handoffs.kind, assignment role text, template / matrix / knowledge wording
--   4. functions: each function whose current body mentions coordinator, from its live definition with the word
--      replaced. Same signature -> CREATE OR REPLACE. Renamed name or parameter -> drop old, create new, same grants.
--   5. policies that compare role as TEXT (enum ones were renamed by step 1)
-- Generated from the database built by all earlier migrations; nothing else is touched.

-- 1. role value
alter type public.app_role rename value 'coordinator' to 'investigator';

-- 2. columns
alter table public.cases rename column coordinator_id to investigator_id;
alter table public.cases rename column coordinator_rounds to investigator_rounds;
alter table public.hospital_locations rename column coordinator_id to investigator_id;
alter table public.cases rename constraint cases_coordinator_id_fkey to cases_investigator_id_fkey;
alter table public.hospital_locations rename constraint hospital_locations_coordinator_id_fkey to hospital_locations_investigator_id_fkey;
alter table public.v_cases rename column coordinator_id to investigator_id;
alter table public.v_cases rename column coordinator_name to investigator_name;
alter table public.v_cases rename column needs_coordinator to needs_investigator;

-- 3. data
update public.workspaces set settings = (settings - 'coordinator_round_limit' - 'default_coordinator_id' - 'branch_coordinators')
  || case when settings ? 'coordinator_round_limit' then jsonb_build_object('investigator_round_limit', settings->'coordinator_round_limit') else '{}'::jsonb end
  || case when settings ? 'default_coordinator_id' then jsonb_build_object('default_investigator_id', settings->'default_coordinator_id') else '{}'::jsonb end
  || case when settings ? 'branch_coordinators' then jsonb_build_object('branch_investigators', settings->'branch_coordinators') else '{}'::jsonb end
where settings ?| array['coordinator_round_limit', 'default_coordinator_id', 'branch_coordinators'];

alter table public.case_handoffs drop constraint case_handoffs_kind_check;
update public.case_handoffs set kind = 'investigator_changed' where kind = 'coordinator_changed';
alter table public.case_handoffs add constraint case_handoffs_kind_check check (kind in ('investigator_changed', 'review_done', 'sent_back', 'extra_round'));

update public.assignments set role = 'investigator' where role = 'coordinator';
update public.partner_deployments set assigned_person_role = 'investigator' where assigned_person_role = 'coordinator';

update public.templates set body = replace(replace(replace(replace(body, 'Care Coordinator', 'Homecare Patient Investigator'), 'COORDINATOR', 'INVESTIGATOR'), 'Coordinator', 'Investigator'), 'coordinator', 'investigator') where body ilike '%coordinator%';
update public.templates set title = replace(replace(replace(replace(title, 'Care Coordinator', 'Homecare Patient Investigator'), 'COORDINATOR', 'INVESTIGATOR'), 'Coordinator', 'Investigator'), 'coordinator', 'investigator') where title ilike '%coordinator%';
update public.escalation_matrix set owner_label = replace(replace(replace(replace(owner_label, 'Care Coordinator', 'Homecare Patient Investigator'), 'COORDINATOR', 'INVESTIGATOR'), 'Coordinator', 'Investigator'), 'coordinator', 'investigator') where owner_label ilike '%coordinator%';
update public.service_knowledge set prep = replace(replace(replace(replace(prep, 'Care Coordinator', 'Homecare Patient Investigator'), 'COORDINATOR', 'INVESTIGATOR'), 'Coordinator', 'Investigator'), 'coordinator', 'investigator') where prep ilike '%coordinator%';
update public.service_knowledge set faq = replace(replace(replace(replace(faq, 'Care Coordinator', 'Homecare Patient Investigator'), 'COORDINATOR', 'INVESTIGATOR'), 'Coordinator', 'Investigator'), 'coordinator', 'investigator') where faq ilike '%coordinator%';

-- 4a. functions whose name or a parameter name changes: drop the old signature (callers use the new one)
drop function public.agent_reassign_coordinator(uuid,uuid,text);
drop function public.allow_extra_coordinator_round(uuid,text);
drop function public.assign_case_coordinator(uuid);
drop function public.assign_coordinator(uuid,uuid);
drop function public.assign_ward_coordinator(uuid);
drop function public.claim_case_coordinator(uuid);
drop function public.confirm_booking(uuid,timestamp with time zone,uuid,uuid);
drop function public.coordinator_complete_review(uuid,jsonb);
drop function public.coordinator_directory();
drop function public.send_back_to_coordinator(uuid,text);

-- 4b. functions, from their current definitions with coordinator -> investigator

-- agent_reassign_coordinator(uuid,uuid,text)  ->  agent_reassign_investigator
CREATE OR REPLACE FUNCTION public.agent_reassign_investigator(p_case uuid, p_investigator uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c record;
  v_old_coord uuid;
  v_new_coord_name text;
begin
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  if not (has_role('admin', 'administrator', 'supervisor') or c.intake_agent_id = app_uid() or c.owner_id = app_uid() or c.investigator_id = app_uid()) then
    raise exception 'Only intake agent, case owner, investigator, supervisor or admin can reassign investigator';
  end if;

  if c.stage not in ('enquiry', 'pricing') then
    raise exception 'Investigator can only be reassigned while stage is enquiry or pricing';
  end if;

  if nullif(trim(p_reason), '') is null then
    raise exception 'Reassignment reason is required';
  end if;

  select full_name into v_new_coord_name
  from profiles
  where id = p_investigator
    and workspace_id = c.workspace_id
    and active
    and role = 'investigator';

  if v_new_coord_name is null then
    raise exception 'Target must be an active investigator in the workspace';
  end if;

  v_old_coord := c.investigator_id;

  if v_old_coord = p_investigator then
    return jsonb_build_object('ok', true, 'investigator_id', p_investigator, 'investigator_name', v_new_coord_name, 'message', 'Investigator is already assigned to ' || v_new_coord_name);
  end if;

  perform rpc_on();
  update cases set
    investigator_id = p_investigator,
    owner_id = case when requirements_reviewed_at is null then p_investigator else owner_id end,
    updated_at = now()
  where id = p_case;

  insert into case_handoffs(workspace_id, case_id, kind, from_user, to_user, note)
  values (c.workspace_id, p_case, 'investigator_changed', v_old_coord, p_investigator, p_reason);

  insert into audit_log(workspace_id, table_name, record_id, action, changes, actor_id)
  values (c.workspace_id, 'cases', p_case, 'agent_reassign_investigator',
          jsonb_build_object('from_investigator', v_old_coord, 'to_investigator', p_investigator), app_uid());

  perform log_interaction(p_case, 'system', 'internal',
    'Investigator reassigned to ' || v_new_coord_name, p_reason);

  perform notify_user(p_investigator, 'Case ' || c.case_no || ' assigned to you',
    'Investigator reassigned: ' || p_reason, '/cases/' || p_case, 'info');

  return jsonb_build_object('ok', true, 'investigator_id', p_investigator, 'investigator_name', v_new_coord_name);
end $function$;
revoke all on function public.agent_reassign_investigator(uuid,uuid,text) from public;
grant execute on function public.agent_reassign_investigator(uuid,uuid,text) to caredesk_app;

-- allow_extra_coordinator_round(uuid,text)  ->  allow_extra_investigator_round
CREATE OR REPLACE FUNCTION public.allow_extra_investigator_round(p_case uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c record;
begin
  if not has_role('admin', 'administrator', 'supervisor') then
    raise exception 'Only supervisors and admins can allow extra review rounds';
  end if;

  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  if nullif(trim(p_reason), '') is null then
    raise exception 'Reason is required to allow an extra round';
  end if;

  perform rpc_on();
  update cases set
    extra_rounds = extra_rounds + 1
  where id = p_case;

  insert into case_handoffs (workspace_id, case_id, kind, from_user, note)
  values (c.workspace_id, p_case, 'extra_round', app_uid(), p_reason);

  perform log_interaction(p_case, 'system', 'internal',
    'Supervisor allowed extra review round: ' || p_reason, null, null,
    jsonb_build_object('extra_rounds', c.extra_rounds + 1, 'reason', p_reason));

  return jsonb_build_object('ok', true, 'extra_rounds', c.extra_rounds + 1);
end $function$;
revoke all on function public.allow_extra_investigator_round(uuid,text) from public;
grant execute on function public.allow_extra_investigator_round(uuid,text) to caredesk_app;

-- assign_case_coordinator(uuid)  ->  assign_case_investigator
CREATE OR REPLACE FUNCTION public.assign_case_investigator(p_case uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c record;
  v_ws uuid;
  v_coord uuid;
  v_name text;
  v_how text;
  v_bc_uuid text;
  v_dc_uuid text;
begin
  select c2.*, c2.workspace_id as ws_id into c from cases c2 where c2.id = p_case for update;
  if not found then return null; end if;
  v_ws := c.workspace_id;

  -- Priority 1: hospital_locations.investigator_id
  if c.hospital_location_id is not null then
    select hl.investigator_id into v_coord
    from hospital_locations hl
    where hl.id = c.hospital_location_id and hl.investigator_id is not null;
    if found and v_coord is not null then
      select full_name into v_name from profiles where id = v_coord and workspace_id = v_ws and active and role = 'investigator';
      if v_name is not null then
        v_how := 'hospital location investigator';
      else
        v_coord := null;
      end if;
    else
      v_coord := null;
    end if;
  end if;

  -- Priority 2: workspaces.settings->'branch_investigators'->>(cases.branch)
  if v_coord is null and c.branch is not null then
    select w.settings->'branch_investigators'->>c.branch into v_bc_uuid
    from workspaces w where w.id = v_ws;
    if v_bc_uuid is not null then
      begin
        v_coord := v_bc_uuid::uuid;
        select full_name into v_name from profiles where id = v_coord and workspace_id = v_ws and active and role = 'investigator';
        if not found or v_name is null then
          v_coord := null;
        else
          v_how := 'branch investigator setting';
        end if;
      exception when others then
        v_coord := null;
      end;
    end if;
  end if;

  -- Priority 3: workspaces.settings->>'default_investigator_id'
  if v_coord is null then
    select w.settings->>'default_investigator_id' into v_dc_uuid
    from workspaces w where w.id = v_ws;
    if v_dc_uuid is not null and v_dc_uuid <> '' then
      begin
        v_coord := v_dc_uuid::uuid;
        select full_name into v_name from profiles where id = v_coord and workspace_id = v_ws and active and role = 'investigator';
        if not found or v_name is null then
          v_coord := null;
        else
          v_how := 'default investigator setting';
        end if;
      exception when others then
        v_coord := null;
      end;
    end if;
  end if;

  -- Priority 4: active investigator with fewest open cases
  if v_coord is null then
    select p.id, p.full_name into v_coord, v_name
    from profiles p
    where p.workspace_id = v_ws and p.role = 'investigator' and p.active
    order by (select count(*) from cases x where x.investigator_id = p.id and x.stage not in ('closed','cancelled')),
             p.full_name, p.id
    limit 1;
    if found and v_coord is not null then
      v_how := 'fewest open cases';
    end if;
  end if;

  if v_coord is null then
    -- No investigator available: log and leave as-is
    perform log_interaction(p_case, 'system', 'internal',
      'No investigator available – case flagged for manual assignment', null);
    return null;
  end if;

  update cases set
    investigator_id = v_coord,
    owner_id = v_coord
  where id = p_case;

  perform log_interaction(p_case, 'system', 'internal',
    'Investigator assigned: ' || v_name || ' (' || v_how || ')', null, null,
    jsonb_build_object('investigator_id', v_coord, 'investigator_name', v_name));

  return v_coord;
end $function$;
revoke all on function public.assign_case_investigator(uuid) from public;
grant execute on function public.assign_case_investigator(uuid) to caredesk_app;

-- assign_coordinator(uuid,uuid)  ->  assign_investigator
CREATE OR REPLACE FUNCTION public.assign_investigator(p_case uuid, p_investigator uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c record;
  pr record;
begin
  if not (has_role('supervisor','investigator') or is_ops()) then raise exception 'Not allowed for your role'; end if;
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then raise exception 'Case not found'; end if;

  select * into pr from profiles where id = p_investigator and workspace_id = c.workspace_id and role = 'investigator' and active;
  if not found then raise exception 'Choose an active Homecare Patient Investigator in this workspace'; end if;

  update cases set investigator_id = p_investigator where id = p_case;

  perform log_interaction(p_case, 'system', 'internal',
    'Homecare Patient Investigator SPOC assigned: ' || pr.full_name, null, null,
    jsonb_build_object('investigator_id', p_investigator, 'investigator_name', pr.full_name));

  return jsonb_build_object('case_id', p_case, 'investigator_id', p_investigator, 'investigator_name', pr.full_name);
end $function$;
revoke all on function public.assign_investigator(uuid,uuid) from public;
grant execute on function public.assign_investigator(uuid,uuid) to caredesk_app;

-- assign_ward_coordinator(uuid)  ->  assign_ward_investigator
CREATE OR REPLACE FUNCTION public.assign_ward_investigator(p_case uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c record;
  v_coord uuid;
begin
  -- Legacy ward-doctor path: use the doctor's own investigator first (existing logic)
  select id, workspace_id, investigator_id, referring_doctor_id into c from cases where id = p_case for update;
  if not found then return null; end if;
  if c.investigator_id is not null then return c.investigator_id; end if;

  -- Try doctor's own investigator
  if c.referring_doctor_id is not null then
    select p.id into v_coord
    from staff_reporting r
    join profiles p on p.id = r.manager_id
    where r.staff_id = c.referring_doctor_id and r.effective_to is null
      and p.workspace_id = c.workspace_id and p.role = 'investigator' and p.active
    limit 1;
    if found and v_coord is not null then
      update cases set
        investigator_id = v_coord,
        owner_id = case when owner_id is null or exists (select 1 from profiles p2 where p2.id = owner_id and p2.role::text = 'ward_doctor') then v_coord else owner_id end
      where id = p_case;
      perform log_interaction(p_case, 'system', 'internal',
        'Ward request assigned to Homecare Patient Investigator (' || v_coord::text || ') – doctor''s investigator', null, null,
        jsonb_build_object('investigator_id', v_coord));
      return v_coord;
    end if;
  end if;

  -- Fall back to general assignment
  return assign_case_investigator(p_case);
end $function$;
revoke all on function public.assign_ward_investigator(uuid) from public;
grant execute on function public.assign_ward_investigator(uuid) to caredesk_app;

-- claim_case_coordinator(uuid)  ->  claim_case_investigator
CREATE OR REPLACE FUNCTION public.claim_case_investigator(p_case uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c record;
  v_name text;
begin
  if not has_role('investigator') then
    raise exception 'Only investigators can claim a case';
  end if;
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;
  if c.stage in ('closed', 'cancelled') then
    raise exception 'Case is already %', c.stage;
  end if;
  if c.investigator_id is not null and c.investigator_id is distinct from app_uid() then
    raise exception 'Case already has a investigator assigned';
  end if;

  select full_name into v_name from profiles where id = app_uid() and workspace_id = c.workspace_id and active;
  perform rpc_on();
  update cases set
    investigator_id = app_uid(),
    owner_id = case when requirements_reviewed_at is null then app_uid() else owner_id end
  where id = p_case;

  perform log_interaction(p_case, 'system', 'internal',
    'Investigator claimed: ' || coalesce(v_name, 'Investigator'), null, null,
    jsonb_build_object('investigator_id', app_uid(), 'investigator_name', v_name));

  return jsonb_build_object(
    'case_id', p_case,
    'investigator_id', app_uid(),
    'investigator_name', v_name,
    'owner_id', case when c.requirements_reviewed_at is null then app_uid() else c.owner_id end
  );
end $function$;
revoke all on function public.claim_case_investigator(uuid) from public;
grant execute on function public.claim_case_investigator(uuid) to caredesk_app;

-- confirm_booking(uuid,timestamp with time zone,uuid,uuid)  ->  confirm_booking
CREATE OR REPLACE FUNCTION public.confirm_booking(p_case uuid, p_slot timestamp with time zone, p_investigator uuid DEFAULT NULL::uuid, p_template uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare c record; v_text text;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  select * into c from cases where id = p_case;
  if c.stage <> 'booking' then raise exception 'Case must be in Booking'; end if;
  perform rpc_on();
  update cases set booked_slot = p_slot, booking_confirmed_at = now(),
    investigator_id = coalesce(p_investigator, investigator_id) where id = p_case;
  if p_template is not null then v_text := render_template(p_template, p_case); end if;
  perform log_interaction(p_case, 'whatsapp', 'outbound',
    'Booking confirmed for ' || to_char(p_slot at time zone 'Asia/Kolkata','DD Mon HH24:MI') || ' · confirmation sent', v_text, 'Message copy');
  return jsonb_build_object('text', v_text);
end $function$;
revoke all on function public.confirm_booking(uuid,timestamp with time zone,uuid,uuid) from public;
grant execute on function public.confirm_booking(uuid,timestamp with time zone,uuid,uuid) to caredesk_app;

-- coordinator_complete_review(uuid,jsonb)  ->  investigator_complete_review
CREATE OR REPLACE FUNCTION public.investigator_complete_review(p_case uuid, p jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c record;
  v_agent uuid;
  v_agent_name text;
  v_has_call boolean;
  v_has_visit boolean;
  v_note text;
begin
  if not has_role('investigator') then
    raise exception 'Only investigators can complete a case review';
  end if;

  v_note := nullif(trim(p->>'note'), '');
  if v_note is not null and length(v_note) > 2000 then
    raise exception 'Clinical notes / review note cannot exceed 2000 characters';
  end if;

  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  if c.investigator_id is distinct from app_uid() then
    raise exception 'You are not the investigator for this case';
  end if;

  select exists (
    select 1 from calls where case_id = p_case
  ) into v_has_call;

  select exists (
    select 1 from discharge_assessments where case_id = p_case and visited_at is not null
  ) into v_has_visit;

  if not (v_has_call or v_has_visit) then
    raise exception 'Review requires at least one call or on-site assessment logged for this case';
  end if;

  if c.intake_agent_id is not null then
    select id, full_name into v_agent, v_agent_name
    from profiles
    where id = c.intake_agent_id
      and workspace_id = c.workspace_id
      and active = true
      and role = 'agent';
  end if;

  if v_agent is null then
    select p.id, p.full_name into v_agent, v_agent_name
    from profiles p
    where p.workspace_id = c.workspace_id and p.role = 'agent' and p.active
    order by (select count(*) from cases x where x.owner_id = p.id and x.stage not in ('closed','cancelled')),
             p.full_name, p.id
    limit 1;
  end if;

  perform rpc_on();
  update cases set
    requirements_reviewed_at = now(),
    requirements_reviewed_by = app_uid(),
    review_note = v_note,
    clinical_notes = coalesce(v_note, clinical_notes),
    owner_id = v_agent
  where id = p_case;

  insert into case_handoffs(workspace_id, case_id, kind, from_user, to_user, note)
  values (c.workspace_id, p_case, 'review_done', app_uid(), v_agent, v_note);

  perform log_interaction(p_case, 'system', 'internal',
    'Investigator review complete · handing back to agent' || coalesce(' · ' || v_agent_name, ''), null);

  if v_agent is not null then
    perform notify_user(v_agent, 'Case ' || c.case_no || ' ready for pricing',
      'Investigator review complete – please proceed with pricing.',
      '/cases/' || p_case, 'info');
  end if;

  return jsonb_build_object('ok', true, 'owner_id', v_agent, 'reviewed_at', now());
end $function$;
revoke all on function public.investigator_complete_review(uuid,jsonb) from public;
grant execute on function public.investigator_complete_review(uuid,jsonb) to caredesk_app;

-- coordinator_directory()  ->  investigator_directory
CREATE OR REPLACE FUNCTION public.investigator_directory()
 RETURNS TABLE(id uuid, name text, area text, city text, locations text, open_cases bigint)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if not (is_ops() or has_role('agent', 'investigator', 'supervisor', 'admin', 'administrator', 'medical_desk', 'client_manager', 'client_clinical')) then
    raise exception 'Not allowed for your role';
  end if;
  return query
  select
    p.id,
    p.full_name as name,
    p.area,
    coalesce(string_agg(distinct hl.branch, ', '), '') as city,
    coalesce(string_agg(distinct hl.branch || ' - ' || hl.building, ', '), '') as locations,
    (select count(*) from cases x where x.investigator_id = p.id and x.stage not in ('closed','cancelled')) as open_cases
  from profiles p
  left join hospital_locations hl on hl.investigator_id = p.id and hl.workspace_id = p.workspace_id and hl.active
  where p.workspace_id = me_ws()
    and p.active
    and p.role = 'investigator'
  group by p.id, p.full_name, p.area
  order by p.full_name;
end $function$;
revoke all on function public.investigator_directory() from public;
grant execute on function public.investigator_directory() to caredesk_app;

-- send_back_to_coordinator(uuid,text)  ->  send_back_to_investigator
CREATE OR REPLACE FUNCTION public.send_back_to_investigator(p_case uuid, p_note text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c record;
  v_limit int;
  v_started boolean;
begin
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  if not (has_role('admin', 'administrator', 'supervisor') or c.intake_agent_id = app_uid() or c.owner_id = app_uid()) then
    raise exception 'Only intake agent, case owner, supervisor or admin can send case back to investigator';
  end if;

  if nullif(trim(p_note), '') is null then
    raise exception 'Agent note is required when sending back to investigator';
  end if;

  if c.requirements_reviewed_at is null then
    raise exception 'Case requirements have not been reviewed by investigator yet';
  end if;

  if c.stage in ('booking', 'deployment', 'completion', 'payment', 'closure', 'closed', 'cancelled') then
    raise exception 'Cannot send back to investigator once service starts';
  end if;

  select exists (
    select 1 from partner_deployments pd where pd.case_id = p_case and pd.reached_patient_at is not null
  ) into v_started;

  if v_started then
    raise exception 'Cannot send back to investigator once service deployment has reached patient';
  end if;

  select coalesce((w.settings->>'investigator_round_limit')::int, 3) into v_limit
  from workspaces w where w.id = c.workspace_id;

  if c.investigator_rounds >= v_limit + c.extra_rounds then
    raise exception 'Round limit reached. A supervisor must allow another round.';
  end if;

  perform rpc_on();
  update cases set
    investigator_rounds = investigator_rounds + 1,
    requirements_reviewed_at = null,
    requirements_reviewed_by = null,
    review_note = null,
    owner_id = coalesce(investigator_id, owner_id)
  where id = p_case;

  insert into case_handoffs (workspace_id, case_id, kind, from_user, to_user, note)
  values (c.workspace_id, p_case, 'sent_back', app_uid(), c.investigator_id, p_note);

  if c.investigator_id is not null then
    perform notify_user(c.investigator_id, 'Case sent back by agent', 'Agent sent case back for review (Round ' || (c.investigator_rounds + 1) || '): ' || p_note, '/cases/' || p_case, 'warning');
  end if;

  perform log_interaction(p_case, 'system', 'internal',
    'Case sent back to investigator (Round ' || (c.investigator_rounds + 1) || '): ' || p_note, null, null,
    jsonb_build_object('round', c.investigator_rounds + 1, 'note', p_note));

  return jsonb_build_object('ok', true, 'investigator_rounds', c.investigator_rounds + 1);
end $function$;
revoke all on function public.send_back_to_investigator(uuid,text) from public;
grant execute on function public.send_back_to_investigator(uuid,text) to caredesk_app;

-- activated_cases_dashboard(timestamp with time zone,timestamp with time zone,text,text)
CREATE OR REPLACE FUNCTION public.activated_cases_dashboard(p_from timestamp with time zone DEFAULT NULL::timestamp with time zone, p_to timestamp with time zone DEFAULT NULL::timestamp with time zone, p_range text DEFAULT NULL::text, p_period_label text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_ws uuid := me_ws();
  v_tz text;
  v_from timestamptz;
  v_to timestamptz;
  v_can_margin boolean;
  v_uid uuid := app_uid();
  v_is_senior boolean := has_role('supervisor','administrator','client_manager','client_clinical','admin','medical_desk');
  v_res jsonb;
begin
  if not (has_role('investigator','supervisor','administrator','client_manager','client_clinical','admin','agent','telecaller','field_staff','nurse','doctor','physiotherapist')) then
    raise exception 'Not allowed for your role';
  end if;

  select coalesce(timezone, 'Asia/Kolkata') into v_tz from workspaces where id = v_ws;
  v_can_margin := has_role('investigator','supervisor','administrator','admin')
               or exists (
                 select 1 from cases c
                 where c.workspace_id = v_ws and can_see_case_margin(c.id, v_uid)
               );

  -- Resolve time bounds
  if p_from is not null and p_to is not null then
    v_from := p_from;
    v_to := p_to;
  elsif p_range = 'week' then
    v_from := date_trunc('week', now() at time zone v_tz) at time zone v_tz;
    v_to := now();
  elsif p_range = 'last_month' then
    v_from := (date_trunc('month', now() at time zone v_tz) - interval '1 month') at time zone v_tz;
    v_to := (date_trunc('month', now() at time zone v_tz) - interval '1 second') at time zone v_tz;
  else
    v_from := coalesce(p_from, date_trunc('month', now() at time zone v_tz) at time zone v_tz);
    v_to := coalesce(p_to, now());
  end if;

  with activated as (
    select
      c.id,
      c.case_no,
      c.stage,
      c.journey_state,
      c.total,
      c.subtotal,
      c.discount_amount,
      c.service_completed_at,
      c.created_at,
      c.branch,
      c.hospital_name,
      c.hospital_building,
      c.hospital_floor,
      c.hospital_block,
      c.hospital_ward,
      c.hospital_bed,
      c.hospital_room,
      c.treating_doctor,
      pt.full_name as patient_name,
      case when has_role('agent') then mask_mobile(pt.mobile) else pt.mobile end as patient_mobile,
      case_activation_time(c.id) as activated_at,
      case
        when c.stage in ('closed', 'cancelled') or (c.service_completed_at is not null and c.service_completed_at <= now())
          then 'ended'
        else 'running'
      end as status_category
    from cases c
    join patients pt on pt.id = c.patient_id
    where c.workspace_id = v_ws
      and can_see_case(c.id)
      and (v_is_senior or c.created_by = v_uid or c.owner_id = v_uid or c.investigator_id = v_uid)
  ),
  filtered as (
    select * from activated
    where activated_at is not null
      and activated_at >= v_from
      and activated_at <= v_to
  ),
  case_margins_calc as (
    select
      f.id as case_id,
      can_see_case_margin(f.id, v_uid) as allowed,
      case when can_see_case_margin(f.id, v_uid) then
        coalesce((select sum(ml.margin) filter (where ml.cost_status = 'ok') from margin_lines(f.id) ml where ml.included), 0)
      else null end as case_margin,
      case when can_see_case_margin(f.id, v_uid) then
        coalesce((select sum(ml.net_selling) filter (where ml.cost_status = 'ok') from margin_lines(f.id) ml where ml.included), 0)
      else null end as costed_net
    from filtered f
  ),
  totals as (
    select
      count(*)::int as total_activated,
      count(*) filter (where status_category = 'running')::int as running_cases,
      count(*) filter (where status_category = 'ended')::int as ended_cases,
      coalesce(sum(f.total), 0)::numeric as total_revenue,
      case when v_can_margin then coalesce(sum(cm.case_margin) filter (where cm.allowed), 0)::numeric else null end as total_margin,
      case when v_can_margin then
        case when coalesce(sum(cm.costed_net) filter (where cm.allowed), 0) > 0
          then round(coalesce(sum(cm.case_margin) filter (where cm.allowed), 0) * 100 / sum(cm.costed_net) filter (where cm.allowed), 2)
          else 0 end
      else null end as margin_pct
    from filtered f
    left join case_margins_calc cm on cm.case_id = f.id
  ),
  case_list as (
    select
      f.id,
      f.case_no,
      f.patient_name,
      f.patient_mobile,
      f.branch,
      f.hospital_name,
      f.hospital_building,
      f.hospital_floor,
      f.hospital_block,
      f.hospital_ward,
      f.hospital_room,
      f.hospital_bed,
      f.treating_doctor,
      f.stage,
      f.journey_state,
      f.status_category,
      f.activated_at,
      f.service_completed_at,
      f.total as selling_total,
      cm.case_margin as margin,
      cm.allowed as can_see_margin,
      (select string_agg(
        i.service_name || coalesce(' (' || i.shift || ')', '') || coalesce(' x' || i.staff_count, '') || coalesce(' [' || i.period_days || 'd]', ''),
        ', ' order by i.created_at
      ) from case_items i where i.case_id = f.id and not i.excluded) as services_summary
    from filtered f
    left join case_margins_calc cm on cm.case_id = f.id
    order by f.activated_at desc
    limit 200
  )
  select jsonb_build_object(
    'from', v_from,
    'to', v_to,
    'timezone', v_tz,
    'can_see_margin', v_can_margin,
    'summary', (select to_jsonb(t.*) from totals t) || jsonb_build_object('can_see_margin', v_can_margin),
    'cases', coalesce((select jsonb_agg(to_jsonb(cl.*)) from case_list cl), '[]'::jsonb)
  ) into v_res;

  return v_res;
end $function$;

-- advance_case(uuid,text)
CREATE OR REPLACE FUNCTION public.advance_case(p_case uuid, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare g jsonb; c record; v_to case_stage;
begin
  if not (is_ops() or is_service()) then raise exception 'Not allowed for your role'; end if;
  select * into c from cases where id = p_case for update;
  g := case_gates(p_case);
  v_to := (g->>'next')::case_stage;
  if v_to is null then raise exception 'Case cannot advance from %', c.stage; end if;
  if not (g->>'ready')::boolean then
    if v_to = 'closed' then
      raise exception 'Stage gate not met: All provider leads must be completed and payment reconciled before closure (or documented via supervisor escalation).';
    end if;
    raise exception 'Stage gate not met: %', (select string_agg(x->>'label', ', ') from jsonb_array_elements(g->'checks') x where (x->>'ok')::boolean = false);
  end if;
  if v_to = 'closed' and not (c.owner_id = app_uid() or c.investigator_id = app_uid() or has_role('supervisor') or is_service()) then
    raise exception 'Only the case owner or investigator can close a case';
  end if;
  perform rpc_on();
  update cases set stage = v_to,
    closed_at = case when v_to = 'closed' then now() else closed_at end,
    closed_by = case when v_to = 'closed' then app_uid() else closed_by end,
    sla_state = case when v_to = 'closed' then 'ok' else sla_state end
  where id = p_case;
  insert into case_stage_history(case_id, from_stage, to_stage, changed_by, note) values (p_case, c.stage, v_to, app_uid(), p_note);
  perform log_interaction(p_case, 'system', 'internal', 'Stage: ' || c.stage || ' → ' || v_to, p_note);
  if v_to = 'booking' then
    perform set_config('app.routing', 'on', true);
    perform route_case(p_case);
  end if;
  return case_gates(p_case);
end $function$;

-- assign_staff(uuid,uuid,text,timestamp with time zone,uuid,text,text)
CREATE OR REPLACE FUNCTION public.assign_staff(p_case uuid, p_staff uuid, p_task text, p_eta timestamp with time zone DEFAULT NULL::timestamp with time zone, p_backup_for uuid DEFAULT NULL::uuid, p_role text DEFAULT 'primary'::text, p_override_reason text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c record;
  s record;
  v_existing record;
  v_existing_backup record;
  v_primary record;
  v_assignment_id uuid;
  v_role text := coalesce(p_role, 'primary');
  v_clash record;
  v_window_start timestamptz;
  v_window_end timestamptz;
begin
  if not has_role('investigator','supervisor') then
    raise exception 'Only investigators assign field staff';
  end if;

  select * into c from cases where id = p_case for update;
  if not found then raise exception 'Case not found'; end if;

  select * into s from profiles where id = p_staff
    and role::text in ('field_staff', 'phlebotomist', 'nurse', 'physiotherapist', 'icu_nurse', 'eldercare_attendant', 'delivery_executive', 'doctor');
  if not found then raise exception 'Not a field staff member'; end if;

  if not s.active then
    raise exception 'Staff % is inactive', s.full_name;
  end if;

  -- Skill check: staff must have skill for task
  if p_task <> 'visit' then
    if not (
      s.role::text = 'field_staff' or
      (p_task = any(coalesce(s.skills, '{}'::text[]))) or
      (p_task = 'phlebotomy' and s.role::text = 'phlebotomist') or
      (p_task = 'nursing' and s.role::text in ('nurse', 'icu_nurse')) or
      (p_task = 'physio' and s.role::text = 'physiotherapist') or
      (p_task = 'icu_care' and s.role::text = 'icu_nurse') or
      (p_task = 'eldercare' and s.role::text = 'eldercare_attendant') or
      (p_task in ('delivery', 'pickup') and s.role::text = 'delivery_executive') or
      (p_task = 'doctor_visit' and s.role::text = 'doctor')
    ) then
      raise exception 'Staff % does not have skill for task %', s.full_name, p_task;
    end if;
  end if;

  if p_backup_for is not null then
    v_role := 'backup';
  end if;

  -- Primary duplicate / conflict check
  if v_role = 'primary' then
    select * into v_existing from assignments
    where case_id = p_case
      and task = p_task
      and status not in ('cancelled', 'reassigned', 'completed')
      and role = 'primary'
    for update;

    if found then
      if v_existing.staff_id = p_staff then
        -- Idempotent: same staff, update eta if provided
        if p_eta is not null and v_existing.eta is distinct from p_eta then
          update assignments set eta = p_eta where id = v_existing.id;
        end if;
        update cases set order_status = 'assigned' where id = p_case and order_status is distinct from 'assigned';
        return v_existing.id;
      else
        -- Duplicate attempted for same task with another person!
        raise exception '% is already assigned to %. Use Reassign.',
          initcap(p_task),
          (select full_name from profiles where id = v_existing.staff_id)
          using errcode = '23505';
      end if;
    end if;
  end if;

  -- Backup check
  if v_role = 'backup' then
    select * into v_primary from assignments
    where id = p_backup_for and status not in ('cancelled', 'reassigned', 'completed');
    if not found then
      raise exception 'Primary assignment not found or already closed';
    end if;

    if v_primary.staff_id = p_staff then
      raise exception 'Backup cannot be the same person as the primary';
    end if;

    select * into v_existing_backup from assignments
    where case_id = p_case
      and task = p_task
      and role = 'backup'
      and status not in ('cancelled', 'reassigned', 'completed')
    for update;

    if found then
      if v_existing_backup.staff_id = p_staff then
        return v_existing_backup.id;
      else
        raise exception 'A backup is already assigned for %: %',
          initcap(p_task),
          (select full_name from profiles where id = v_existing_backup.staff_id)
          using errcode = '23505';
      end if;
    end if;
  end if;

  -- Schedule clash check: booked slot ± 45 minutes / SLA window
  v_window_start := coalesce(p_eta, c.booked_slot, now()) - interval '45 minutes';
  v_window_end   := coalesce(p_eta, c.booked_slot, now()) + interval '45 minutes';

  select a.id, oc.case_no as other_case_no,
    case when a.eta between v_window_start and v_window_end then a.eta else oc.booked_slot end as clash_at
  into v_clash
  from assignments a
  join cases oc on oc.id = a.case_id
  where a.staff_id = p_staff
    and a.case_id <> p_case
    and a.status in ('assigned', 'en_route', 'started', 'checked_in', 'reached')
    and (
      (a.eta is not null and a.eta between v_window_start and v_window_end)
      or (oc.booked_slot is not null and oc.booked_slot between v_window_start and v_window_end)
    )
  limit 1;

  if found then
    if not has_role('supervisor') or coalesce(trim(p_override_reason), '') = '' then
      raise exception 'Staff clash: % already has an active visit for % at % (SLA overlap). Supervisor override with reason required.',
        s.full_name, v_clash.other_case_no, to_char(v_clash.clash_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI')
        using errcode = 'P0001';
    end if;
  end if;

  begin
    insert into assignments(
      workspace_id, case_id, staff_id, task, assigned_by, eta,
      window_start, window_end, backup_for, role, status, override_reason
    )
    values (
      c.workspace_id, p_case, p_staff, p_task, app_uid(), p_eta,
      coalesce(c.booked_slot, now()) - interval '2 hours',
      coalesce(c.booked_slot, now()) + interval '4 hours',
      p_backup_for, v_role, 'assigned', p_override_reason
    )
    returning id into v_assignment_id;
  exception
    when unique_violation then
      select a.*, p.full_name as existing_staff_name into v_existing
      from assignments a
      join profiles p on p.id = a.staff_id
      where a.case_id = p_case and a.task = p_task
        and a.status not in ('cancelled', 'reassigned', 'completed', 'handed_to_lab')
        and a.role = 'primary'
      limit 1;

      if v_existing.id is not null then
        raise exception '% is already assigned to %. Use Reassign.',
          initcap(replace(p_task, '_', ' ')), v_existing.existing_staff_name
          using errcode = '23505';
      else
        raise exception '% is already assigned. Use Reassign.', initcap(replace(p_task, '_', ' '))
          using errcode = '23505';
      end if;
  end;

  update cases set order_status = 'assigned' where id = p_case;

  perform log_interaction(p_case, 'field', 'internal',
    case when v_role = 'backup' then 'Backup assigned ' else 'Assigned ' end || s.full_name || ' (' || p_task || ')' ||
    coalesce(' · ETA ' || to_char(p_eta at time zone 'Asia/Kolkata','HH24:MI'), '') ||
    case when p_override_reason is not null then ' · Supervisor override: ' || p_override_reason else '' end, null);

  -- Notify assigned staff
  insert into notifications(workspace_id, user_id, kind, title, body, link)
  values (
    c.workspace_id, p_staff, 'field_assignment',
    'New ' || p_task || ' assignment · ' || c.case_no,
    'You have been assigned to ' || c.case_no || coalesce(' · ETA ' || to_char(p_eta at time zone 'Asia/Kolkata','HH24:MI'), ''),
    '/my-visits'
  );

  return v_assignment_id;
end $function$;

-- autodial_claim()
CREATE OR REPLACE FUNCTION public.autodial_claim()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare cb record; ag record; v_out jsonb := '[]'::jsonb; v_call uuid; v_ref text; cfg jsonb;
begin
  if not is_service() then raise exception 'System only'; end if;
  -- Recover only after the existing call-log recovery has closed the call. Never redial an unresolved ringing request.
  for cb in select b.id from callbacks b
            where b.status = 'in_progress' and b.last_attempt_at < now() - interval '5 minutes'
              and not exists (select 1 from calls k where k.callback_id = b.id and k.status in ('ringing','answered'))
            for update skip locked loop
    perform callback_retry(cb.id, 'Call events missing or provider outcome unconfirmed; connection not verified');
  end loop;

  -- Retry window over and never dialled (attempts = 0, no agent was free): mark agent_unavailable.
  update callbacks b set status = 'agent_unavailable', completed_at = now(), next_attempt_at = null,
    notes = concat_ws(E'\n', nullif(b.notes, ''), 'Auto-dialer: retry window expired without an eligible agent; no customer attempt made')
  where b.status = 'pending' and b.next_attempt_at is not null and b.due_at <= now()
    and (autodial_cfg(b.workspace_id)->>'enabled')::boolean
    and b.attempts = 0;

  -- Retry window over after attempt(s) were made (attempts > 0): mark unreachable.
  update callbacks b set status = 'unreachable', completed_at = now(), next_attempt_at = null,
    notes = concat_ws(E'\n', nullif(b.notes, ''), 'Auto-dialer: retry window expired before another attempt; see last attempt reason')
  where b.status = 'pending' and b.next_attempt_at is not null and b.due_at <= now()
    and (autodial_cfg(b.workspace_id)->>'enabled')::boolean
    and b.attempts > 0;

  for cb in select b.* from callbacks b
            where b.status = 'pending' and b.next_attempt_at is not null and b.next_attempt_at <= now() and b.due_at > now()
              -- never dial before first eligibility (initial delay from the original call's end time)
              and coalesce(b.eligible_at, b.created_at) <= now()
              and b.attempts < (autodial_cfg(b.workspace_id)->>'max_attempts')::int
              and (autodial_cfg(b.workspace_id)->>'enabled')::boolean
            order by b.due_at, b.created_at
            for update skip locked loop
    select p.id, p.full_name, p.myoperator_user_id into ag from profiles p
    where p.workspace_id = cb.workspace_id and p.active and p.available and nullif(btrim(p.myoperator_user_id), '') is not null
      and p.role in ('agent','investigator','supervisor','administrator')
      and not exists (select 1 from calls k where k.agent_id = p.id and k.status in ('ringing','answered'))
      and not exists (select 1 from callbacks o where o.assigned_to = p.id and o.status = 'in_progress')
      and not has_pending_wrapup(p.id)
    order by p.last_autodial_at nulls first, p.available_since
    limit 1 for update of p skip locked;
    continue when ag.id is null;
    -- Recheck after the profile lock: a concurrent manual dial may have just committed.
    continue when exists (select 1 from calls k where k.agent_id = ag.id and k.status in ('ringing','answered'));
    v_ref := 'crm-auto-' || gen_random_uuid();
    update callbacks set status = 'in_progress', assigned_to = ag.id, attempts = attempts + 1,
      last_attempt_at = now(), auto_dialled = true where id = cb.id;
    update profiles set last_autodial_at = now() where id = ag.id;
    insert into calls (workspace_id, direction, customer_number, agent_id, agent_name, status, patient_id, session_id,
      click_to_call_ref, callback_id)
    values (cb.workspace_id, 'outbound', cb.number, ag.id, ag.full_name, 'ringing', cb.patient_id, v_ref, v_ref, cb.id)
    returning id into v_call;
    v_out := v_out || jsonb_build_array(jsonb_build_object('callback_id', cb.id, 'call_id', v_call, 'ref', v_ref,
      'number', cb.number, 'agent_id', ag.id, 'myoperator_user_id', ag.myoperator_user_id));
  end loop;
  return v_out;
end $function$;

-- autodial_settings()
CREATE OR REPLACE FUNCTION public.autodial_settings()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_ws uuid := me_ws();
begin
  if not (is_ops() or has_role('admin','client_manager')) then raise exception 'Not allowed for your role'; end if;
  return autodial_cfg(v_ws) || jsonb_build_object(
    'agents_available', (select count(*) from profiles where workspace_id = v_ws and active and available
                           and myoperator_user_id is not null and role in ('agent','investigator','supervisor','administrator')),
    'agents_linked',    (select count(*) from profiles where workspace_id = v_ws and active
                           and myoperator_user_id is not null and role in ('agent','investigator','supervisor','administrator')),
    'queue_waiting',    (select count(*) from callbacks where workspace_id = v_ws and status = 'pending'),
    'queue_dialling',   (select count(*) from callbacks where workspace_id = v_ws and status = 'in_progress'),
    'queue_awaiting_outcome', (select count(*) from callbacks where workspace_id = v_ws and status = 'reached'));
end $function$;

-- callback_close(uuid,text,text)
CREATE OR REPLACE FUNCTION public.callback_close(p_id uuid, p_outcome text, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  cb callbacks;
  v_case uuid;
  c cases;
  dep record;
  u record;
  v_decline_reason text;
  v_label text;
  v_pickup_count int := 0;
  v_names constant jsonb := '{"resolved":"Resolved","follow_up":"Follow-up needed","wrong_number":"Wrong number","not_needed":"No longer needed","accepted":"Accepted","still_declined":"Still declined","collected":"Payment collected","override_requested":"Investigator override requested","renewing":"Renewing","not_renewing":"Not renewing"}';
  v_res jsonb;
begin
  if not is_ops() then raise exception 'Not allowed'; end if;
  select * into cb from callbacks where id = p_id and workspace_id = me_ws() for update;
  if cb.id is null then raise exception 'Callback not found'; end if;
  if cb.status not in ('pending','in_progress','reached') then raise exception 'This callback is already closed'; end if;

  if cb.reason = 'persuade' then
    if p_outcome is null or p_outcome not in ('accepted', 'still_declined') then
      raise exception 'Choose accepted or still_declined for a persuade callback';
    end if;
  elsif cb.reason = 'payment' then
    if p_outcome is null or p_outcome not in ('collected', 'follow_up', 'override_requested', 'not_needed', 'wrong_number') then
      raise exception 'Choose a payment callback outcome';
    end if;
    if p_outcome in ('follow_up', 'override_requested') and coalesce(btrim(p_note), '') = '' then
      raise exception 'Add a note for follow-up or investigator override';
    end if;
  elsif cb.reason = 'renewal' then
    if p_outcome is null or p_outcome not in ('renewing', 'not_renewing', 'resolved', 'follow_up', 'not_needed', 'wrong_number') then
      raise exception 'Choose a renewal callback outcome';
    end if;
    if p_outcome = 'follow_up' and coalesce(btrim(p_note), '') = '' then
      raise exception 'Say what follow-up is needed';
    end if;
  else
    if p_outcome is null or not (v_names ? p_outcome) or p_outcome in ('accepted', 'still_declined', 'collected', 'override_requested', 'renewing', 'not_renewing') then
      raise exception 'Choose an outcome';
    end if;
    if p_outcome = 'follow_up' and coalesce(btrim(p_note), '') = '' then
      raise exception 'Say what follow-up is needed';
    end if;
  end if;

  update callbacks set status = 'done', outcome = p_outcome, outcome_note = nullif(btrim(p_note), ''),
    completed_at = now(), completed_by = app_uid(), assigned_to = coalesce(assigned_to, app_uid()), next_attempt_at = null
  where id = p_id returning * into cb;

  v_case := cb.case_id;
  if v_case is null and cb.patient_id is not null then
    select id into v_case from cases where patient_id = cb.patient_id and stage not in ('closed','cancelled')
    order by created_at desc limit 1;
  end if;

  if cb.patient_id is not null then
    select coalesce(agent_code, full_name) into v_label from profiles where id = app_uid();
    insert into interactions (workspace_id, case_id, patient_id, channel, direction, actor_id, actor_label, summary, body, call_id)
    values (cb.workspace_id, v_case, cb.patient_id, 'note', 'internal', app_uid(), v_label,
      'Callback closed: ' || (v_names->>p_outcome), cb.outcome_note, cb.reached_call_id);
  end if;

  if cb.reason = 'persuade' and v_case is not null then
    select * into c from cases where id = v_case;
    v_decline_reason := c.quote_decline_reason;
    if c.stage = 'pricing' then
      v_res := record_quote_response(
        v_case,
        case when p_outcome = 'accepted' then 'accepted' else 'declined' end,
        case when p_outcome = 'accepted' then null else coalesce(v_decline_reason, 'other') end,
        p_note
      );
      return jsonb_build_object('id', cb.id, 'status', cb.status, 'outcome', cb.outcome, 'quote_result', v_res);
    end if;
  end if;

  if cb.reason = 'payment' and p_outcome = 'override_requested' and v_case is not null then
    select * into c from cases where id = v_case;
    if c.investigator_id is not null then
      insert into notifications(workspace_id, user_id, kind, title, body, link)
      values (
        c.workspace_id,
        c.investigator_id,
        'payment_override_request',
        'Payment override requested · ' || c.case_no,
        coalesce(cb.outcome_note, 'Agent requested investigator override for pending balance.'),
        '/cases/' || c.id
      );
    end if;
  end if;

  if cb.reason = 'renewal' and v_case is not null then
    select * into c from cases where id = v_case;
    if p_outcome = 'renewing' then
      perform log_interaction(c.id, 'system', 'internal',
        'Renewal confirmed by family · ready to renew service lines', cb.outcome_note, null);
      if coalesce(c.owner_id, c.investigator_id) is not null then
        perform notify_user(coalesce(c.owner_id, c.investigator_id),
          'Renewal requested · ' || c.case_no, 'Open case to extend services', '/cases/' || c.id, 'info');
      end if;
      return jsonb_build_object('id', cb.id, 'status', cb.status, 'outcome', cb.outcome, 'open_case_id', c.id);
    elsif p_outcome = 'not_renewing' then
      for dep in
        select d.id, d.referral_id, cr.provider_id
        from partner_deployments d
        left join case_referrals cr on cr.id = d.referral_id
        where d.case_id = c.id
          and d.resource_type = 'equipment'
          and d.status not in ('returned', 'cancelled')
      loop
        perform set_config('app.provider_job', dep.id::text, true);
        update partner_deployments
        set return_required = true,
            pickup_requested_at = coalesce(pickup_requested_at, now()),
            note = concat_ws(' · ', nullif(note, ''), coalesce(cb.outcome_note, 'Equipment pickup scheduled (not renewing)')),
            updated_at = now()
        where id = dep.id;
        v_pickup_count := v_pickup_count + 1;

        if dep.provider_id is not null then
          for u in select id from profiles where provider_id = dep.provider_id and active loop
            perform notify_user(u.id, 'Equipment pickup · ' || c.case_no,
              'Service not renewing; complete equipment return step.', '/leads', 'warn');
          end loop;
        end if;
      end loop;

      if c.investigator_id is not null then
        perform notify_user(c.investigator_id, 'Service not renewing · ' || c.case_no,
          case when v_pickup_count > 0 then 'Equipment pickup scheduled via returns step.' else 'Customer not renewing; proceed to closure.' end,
          '/cases/' || c.id, 'info');
      end if;

      perform log_interaction(c.id, 'system', 'internal',
        case when v_pickup_count > 0
          then 'Customer not renewing · equipment pickup scheduled (' || v_pickup_count || ' unit(s))'
          else 'Customer not renewing · no pending equipment pickup' end,
        cb.outcome_note, null);

      return jsonb_build_object('id', cb.id, 'status', cb.status, 'outcome', cb.outcome, 'pickup_scheduled', v_pickup_count);
    end if;
  end if;

  return jsonb_build_object('id', cb.id, 'status', cb.status, 'outcome', cb.outcome);
end $function$;

-- can_see_case(uuid)
CREATE OR REPLACE FUNCTION public.can_see_case(p_case uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select exists (
    select 1 from profiles me join cases c on c.id = p_case and c.workspace_id = me.workspace_id
    where me.id = app_uid() and me.active and (
      me.role::text in ('supervisor','medical_desk','client_manager','client_clinical','administrator')
      or (me.role::text in ('investigator','agent','telecaller') and (c.created_by = me.id or c.owner_id = me.id))
      or (me.role::text = 'investigator' and (
            not exists (select 1 from case_referrals r where r.case_id = c.id and r.status <> 'cancelled')
            or exists (select 1 from case_referrals r join providers pv on pv.id = r.provider_id
                        where r.case_id = c.id and pv.code = 'SM' and r.status <> 'cancelled')))
      or (me.role::text in ('investigator','field_staff','nurse','doctor','physiotherapist') and (
            c.investigator_id = me.id
            or exists (select 1 from discharge_assessments d where d.case_id = c.id and d.nurse_id = me.id and d.status <> 'cancelled')))
      or (me.role::text in ('agent','telecaller') and (c.owner_id = me.id or c.created_by = me.id or c.intake_agent_id = me.id or c.owner_id is null
                                 or (c.stage not in ('closed','cancelled') and c.created_at > now() - interval '2 days')))
      or (me.role::text in ('field_staff','phlebotomist','nurse','physiotherapist','icu_nurse','eldercare_attendant','delivery_executive','doctor')
          and exists (select 1 from assignments a where a.case_id = c.id and a.staff_id = me.id
                      and (a.status in ('assigned','en_route','started','checked_in','reached','collected','handed_to_lab')
                           or (a.status = 'completed' and a.checkout_at > now() - interval '12 hours'))))
      or (me.role::text = 'provider' and exists (select 1 from case_referrals r where r.case_id = c.id and r.provider_id = me.provider_id
                                                                         and r.status <> 'cancelled'))
      or (me.role::text = 'accounts' and (
            exists (select 1 from payments py where py.case_id = c.id)
            or c.payment_status in ('paid', 'partial', 'unpaid', 'reconciled')))
      or (me.role::text = 'lab_staff' and exists (select 1 from samples sm where sm.case_id = c.id))
    ))
$function$;

-- can_see_case_margin(uuid,uuid)
CREATE OR REPLACE FUNCTION public.can_see_case_margin(p_case uuid, p_user uuid DEFAULT app_uid())
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_role text;
  v_created_by uuid;
  v_owner_id uuid;
  v_coord_id uuid;
  v_ws uuid;
begin
  if p_user is null then return false; end if;

  select role::text, workspace_id into v_role, v_ws
  from profiles where id = p_user and active;

  if v_role is null then return false; end if;

  -- 1. Senior Manager (supervisor, administrator, admin): full workspace margin visibility
  if v_role in ('supervisor', 'administrator', 'admin') then
    return exists (select 1 from cases where id = p_case and workspace_id = v_ws);
  end if;

  -- Disallow non-SecondMedic or clinical QA roles immediately
  if v_role in ('client_manager', 'client_clinical', 'provider', 'medical_desk', 'ward_doctor') then
    return false;
  end if;

  select created_by, owner_id, investigator_id into v_created_by, v_owner_id, v_coord_id
  from cases where id = p_case and workspace_id = v_ws;

  if not found then return false; end if;

  -- 2. Respective staff who made entry (created_by or owner_id)
  if p_user in (v_created_by, v_owner_id) then
    return true;
  end if;

  -- 3. Senior (Investigator)
  if v_role = 'investigator' then
    -- Assigned investigator for the case
    if p_user in (v_coord_id, v_owner_id) then
      return true;
    end if;
    -- Staff who entered reports to this investigator
    if v_created_by is not null and exists (
      select 1 from my_team(p_user) t where t.staff_id = v_created_by
    ) then
      return true;
    end if;
    if v_owner_id is not null and exists (
      select 1 from my_team(p_user) t where t.staff_id = v_owner_id
    ) then
      return true;
    end if;
    -- Unassigned reporting intake fallback
    if v_created_by is not null and not exists (
      select 1 from staff_reporting where staff_id = v_created_by and effective_to is null
    ) then
      return true;
    end if;
  end if;

  -- 4. Senior in management chain via staff_reporting
  if exists (
    select 1 from my_team(p_user) t
    where t.staff_id in (v_created_by, v_owner_id)
  ) then
    return true;
  end if;

  return false;
end $function$;

-- care_plan_sheet(uuid,integer)
CREATE OR REPLACE FUNCTION public.care_plan_sheet(p_case uuid DEFAULT NULL::uuid, p_days integer DEFAULT NULL::integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_ws uuid := me_ws(); v_plan int; v_days int; v_case jsonb; v_opts jsonb;
begin
  -- staff who assess, price or oversee a transition; partners and agents use the case page, admins see no patient data
  if not has_role('investigator','field_staff','supervisor','medical_desk','client_manager','client_clinical') then
    raise exception 'Not allowed for your role';
  end if;
  if p_case is not null then
    if not can_see_case(p_case) then raise exception 'Case not found'; end if;
    select plan_days into v_plan from cases where id = p_case;
  end if;
  v_days := coalesce(p_days, v_plan, 30);
  if v_days < 1 or v_days > 365 then raise exception 'Plan length must be 1 to 365 days'; end if;

  -- every home care item at its plan quantity; shift items twice: one 12-hour shift a day, or two for 24-hour cover.
  -- "12 hours" / "24 hours" nursing, elder care and caretaker / attendant cover is daily; Holter / ABPM "24 hours" is one test.
  with opt as (
    select s.code, s.name, s.category, s.unit, s.price, x.per_day,
      case when s.unit = 'shift' then x.per_day * v_days
           when s.unit = 'day' then v_days
           when s.unit in ('12 hours', '24 hours') and s.category in ('nursing', 'eldercare', 'caretaker_attendant') then v_days
           when s.unit in ('session', 'single session', 'package / session') then ceil(v_days * 3 / 7.0)::int
           when s.unit = 'month' then ceil(v_days / 30.0)::int
           else 1 end as qty
    from services s
    cross join lateral (select v.n as per_day from (values (1), (2)) v(n) where s.unit = 'shift'
                        union all select 1 where s.unit <> 'shift') x
    where s.workspace_id = v_ws and s.active and s.category in ('nursing','eldercare','caretaker_attendant','physio','icu','equipment','beds','homecare','consumables')
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'code', code, 'name', name, 'category', category, 'unit', unit,
      'cover', case when unit = 'shift' then case per_day when 1 then '12-hour' else '24-hour' end
                    when unit in ('12 hours', '24 hours') and category in ('nursing', 'eldercare', 'caretaker_attendant') then replace(unit, ' hours', '-hour') end,
      'basis', case when unit = 'shift' then case per_day when 1 then '1 shift a day' else '2 shifts a day' end
                    when unit = 'day' then 'every day'
                    when unit in ('12 hours', '24 hours') and category in ('nursing', 'eldercare', 'caretaker_attendant') then 'every day'
                    when unit in ('session', 'single session', 'package / session') then '3 sessions a week'
                    when unit = 'month' then 'per month'
                    when unit = 'setup' then 'one-time'
                    else 'as advised' end,
      'unit_price', price, 'priced', price > 0, 'qty', qty,
      'plan_total', case when price > 0 and qty is not null then price * qty end)
    order by array_position(array['nursing','eldercare','caretaker_attendant','physio','icu','equipment','beds','homecare','consumables'], category), name, per_day), '[]'::jsonb)
  into v_opts from opt;

  if p_case is not null then
    select jsonb_build_object(
      'plan_days', c.plan_days, 'subtotal', c.subtotal, 'discount_pct', c.discount_pct, 'discount_amount', c.discount_amount,
      'total', c.total, 'per_day', case when c.plan_days > 0 then round(c.total / c.plan_days, 2) end,
      'recommended_total', coalesce((select sum(i.line_total) from case_items i where i.case_id = c.id and i.recommended), 0),
      'dropped_total', coalesce((select sum(i.line_total) from case_items i where i.case_id = c.id and i.excluded), 0),
      'items', coalesce((select jsonb_agg(jsonb_build_object(
          'code', i.service_code, 'name', i.service_name, 'category', i.category, 'unit', s.unit,
          'unit_price', i.unit_price, 'priced', i.unit_price > 0, 'qty', i.qty, 'line_total', i.line_total,
          'recommended', i.recommended, 'excluded', i.excluded, 'exclude_reason', i.exclude_reason, 'exclude_category', i.exclude_category)
          order by i.excluded, i.recommended desc, i.created_at)
        from case_items i left join services s on s.id = i.service_id where i.case_id = c.id), '[]'::jsonb))
    into v_case from cases c where c.id = p_case;
  end if;

  return jsonb_build_object('days', v_days, 'options', v_opts, 'case', v_case);
end $function$;

-- case_gates(uuid)
CREATE OR REPLACE FUNCTION public.case_gates(p_case uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c cases;
  p patients;
  v_to case_stage;
  v_items int;
  v_lab int;
  v_has_manpower boolean;
  v_manpower_confirmed boolean;
  v_checked int;
  v_open_asg int;
  v_samples int;
  v_open_cmp int;
  v_ref_done boolean;
  v_dep_done boolean;
  v_svc_done boolean;
  v_pay_done boolean;
  v_has_esc boolean;
  v_needs_esc boolean;
  v_due numeric;
  checks jsonb := '[]'::jsonb;
begin
  select * into c from cases where id = p_case;
  if not found then raise exception 'Case not found'; end if;
  select * into p from patients where id = c.patient_id;
  v_to := next_stage(c.stage);
  v_due := case_amount_due(p_case);
  select count(*) filter (where not excluded), count(*) filter (where not excluded and category in ('lab','ecg','xray')) into v_items, v_lab from case_items where case_id = p_case;

  if c.stage = 'enquiry' then
    checks := jsonb_build_array(
      jsonb_build_object('label','Patient name and mobile', 'ok', p.full_name is not null and p.mobile is not null),
      jsonb_build_object('label','Services requested noted', 'ok', coalesce(c.services_requested,'') <> '' or v_items > 0),
      jsonb_build_object('label','Consent recorded', 'ok', p.consent_verbal_at is not null or p.consent_digital_at is not null),
      jsonb_build_object('label','Requirements reviewed by investigator', 'ok', c.requirements_reviewed_at is not null));
    if c.care_type = 'post_discharge' then
      checks := checks || jsonb_build_array(
        jsonb_build_object('label','Interaction reason recorded', 'ok', c.intake_disposition = 'requirement_captured'),
        jsonb_build_object('label','Spoke with patient or decision-maker', 'ok', c.spoke_with in ('patient','decision_maker')),
        jsonb_build_object('label','Expected discharge date', 'ok', c.expected_discharge_on is not null),
        jsonb_build_object('label','On-site validation done, discharge ready', 'ok', c.validation_status = 'done'),
        jsonb_build_object('label','Recommended item list', 'ok', exists (select 1 from case_items i where i.case_id = p_case and i.recommended)));
    end if;
  elsif c.stage = 'pricing' then
    checks := jsonb_build_array(
      jsonb_build_object('label','At least one rate-card service', 'ok', v_items > 0),
      jsonb_build_object('label','Address and pincode', 'ok', coalesce(c.address,'') <> '' and coalesce(c.pincode,'') <> ''),
      jsonb_build_object('label','Discount approved (if above band)', 'ok', c.quote_status in ('approved','sent')),
      jsonb_build_object('label','Quote sent on approved template', 'ok', coalesce(c.quote_status = 'sent', false)),
      jsonb_build_object('label','Customer accepted', 'ok', coalesce(c.quote_response = 'accepted', false)));
    if c.care_type = 'post_discharge' then
      checks := checks || jsonb_build_array(
        jsonb_build_object('label','Family commercial sign-off', 'ok', c.signoff_at is not null));
    end if;
  elsif c.stage = 'booking' then
    v_has_manpower := exists (
      select 1 from case_items i
      where i.case_id = p_case and not i.excluded and is_manpower_category(i.category)
    );
    checks := jsonb_build_array(
      jsonb_build_object('label','Slot booked', 'ok', c.booked_slot is not null),
      jsonb_build_object('label','Address verified', 'ok', coalesce(c.address,'') <> ''),
      jsonb_build_object('label','Confirmation sent to patient', 'ok', c.booking_confirmed_at is not null),
      jsonb_build_object('label','Investigator assigned', 'ok', c.investigator_id is not null));
    if v_has_manpower then
      v_manpower_confirmed := not exists (
        select 1 from case_items i
        where i.case_id = p_case and not i.excluded and is_manpower_category(i.category)
          and not exists (
            select 1 from partner_deployments d
            where d.case_id = p_case and d.case_item_id = i.id
              and d.status <> 'cancelled' and d.assigned_confirmed_at is not null
          )
      );
      checks := checks || jsonb_build_array(
        jsonb_build_object('label','Assigned person confirmed', 'ok', v_manpower_confirmed));
    end if;
  elsif c.stage = 'deployment' then
    select count(*) into v_checked from assignments where case_id = p_case and status in ('checked_in', 'reached', 'collected', 'handed_to_lab', 'completed');
    checks := jsonb_build_array(
      jsonb_build_object('label','Field resource assigned', 'ok', exists(select 1 from assignments where case_id = p_case and status not in ('cancelled','reassigned'))),
      jsonb_build_object('label','Geo-tagged check-in at address', 'ok', v_checked > 0));
  elsif c.stage = 'completion' then
    select count(*) into v_open_asg from assignments where case_id = p_case and status not in ('completed','handed_to_lab','cancelled','reassigned');
    select count(*) into v_samples from samples where case_id = p_case and collected_at is not null;
    checks := jsonb_build_array(
      jsonb_build_object('label','All visits completed with patient sign-off', 'ok', v_open_asg = 0 and exists(select 1 from assignments where case_id = p_case and (status = 'completed' or status = 'handed_to_lab') and (patient_signoff or status = 'handed_to_lab'))),
      jsonb_build_object('label','Samples barcoded / ECG / X-ray captured', 'ok', v_samples > 0 or v_lab = 0));
  elsif c.stage = 'payment' then
    checks := jsonb_build_array(
      jsonb_build_object('label','Amount collected', 'ok', c.amount_collected >= c.total or c.payment_status = 'waived' or c.payment_override_at is not null or v_due = 0),
      jsonb_build_object('label','Reconciled against gateway / bank', 'ok', c.payment_status in ('reconciled','waived') or c.total = 0 or c.payment_override_at is not null));
  elsif c.stage = 'closure' then
    select count(*) into v_open_cmp from complaints where case_id = p_case and status in ('open','acknowledged');

    v_svc_done := (c.service_completed_at is not null);
    v_pay_done := (v_due = 0) or (c.payment_status in ('reconciled', 'waived')) or (c.total <= c.amount_collected) or (c.payment_override_at is not null);
    v_ref_done := not exists (
      select 1 from case_referrals
      where case_id = p_case
        and (status in ('new', 'accepted', 'scheduled', 'dispatched') or status not in ('completed', 'declined', 'cancelled'))
    );
    v_dep_done := not exists (
      select 1 from partner_deployments
      where case_id = p_case and status = 'dispatched'
    );

    v_has_esc := exists (
      select 1 from escalations e join profiles rp on rp.id = e.resolved_by
      where e.case_id = p_case and e.status = 'resolved'
        and e.type in ('operational', 'billing')
        and e.resolution_notes is not null
        and rp.role in ('investigator', 'supervisor', 'client_manager', 'administrator')
        and e.resolved_by is distinct from e.raised_by
    );

    v_needs_esc := (not v_svc_done) or (v_due > 0 and c.total > c.amount_collected and c.payment_status not in ('reconciled', 'waived') and c.payment_override_at is null);

    checks := jsonb_build_array(
      jsonb_build_object('label','Report delivered', 'ok', c.report_status in ('delivered','na')),
      jsonb_build_object('label','No open complaints', 'ok', v_open_cmp = 0),
      jsonb_build_object('label','Feedback captured', 'ok', c.feedback_rating is not null),
      jsonb_build_object('label','Service completion', 'ok', v_svc_done or v_has_esc),
      jsonb_build_object('label','Zero pending referrals', 'ok', v_ref_done),
      jsonb_build_object('label','Equipment returned / active handover', 'ok', v_dep_done),
      jsonb_build_object('label','Payment settled or waived', 'ok', v_pay_done or v_has_esc)
    );

    if v_needs_esc or v_has_esc then
      checks := checks || jsonb_build_array(
        jsonb_build_object('label','Pending payment/service documented & supervisor approved', 'ok', v_has_esc)
      );
    end if;
  end if;

  return jsonb_build_object('stage', c.stage, 'next', v_to, 'checks', checks,
    'ready', not exists (select 1 from jsonb_array_elements(checks) x where (x->>'ok')::boolean = false));
end $function$;

-- case_margins(uuid)
CREATE OR REPLACE FUNCTION public.case_margins(p_case uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare c cases; v_lines jsonb; v_tot jsonb; v_hist jsonb; v_today date;
begin
  if not has_role('supervisor','investigator') then raise exception 'Not allowed for your role'; end if;
  if not can_see_case(p_case) then raise exception 'Case not found'; end if;
  select * into c from cases where id = p_case;
  v_today := ws_today(c.workspace_id);
  select coalesce(jsonb_agg(to_jsonb(l) || jsonb_build_object('options', coalesce((
      select jsonb_agg(jsonb_build_object('provider_id', p.id, 'code', p.code, 'name', p.name, 'rate', r.rate, 'tax_basis', r.tax_basis) order by p.code)
      from providers p cross join lateral rate_in_force(p.id, l.service_id, l.unit, v_today) r
      where p.workspace_id = c.workspace_id and p.active and r.id is not null), '[]'::jsonb)) order by l.created_at, l.item_id), '[]'::jsonb)
  into v_lines from margin_lines(p_case) l;
  select jsonb_build_object(
      'lines', count(*) filter (where included),
      'net_selling', coalesce(sum(net_selling) filter (where included), 0),
      'discount', coalesce(sum(discount_share) filter (where included), 0),
      'costed_lines', count(*) filter (where cost_status = 'ok'),
      'known_net', coalesce(sum(net_selling) filter (where cost_status = 'ok'), 0),
      'known_buying', coalesce(sum(buying_total) filter (where cost_status = 'ok'), 0),
      'known_margin', coalesce(sum(margin) filter (where cost_status = 'ok'), 0),
      'status', case when count(*) filter (where included) = 0 then 'empty'
                     when count(*) filter (where included and cost_status <> 'not_captured') = 0 then 'not_captured'
                     when count(*) filter (where included and cost_status <> 'ok') = 0 then 'complete' else 'incomplete' end)
  into v_tot from margin_lines(p_case);
  if v_tot->>'status' = 'complete' then
    v_tot := v_tot || jsonb_build_object('buying', v_tot->'known_buying', 'margin', v_tot->'known_margin',
      'margin_pct', case when (v_tot->>'net_selling')::numeric <> 0 then round((v_tot->>'known_margin')::numeric * 100 / (v_tot->>'net_selling')::numeric, 2) end);
  else
    v_tot := v_tot || jsonb_build_object('buying', null, 'margin', null, 'margin_pct', null);
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('at', h.changed_at, 'source', h.source, 'reason', h.reason, 'by', pr.full_name,
      'service_name', i.service_name, 'old_provider', po.code, 'old_rate', h.old->'buy_rate', 'new_provider', pn.code, 'new_rate', h.new->'buy_rate')
      order by h.changed_at desc), '[]'::jsonb)
  into v_hist
  from (select * from case_item_cost_history where case_id = p_case order by changed_at desc limit 30) h
  left join case_items i on i.id = h.case_item_id left join profiles pr on pr.id = h.changed_by
  left join providers po on po.id = (h.old->>'provider_id')::uuid left join providers pn on pn.id = (h.new->>'provider_id')::uuid;
  return jsonb_build_object('lines', v_lines, 'totals', v_tot, 'history', v_hist,
    'case_total', c.total, 'case_discount', c.discount_amount,
    'reconciles', (v_tot->>'net_selling')::numeric = (c.total - c.tax_amount) and (v_tot->>'discount')::numeric = c.discount_amount,
    'frozen', c.stage not in ('enquiry','pricing') or c.signoff_at is not null,
    'can_refresh', c.stage in ('enquiry','pricing') and c.quote_status <> 'sent' and c.signoff_at is null,
    'stale', exists (select 1 from case_items i join services s on s.id = i.service_id
                     where i.case_id = p_case and not i.excluded and (i.priced_at is null or s.version <> i.price_version)));
end $function$;

-- choose_item_vendor(uuid,uuid,text)
CREATE OR REPLACE FUNCTION public.choose_item_vendor(p_item uuid, p_offer uuid, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  i case_items;
  c cases;
  vo vendor_offers;
  pv providers;
  v_frozen boolean;
  v_today date;
  v_serves boolean;
  v_old_vendor uuid;
  v_old_price numeric;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  select * into i from case_items where id = p_item;
  if i.id is null or not can_see_case(i.case_id) then raise exception 'Item not found'; end if;
  if i.excluded then raise exception 'This item is dropped from the plan'; end if;

  select * into c from cases where id = i.case_id;
  v_frozen := c.stage not in ('enquiry','pricing') or c.signoff_at is not null;
  if v_frozen then
    if not has_role('supervisor') then raise exception 'Prices on this booking are agreed: only a supervisor can amend the vendor'; end if;
    if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason for amending the vendor'; end if;
  end if;

  select * into vo from vendor_offers where id = p_offer and workspace_id = c.workspace_id;
  if vo.id is null then raise exception 'Vendor offer not found'; end if;
  if vo.status <> 'active' then raise exception 'Vendor offer is no longer valid'; end if;

  v_today := ws_today(c.workspace_id);
  if vo.effective_from > v_today or (vo.effective_to is not null and vo.effective_to <= v_today) then
    raise exception 'Vendor offer is not valid today';
  end if;

  if vo.service_id <> i.service_id then raise exception 'Offer does not match the item service'; end if;
  if unit_key(vo.unit) <> unit_key(i.unit) then raise exception 'Offer unit does not match the item unit'; end if;

  select * into pv from providers where id = vo.provider_id and workspace_id = c.workspace_id;
  if not pv.active then raise exception 'Provider is inactive'; end if;

  v_serves := provider_serves_case_zone(c.workspace_id, vo.provider_id, c.zone_id, vo.zone_ids);
  if not v_serves and not has_role('investigator') then
    raise exception 'Vendor does not service this case zone (investigator approval required to assign outside-zone vendor)';
  end if;

  v_old_vendor := i.vendor_id;
  v_old_price := i.unit_price;

  perform set_config('app.vendor_select', 'on', true);
  update case_items set
    vendor_offer_id = vo.id,
    vendor_id = vo.provider_id,
    vendor_price = vo.price,
    vendor_variant = vo.variant,
    vendor_chosen_at = now(),
    vendor_chosen_by = app_uid()
  where id = p_item;
  perform set_config('app.vendor_select', 'off', true);

  perform capture_item_cost(p_item, vo.provider_id, case when v_frozen then 'amendment' else 'selected' end, p_reason);

  update cases set quote_status = 'draft'
  where id = c.id and quote_status = 'approved'
    and discount_pct > (select coalesce(discount_band_pct, 10) from workspaces where id = c.workspace_id);

  insert into audit_log(workspace_id, table_name, record_id, action, changes, actor_id)
  values (
    c.workspace_id, 'case_items', p_item, 'choose_vendor',
    jsonb_build_object(
      'case_id', c.id,
      'old_vendor_id', v_old_vendor,
      'new_vendor_id', vo.provider_id,
      'old_price', v_old_price,
      'new_price', vo.price,
      'offer_id', vo.id,
      'variant', vo.variant,
      'serves_area', v_serves,
      'reason', p_reason
    ),
    app_uid()
  );

  return (select to_jsonb(ci) from case_items ci where ci.id = p_item);
end $function$;

-- confirm_assigned_person(uuid,text)
CREATE OR REPLACE FUNCTION public.confirm_assigned_person(p_deployment uuid, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  d partner_deployments;
  c cases;
  r case_referrals;
  i case_items;
  pv providers;
  pt patients;
  w workspaces;
  v_uid uuid := app_uid();
  v_pname text;
  v_prole text;
  v_mobile text;
  v_vendor_phone text;
begin
  if not (has_role('agent', 'investigator') or is_service()) then
    raise exception 'Only the owning agent or case investigator can confirm the assigned person';
  end if;

  select * into d from partner_deployments where id = p_deployment and workspace_id = me_ws() for update;
  if not found then raise exception 'Deployment not found'; end if;

  select * into c from cases where id = d.case_id for update;
  if not found or not (is_service() or can_see_case(c.id)) then
    raise exception 'Case not found';
  end if;

  if not is_service() then
    if has_role('investigator') and not (c.investigator_id = v_uid or c.owner_id = v_uid) then
      raise exception 'Only the owning agent or case investigator can confirm the assigned person';
    elsif has_role('agent') and not has_role('investigator') and c.owner_id is distinct from v_uid then
      raise exception 'Only the owning agent or case investigator can confirm the assigned person';
    end if;
  end if;

  v_pname := coalesce(nullif(trim(d.assigned_person_name), ''), nullif(trim(d.staff_name), ''));
  if v_pname is null then
    raise exception 'Provider must assign a person name before confirmation';
  end if;
  v_prole := coalesce(nullif(trim(d.assigned_person_role), ''), 'Caregiver');

  select * into r from case_referrals where id = d.referral_id;
  select * into i from case_items where id = d.case_item_id;
  select * into pv from providers where id = r.provider_id;
  select * into pt from patients where id = c.patient_id;
  select * into w from workspaces where id = c.workspace_id;

  perform set_config('app.provider_job', d.id::text, true);
  update partner_deployments set
    assigned_confirmed_at = coalesce(assigned_confirmed_at, now()),
    assigned_confirmed_by = coalesce(assigned_confirmed_by, v_uid),
    updated_at = now()
  where id = d.id returning * into d;

  perform log_interaction(c.id, 'system', 'internal',
    'Assigned person confirmed: ' || v_pname || ' (' || v_prole || ')',
    nullif(trim(p_note), ''), null,
    jsonb_build_object('deployment_id', d.id, 'person_name', v_pname, 'person_role', v_prole));

  if c.owner_id is not null and c.owner_id is distinct from v_uid then
    perform notify_user(c.owner_id, 'Assigned person confirmed · ' || c.case_no,
      v_pname || ' (' || v_prole || ')', '/cases/' || c.id, 'ok');
  end if;
  if c.investigator_id is not null and c.investigator_id is distinct from v_uid and c.investigator_id is distinct from c.owner_id then
    perform notify_user(c.investigator_id, 'Assigned person confirmed · ' || c.case_no,
      v_pname || ' (' || v_prole || ')', '/cases/' || c.id, 'ok');
  end if;

  v_mobile := coalesce(nullif(c.decision_maker_mobile, ''), nullif(c.caller_mobile, ''), pt.mobile);
  v_vendor_phone := coalesce(nullif(trim(pv.contact_phone), ''), nullif(trim(w.support_number), ''), '');

  return jsonb_build_object(
    'ok', true,
    'deployment_id', d.id,
    'case_id', c.id,
    'workspace_id', c.workspace_id,
    'patient_id', c.patient_id,
    'person_name', v_pname,
    'person_phone', coalesce(d.assigned_person_phone, ''),
    'person_role', v_prole,
    'vendor_desk_phone', v_vendor_phone,
    'patient_mobile', v_mobile,
    'assigned_confirmed_at', d.assigned_confirmed_at
  );
end $function$;

-- confirm_reached_patient(uuid,text)
CREATE OR REPLACE FUNCTION public.confirm_reached_patient(p_deployment uuid, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  d partner_deployments;
  c cases;
  v_uid uuid := app_uid();
begin
  if not (has_role('agent', 'investigator') or is_service()) then
    raise exception 'Only the owning agent or case investigator can confirm patient arrival with the family';
  end if;
  select * into d from partner_deployments where id = p_deployment and workspace_id = me_ws() for update;
  if not found then raise exception 'Deployment not found'; end if;
  select * into c from cases where id = d.case_id;
  if not found or not can_see_case(c.id) then raise exception 'Case not found'; end if;

  if has_role('investigator') and not (c.investigator_id = v_uid or c.owner_id = v_uid) then
    raise exception 'Only the owning agent or case investigator can confirm patient arrival with the family';
  elsif has_role('agent') and not has_role('investigator') and c.owner_id is distinct from v_uid then
    raise exception 'Only the owning agent or case investigator can confirm patient arrival with the family';
  end if;

  if d.reached_patient_at is null then
    raise exception 'Provider has not marked reached patient yet';
  end if;

  perform set_config('app.provider_job', d.id::text, true);
  update partner_deployments set
    reached_confirmed_at = coalesce(reached_confirmed_at, now()),
    reached_confirmed_by = coalesce(reached_confirmed_by, v_uid),
    updated_at = now()
  where id = d.id returning * into d;

  perform log_interaction(c.id, 'system', 'internal',
    'Arrival confirmed with family for ' || coalesce(nullif(trim(d.assigned_person_name),''), d.staff_name, 'staff'),
    nullif(trim(p_note), ''), null,
    jsonb_build_object('deployment_id', d.id, 'reached_confirmed_at', d.reached_confirmed_at));

  return jsonb_build_object('ok', true, 'deployment_id', d.id, 'reached_confirmed_at', d.reached_confirmed_at);
end $function$;

-- create_enquiry(jsonb)
CREATE OR REPLACE FUNCTION public.create_enquiry(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_pat uuid;
  v_case uuid;
  v_no text;
  v_ws uuid := coalesce(me_ws(), (p->>'workspace_id')::uuid);
  v_branch text;
  v_discharge date;
  v_start date;
  v_end date;
  v_source text;
  v_subtype text;
  v_disp text;
  v_act text;
  v_care_type text;
  v_dm_name text;
  v_dm_rel text;
  v_dm_rel_other text;
  v_dm_mobile text;
  v_spoke_with text;
  v_val_status text;
  v_rel text;
  v_rel_other text;
  v_days jsonb := coalesce(p->'service_days', '{}'::jsonb);
  v_it jsonb;
  v_service_location text;
  v_case_address text;
  v_case_pincode text;
  v_branch_addr jsonb;
  v_hosp_name text;
  v_hosp_building text;
  v_hosp_floor text;
  v_hosp_block text;
  v_hosp_ward text;
  v_hosp_room text;
  v_hosp_bed text;
  v_hosp_loc_id uuid;
  v_pat_lookup uuid;
  v_existing_case uuid;
  v_coord uuid;
  v_intake_agent uuid;
begin
  if not (is_ops() or is_service() or (coalesce(current_setting('app.doctor_intake', true), '') = 'on' and has_role('ward_doctor')) or coalesce(current_setting('app.email_intake', true), '') = 'on') then
    raise exception 'Not allowed for your role';
  end if;

  -- 1. Server-side consent enforcement (required for patient data intake under DPDP Act)
  if coalesce(current_setting('app.doctor_intake', true), '') <> 'on'
     and coalesce(current_setting('app.email_intake', true), '') <> 'on'
     and p ? 'consent' and coalesce((p->>'consent')::boolean, false) is false then
    raise exception 'Caller verbal consent is required to create an enquiry';
  end if;

  v_discharge := parse_day(p->>'expected_discharge_on', 'Expected discharge date');
  v_start := parse_day(p->>'requested_service_start_on', 'Requested service start date');
  v_end := parse_day(p->>'requested_service_end_on', 'Requested service end date');

  if v_start is not null and v_end is not null and v_end < v_start then
    raise exception 'Requested service end date cannot be before start date';
  end if;
  if jsonb_typeof(v_days) <> 'object' then raise exception 'Service days must be given per service'; end if;
  if exists (select 1 from jsonb_each(v_days) d
             where jsonb_typeof(d.value) <> 'null'
               and (jsonb_typeof(d.value) <> 'number' or d.value::text::numeric not between 1 and 365
                    or d.value::text::numeric <> trunc(d.value::text::numeric))) then
    raise exception 'Service period must be 1 to 365 days';
  end if;

  if p ? 'items' and jsonb_typeof(p->'items') = 'array' then
    if exists (
      select 1 from jsonb_array_elements(p->'items') it
      left join services sv on sv.id = nullif(it->>'service_id', '')::uuid and sv.workspace_id = v_ws
      where it ? 'staff_count'
        and jsonb_typeof(it->'staff_count') <> 'null'
        and (jsonb_typeof(it->'staff_count') <> 'number'
             or (it->'staff_count')::text::numeric not between 1 and case when sv.category in ('equipment', 'beds') then 20 else 10 end
             or (it->'staff_count')::text::numeric <> trunc((it->'staff_count')::text::numeric))
    ) then
      raise exception 'Staff count must be 1 to 10; equipment quantity must be 1 to 20';
    end if;
  end if;
  if p ? 'staff_counts' and jsonb_typeof(p->'staff_counts') = 'object' then
    if exists (
      select 1 from jsonb_each(p->'staff_counts') sc
      left join services sv on sv.id = sc.key::uuid and sv.workspace_id = v_ws
      where jsonb_typeof(sc.value) <> 'null'
        and (jsonb_typeof(sc.value) <> 'number'
             or sc.value::text::numeric not between 1 and case when sv.category in ('equipment', 'beds') then 20 else 10 end
             or sc.value::text::numeric <> trunc(sc.value::text::numeric))
    ) then
      raise exception 'Staff count must be 1 to 10; equipment quantity must be 1 to 20';
    end if;
  end if;

  v_rel := nullif(trim(p->>'caller_relation'), '');
  v_rel_other := nullif(trim(p->>'caller_relation_other'), '');
  if lower(coalesce(v_rel, '')) = 'other' then
    if v_rel_other is null then
      raise exception 'Please specify the relationship when Other is selected';
    end if;
  end if;

  -- Resolve potential patient on file early for address fallback
  v_pat_lookup := nullif(p->'patient'->>'patient_id', '')::uuid;
  if v_pat_lookup is null and nullif(p->>'call_id', '') is not null then
    select patient_id into v_pat_lookup from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws;
  end if;
  if v_pat_lookup is null and nullif(p->'patient'->>'mobile', '') is not null then
    select id into v_pat_lookup from patients where workspace_id = v_ws and mobile = norm_mobile(p->'patient'->>'mobile');
  end if;

  -- Validate service_location
  if p ? 'service_location' then
    v_service_location := lower(nullif(trim(p->>'service_location'), ''));
    if v_service_location is null or v_service_location not in ('home', 'hospital') then
      raise exception 'Select service location: Home or Hospital';
    end if;

    if v_service_location = 'home' then
      -- Address is optional at enquiry stage (required at pricing via case_gates)
      v_case_address := coalesce(
        nullif(trim(p->'patient'->>'address'), ''),
        case when v_pat_lookup is not null then (select address from patients where id = v_pat_lookup and workspace_id = v_ws) else null end
      );
      v_case_pincode := coalesce(
        nullif(trim(p->'patient'->>'pincode'), ''),
        case when v_pat_lookup is not null then (select pincode from patients where id = v_pat_lookup and workspace_id = v_ws) else null end
      );
      v_branch := null;
      v_hosp_name := null;
      v_hosp_building := null;
      v_hosp_floor := null;
      v_hosp_block := null;
      v_hosp_ward := null;
      v_hosp_room := null;
      v_hosp_bed := null;
      v_hosp_loc_id := null;
    else -- hospital
      v_branch := nullif(trim(p->>'branch'), '');
      if v_branch is null and nullif(p->>'call_id','') is not null then
        select b into v_branch from calls cl, workspaces w, jsonb_array_elements_text(coalesce(w.settings->'branches', '[]'::jsonb)) b
         where cl.id = (p->>'call_id')::uuid and w.id = cl.workspace_id and cl.department ilike '%' || b || '%' limit 1;
      end if;
      if v_branch is null then
        raise exception 'Pick the hospital branch';
      end if;

      select w.settings->'branch_addresses'->v_branch into v_branch_addr
      from workspaces w where w.id = v_ws;

      v_case_address := coalesce(nullif(trim(v_branch_addr->>'address'), ''), 'P. D. Hinduja Hospital, ' || v_branch);
      v_case_pincode := nullif(trim(v_branch_addr->>'pincode'), '');
      v_hosp_name := coalesce(nullif(trim(p->>'hospital_name'), ''), 'P. D. Hinduja Hospital, ' || v_branch);
      v_hosp_building := nullif(trim(p->>'hospital_building'), '');
      v_hosp_floor := nullif(trim(p->>'hospital_floor'), '');
      v_hosp_block := nullif(trim(p->>'hospital_block'), '');
      v_hosp_ward := nullif(trim(p->>'hospital_ward'), '');
      v_hosp_room := nullif(trim(p->>'hospital_room'), '');
      v_hosp_bed := nullif(trim(p->>'hospital_bed'), '');
      v_hosp_loc_id := nullif(p->>'hospital_location_id', '')::uuid;
    end if;
  else
    -- Legacy callers / tests without service_location
    v_service_location := case
      when coalesce(current_setting('app.doctor_intake', true), '') = 'on' then 'hospital'
      when nullif(trim(p->>'hospital_ward'), '') is not null or nullif(trim(p->>'hospital_location_id'), '') is not null then 'hospital'
      when nullif(trim(p->>'branch'), '') is not null then 'hospital'
      else 'home'
    end;

    if v_service_location = 'hospital' then
      v_branch := nullif(trim(p->>'branch'), '');
      if v_branch is null and nullif(p->>'call_id','') is not null then
        select b into v_branch from calls cl, workspaces w, jsonb_array_elements_text(coalesce(w.settings->'branches', '[]'::jsonb)) b
         where cl.id = (p->>'call_id')::uuid and w.id = cl.workspace_id and cl.department ilike '%' || b || '%' limit 1;
      end if;
      v_branch := coalesce(v_branch, 'Mahim');
      select w.settings->'branch_addresses'->v_branch into v_branch_addr
      from workspaces w where w.id = v_ws;

      v_case_address := coalesce(nullif(trim(v_branch_addr->>'address'), ''), 'P. D. Hinduja Hospital, ' || v_branch);
      v_case_pincode := nullif(trim(v_branch_addr->>'pincode'), '');
      v_hosp_name := coalesce(nullif(trim(p->>'hospital_name'), ''), 'P. D. Hinduja Hospital, ' || v_branch);
      v_hosp_building := nullif(trim(p->>'hospital_building'), '');
      v_hosp_floor := nullif(trim(p->>'hospital_floor'), '');
      v_hosp_block := nullif(trim(p->>'hospital_block'), '');
      v_hosp_ward := nullif(trim(p->>'hospital_ward'), '');
      v_hosp_room := nullif(trim(p->>'hospital_room'), '');
      v_hosp_bed := nullif(trim(p->>'hospital_bed'), '');
      v_hosp_loc_id := nullif(p->>'hospital_location_id', '')::uuid;
    else
      v_branch := null;
      v_case_address := coalesce(
        nullif(trim(p->'patient'->>'address'), ''),
        case when v_pat_lookup is not null then (select address from patients where id = v_pat_lookup and workspace_id = v_ws) else null end
      );
      v_case_pincode := coalesce(
        nullif(trim(p->'patient'->>'pincode'), ''),
        case when v_pat_lookup is not null then (select pincode from patients where id = v_pat_lookup and workspace_id = v_ws) else null end
      );
      v_hosp_name := null;
      v_hosp_building := null;
      v_hosp_floor := null;
      v_hosp_block := null;
      v_hosp_ward := null;
      v_hosp_room := null;
      v_hosp_bed := null;
      v_hosp_loc_id := null;
    end if;
  end if;

  v_source := coalesce(nullif(p->>'source_channel',''), 'phone');
  v_subtype := case when v_source = 'referral' then nullif(trim(p->>'referral_subtype'), '') else null end;

  v_care_type := coalesce(nullif(trim(p->>'care_type'), ''), 'standard');
  v_disp := coalesce(nullif(trim(p->>'intake_disposition'), ''), case when v_care_type = 'post_discharge' then 'requirement_captured' else null end);
  v_act := coalesce(nullif(trim(p->>'action_taken'), ''), 'Case created');
  v_dm_name := coalesce(nullif(trim(p->>'decision_maker_name'), ''), nullif(trim(p->>'caller_name'), ''));
  v_dm_rel := coalesce(nullif(trim(p->>'decision_maker_relation'), ''), v_rel);
  v_dm_rel_other := coalesce(nullif(trim(p->>'decision_maker_relation_other'), ''), v_rel_other);
  v_dm_mobile := coalesce(norm_mobile(nullif(p->>'decision_maker_mobile', '')), norm_mobile(nullif(p->>'caller_mobile', '')));
  v_spoke_with := nullif(trim(p->>'spoke_with'), '');
  v_val_status := case when v_care_type = 'post_discharge' then 'pending' else 'not_required' end;

  if nullif(p->'patient'->>'patient_id','') is null
     and nullif(p->'patient'->>'mobile','') is null
     and nullif(trim(p->'patient'->>'full_name'),'') is null
     and nullif(p->>'call_id','') is not null then
    p := jsonb_set(p, '{patient,patient_id}', coalesce(to_jsonb((select patient_id from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws)), 'null'::jsonb));
  end if;

  if nullif(p->'patient'->>'patient_id','') is null
     and nullif(p->'patient'->>'mobile','') is null
     and nullif(p->>'call_id','') is not null then
    p := jsonb_set(p, '{patient,mobile}', coalesce(to_jsonb((select customer_number from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws)), 'null'::jsonb));
  end if;

  if nullif(p->>'caller_mobile','') is null and nullif(p->>'call_id','') is not null then
    p := p || jsonb_build_object('caller_mobile', (select customer_number from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws));
  end if;

  -- Ensure resolved address is preserved in patient record
  if v_case_address is not null and nullif(trim(p->'patient'->>'address'), '') is null then
    p := jsonb_set(p, '{patient,address}', to_jsonb(v_case_address));
    if v_case_pincode is not null and nullif(trim(p->'patient'->>'pincode'), '') is null then
      p := jsonb_set(p, '{patient,pincode}', to_jsonb(v_case_pincode));
    end if;
  end if;

  v_pat := upsert_patient(p->'patient' || jsonb_build_object('workspace_id', v_ws));

  -- 2. Idempotency guard for rapid concurrent double-submission
  -- Check A: If call_id is supplied and already linked to an active case, return it
  if nullif(p->>'call_id', '') is not null then
    select case_id into v_existing_case from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws;
    if v_existing_case is not null then
      select case_no into v_no from cases where id = v_existing_case;
      return jsonb_build_object('case_id', v_existing_case, 'case_no', v_no, 'patient_id', v_pat, 'duplicate', true);
    end if;
  end if;

  -- Check B: Rapid identical double-click submission within 5 seconds for the same patient by the same user
  if coalesce(current_setting('app.doctor_intake', true), '') <> 'on'
     and coalesce(current_setting('app.email_intake', true), '') <> 'on' then
    select id, case_no into v_existing_case, v_no
    from cases
    where workspace_id = v_ws
      and patient_id = v_pat
      and created_by = app_uid()
      and created_at > now() - interval '5 seconds'
      and caller_relation is not distinct from v_rel
      and caller_mobile is not distinct from norm_mobile(nullif(p->>'caller_mobile',''))
      and service_location is not distinct from v_service_location
    order by created_at desc
    limit 1;

    if v_existing_case is not null then
      return jsonb_build_object('case_id', v_existing_case, 'case_no', v_no, 'patient_id', v_pat, 'duplicate', true);
    end if;
  end if;

  -- Verbal consent recording
  update patients set consent_verbal_at = coalesce(consent_verbal_at, now()),
                      consent_verbal_call_id = coalesce(nullif(p->>'call_id','')::uuid, consent_verbal_call_id)
  where id = v_pat;

  -- Determine intake agent (not set for doctor intake)
  v_intake_agent := case when coalesce(current_setting('app.doctor_intake', true), '') = 'on' then null else app_uid() end;

  perform set_config('app.routing', 'off', true);
  insert into cases(workspace_id, patient_id, caller_name, caller_relation, caller_relation_other, caller_mobile, source_channel, referral_subtype, priority,
                    services_requested, clinical_notes, additional_info, branch, preferred_slot, address, pincode, owner_id,
                    expected_discharge_on, requested_service_start_on, requested_service_end_on, intake_disposition, action_taken,
                    care_type, decision_maker_name, decision_maker_relation, decision_maker_relation_other, decision_maker_mobile, spoke_with,
                    hospital_name, hospital_building, hospital_floor, hospital_block, hospital_ward, hospital_room, hospital_bed, hospital_location_id,
                    treating_doctor, validation_status, created_by, service_location,
                    intake_agent_id, investigator_id)
  values (v_ws, v_pat, nullif(p->>'caller_name',''), v_rel, case when lower(coalesce(v_rel,'')) = 'other' then v_rel_other else null end, norm_mobile(nullif(p->>'caller_mobile','')),
          v_source, v_subtype, 'urgent',
          nullif(p->>'services_requested',''), nullif(p->>'clinical_notes',''), nullif(p->>'additional_info',''), v_branch,
          nullif(p->>'preferred_slot','')::timestamptz,
          v_case_address, v_case_pincode,
          case when coalesce(current_setting('app.doctor_intake', true), '') = 'on' then null else coalesce(nullif(p->>'owner_id','')::uuid, app_uid()) end,
          v_discharge, v_start, v_end, v_disp, v_act,
          v_care_type, v_dm_name, v_dm_rel, case when lower(coalesce(v_dm_rel,'')) = 'other' then v_dm_rel_other else null end, v_dm_mobile, v_spoke_with,
          v_hosp_name, v_hosp_building, v_hosp_floor,
          v_hosp_block, v_hosp_ward, v_hosp_room,
          v_hosp_bed, v_hosp_loc_id, nullif(trim(p->>'treating_doctor'),''), v_val_status, app_uid(), v_service_location,
          v_intake_agent, null)
  returning id, case_no into v_case, v_no;

  if v_care_type = 'post_discharge' then
    perform sla_start(v_ws, 'validation', v_case, null, null);
  end if;

  insert into case_stage_history(case_id, from_stage, to_stage, changed_by, note) values (v_case, null, 'enquiry', app_uid(), 'Case created');
  if nullif(p->>'call_id','') is not null then
    update calls set
      case_id = v_case,
      patient_id = v_pat,
      disposition = coalesce(disposition, v_disp),
      action_taken = coalesce(action_taken, 'Case ' || v_no || ' created')
    where id = (p->>'call_id')::uuid;
    perform log_interaction(v_case, 'phone', 'inbound', 'Enquiry captured from call · case ID generated', p->>'services_requested', null, jsonb_build_object('call_id', p->>'call_id'));
  else
    perform log_interaction(v_case, 'system', 'internal', 'Case ' || v_no || ' created', p->>'services_requested', null);
  end if;

  -- Multi-item payload support: p->'items' array
  if p ? 'items' and jsonb_typeof(p->'items') = 'array' and jsonb_array_length(p->'items') > 0 then
    for v_it in select * from jsonb_array_elements(p->'items') loop
      if nullif(v_it->>'service_id', '') is not null then
        insert into case_items(
          case_id,
          service_id,
          shift,
          staff_count,
          period_days,
          qty
        ) values (
          v_case,
          (v_it->>'service_id')::uuid,
          nullif(v_it->>'shift', ''),
          coalesce((v_it->>'staff_count')::int, 1),
          nullif(v_it->>'period_days', '')::int,
          greatest(1, coalesce((v_it->>'qty')::int, 1))
        );
      end if;
    end loop;
  -- Fallback: legacy p->'service_ids' array
  elsif p ? 'service_ids' and jsonb_typeof(p->'service_ids') = 'array' then
    insert into case_items(case_id, service_id, staff_count, period_days)
    select v_case, ids.sid,
           coalesce((p->'staff_counts'->>ids.sid::text)::int, 1),
           case when period_qty(sv.unit, sv.category, (v_days->>ids.sid::text)::int, 1) is not null then (v_days->>ids.sid::text)::int end
    from (select distinct (x.value #>> '{}')::uuid as sid from jsonb_array_elements(p->'service_ids') x where nullif(x.value #>> '{}', '') is not null) ids
    left join services sv on sv.id = ids.sid;
  end if;

  perform set_config('app.routing', 'on', true);
  perform route_case(v_case);
  perform recalc_case(v_case);

  -- Assign investigator unless doctor_raise_requirement handles doctor-specific routing right after
  if coalesce(current_setting('app.doctor_intake', true), '') <> 'on' then
    v_coord := assign_case_investigator(v_case);
  end if;

  -- Update the case_assignment notification created by trg_case_assignment_notify (avoid duplicate)
  if v_coord is not null then
    update notifications
    set title = 'New case ' || v_no || ' forwarded for review',
        body = 'Forwarded for requirement review',
        link = '/cases/' || v_case
    where workspace_id = v_ws and user_id = v_coord and link = '/cases/' || v_case and kind = 'case_assignment';
    if not found then
      perform notify_user(v_coord, 'New case ' || v_no || ' forwarded for review',
        'Forwarded for requirement review',
        '/cases/' || v_case, 'info');
    end if;
  end if;

  return jsonb_build_object(
    'case_id', v_case,
    'case_no', v_no,
    'patient_id', v_pat,
    'investigator_id', v_coord,
    'investigator_name', (select full_name from profiles where id = v_coord),
    'no_investigator', v_coord is null
  );
end $function$;

-- dashboard_kpis(timestamp with time zone,timestamp with time zone)
CREATE OR REPLACE FUNCTION public.dashboard_kpis(p_from timestamp with time zone, p_to timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_ws uuid := me_ws();
  r jsonb;
  v_uid uuid := app_uid();
  is_senior boolean := has_role('supervisor','administrator','client_manager','client_clinical','admin','medical_desk');
begin
  if me_role() in ('field_staff','admin') then raise exception 'Not allowed'; end if;
  select jsonb_build_object(
    'calls', (select jsonb_build_object(
        'total', count(*),
        'inbound', count(*) filter (where direction='inbound'),
        'outbound', count(*) filter (where direction='outbound'),
        'answered', count(*) filter (where status in ('answered','completed')),
        'missed', count(*) filter (where status = 'missed'),
        'abandoned', count(*) filter (where status = 'abandoned'),
        'answered_30s', count(*) filter (where status in ('answered','completed') and coalesce(ring_seconds,0) <= 30),
        'avg_ring', round(avg(ring_seconds) filter (where status in ('answered','completed')))::int,
        'avg_talk', round(avg(talk_seconds) filter (where talk_seconds > 0))::int)
      from public.v_call_metrics where workspace_id = v_ws and started_at between p_from and p_to),
    'callbacks_pending', (select count(*) from callbacks where workspace_id = v_ws and status in ('pending','in_progress')),
    'callbacks_overdue', (select count(*) from callbacks where workspace_id = v_ws and status in ('pending','in_progress') and due_at < now()),
    'funnel', (select jsonb_build_object(
        'enquiries', count(*),
        'quoted', count(*) filter (where quote_sent_at is not null),
        'booked', count(*) filter (where booking_confirmed_at is not null),
        'completed', count(*) filter (where service_completed_at is not null),
        'closed', count(*) filter (where stage = 'closed'),
        'cancelled', count(*) filter (where stage = 'cancelled'))
      from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or investigator_id = v_uid) and created_at between p_from and p_to),
    'bookings', (select count(*) from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or investigator_id = v_uid) and booking_confirmed_at between p_from and p_to),
    'stages', (select coalesce(jsonb_object_agg(stage, n), '{}'::jsonb) from (
        select stage, count(*) as n from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or investigator_id = v_uid) and stage not in ('closed','cancelled') group by stage) s),
    'in_progress', (select count(*) from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or investigator_id = v_uid) and stage in ('deployment','completion')),
    'delayed', (select count(*) from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or investigator_id = v_uid) and stage not in ('closed','cancelled') and sla_state = 'breached'),
    'at_risk', (select count(*) from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or investigator_id = v_uid) and stage not in ('closed','cancelled') and sla_state = 'at_risk'),
    'sla', (select jsonb_build_object(
        'total', count(*),
        'met', count(*) filter (where status = 'met'),
        'breached', count(*) filter (where status = 'breached'),
        'pct', case when count(*) filter (where status in ('met','breached')) = 0 then null
               else round(100.0 * count(*) filter (where status = 'met') / count(*) filter (where status in ('met','breached')), 1) end)
      from sla_timers where workspace_id = v_ws and started_at between p_from and p_to),
    'sla_by_policy', (select coalesce(jsonb_agg(x), '[]'::jsonb) from (
        select p.key, p.label, p.target_minutes,
          count(t.*) filter (where t.status = 'met') as met, count(t.*) filter (where t.status = 'breached') as breached,
          count(t.*) filter (where t.status = 'running') as running,
          round(avg(extract(epoch from (t.met_at - t.started_at))/60) filter (where t.met_at is not null)::numeric, 1) as avg_minutes
        from sla_policies p left join sla_timers t on t.workspace_id = p.workspace_id and t.policy_key = p.key and t.started_at between p_from and p_to
        where p.workspace_id = v_ws group by p.key, p.label, p.target_minutes order by p.target_minutes) x),
    'commercial', (select jsonb_build_object(
        'booking_value', coalesce(sum(total) filter (where booking_confirmed_at between p_from and p_to), 0),
        'completed_revenue', coalesce(sum(total) filter (where service_completed_at between p_from and p_to), 0),
        'outstanding', coalesce(sum(greatest(total - amount_collected, 0)) filter (where service_completed_at is not null and stage <> 'cancelled' and payment_status not in ('waived')), 0))
      from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or investigator_id = v_uid)),
    'collections', (select coalesce(sum(amount),0) from payments where workspace_id = v_ws and collected_at between p_from and p_to),
    'unreconciled', (select count(*) from payments where workspace_id = v_ws and not reconciled),
    'complaints_open', (select count(*) from complaints where workspace_id = v_ws and status in ('open','acknowledged')),
    'complaints_new', (select count(*) from complaints where workspace_id = v_ws and opened_at between p_from and p_to),
    'escalations_open', (select jsonb_build_object(
        'clinical', count(*) filter (where type in ('clinical','emergency')),
        'operational', count(*) filter (where type not in ('clinical','emergency')),
        'total', count(*))
      from escalations where workspace_id = v_ws and status <> 'resolved'),
    'approvals_pending', (select count(*) from approvals where workspace_id = v_ws and status = 'pending'),
    'by_zone', (select coalesce(jsonb_agg(x), '[]'::jsonb) from (
        select coalesce(z.name, 'Unmapped') as zone, count(*) as cases, count(*) filter (where c.booking_confirmed_at is not null) as booked,
               count(*) filter (where c.sla_state = 'breached') as breached, coalesce(sum(c.total),0) as value
        from cases c left join zones z on z.id = c.zone_id
        where c.workspace_id = v_ws and (is_senior or c.created_by = v_uid or c.owner_id = v_uid or c.investigator_id = v_uid) and c.created_at between p_from and p_to group by 1 order by 2 desc) x),
    'by_service', (select coalesce(jsonb_agg(x), '[]'::jsonb) from (
        select i.category, count(*) as items, coalesce(sum(i.line_total),0) as value
        from case_items i join cases c on c.id = i.case_id
        where c.workspace_id = v_ws and (is_senior or c.created_by = v_uid or c.owner_id = v_uid or c.investigator_id = v_uid) and c.created_at between p_from and p_to group by 1 order by 3 desc) x),
    'by_channel', (select coalesce(jsonb_object_agg(source_channel, n), '{}'::jsonb) from (
        select source_channel, count(*) as n from cases where workspace_id = v_ws and (is_senior or created_by = v_uid or owner_id = v_uid or investigator_id = v_uid) and created_at between p_from and p_to group by 1) x),
    'hourly', (select coalesce(jsonb_agg(x order by x.h), '[]'::jsonb) from (
        select extract(hour from started_at at time zone 'Asia/Kolkata')::int as h, count(*) as calls,
               count(*) filter (where status in ('missed','abandoned')) as missed
        from calls where workspace_id = v_ws and started_at between p_from and p_to group by 1) x),
    'generated_at', now()
  ) into r;
  return r;
end $function$;

-- decide_approval(uuid,boolean,text)
CREATE OR REPLACE FUNCTION public.decide_approval(p_id uuid, p_approve boolean, p_note text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare a record; c record;
begin
  select * into a from approvals where id = p_id for update;
  if not found then raise exception 'Approval not found'; end if;
  if a.status <> 'pending' then raise exception 'Already %', a.status; end if;

  if a.kind = 'discount' then
    if not has_role('investigator', 'client_manager') then
      raise exception 'Only the case investigator or client approver can decide';
    end if;
    if a.case_id is not null and has_role('investigator') and not has_role('client_manager') then
      select * into c from cases where id = a.case_id;
      if c.investigator_id is not null and c.investigator_id is distinct from app_uid() then
        raise exception 'Only the case investigator can decide this discount approval';
      end if;
    end if;
  else
    if not has_role('client_manager') then
      raise exception 'Only a client approver can decide';
    end if;
  end if;

  if a.requested_by = app_uid() then
    raise exception 'You cannot approve or reject your own request';
  end if;

  update approvals set status = case when p_approve then 'approved' else 'rejected' end,
    decided_by = app_uid(), decided_at = now(), decision_note = p_note where id = p_id;
  perform rpc_on();
  if a.kind = 'discount' and a.case_id is not null then
    update cases set quote_status = case when p_approve then 'approved' else 'rejected' end where id = a.case_id;
    perform log_interaction(a.case_id, 'system', 'internal',
      'Discount ' || case when p_approve then 'APPROVED' else 'REJECTED' end, p_note);
  elsif a.kind = 'rate_change' and p_approve then
    perform apply_service_price((a.payload->>'service_id')::uuid, (a.payload->>'new_price')::numeric, null, ws_today(a.workspace_id),
      'rate_change', a.id, null, app_uid(), null, false);
  elsif a.kind = 'rate_import' then
    if p_approve then perform apply_import_selling((select ap from approvals ap where ap.id = p_id)); end if;
    update rate_imports set sell_status = case when p_approve then 'approved' else 'rejected' end, sell_decided_at = now()
     where id = (a.payload->>'import_id')::uuid;
  elsif a.kind = 'template' and p_approve then
    update templates set status = 'retired' where workspace_id = a.workspace_id and code = (select code from templates where id = (a.payload->>'template_id')::uuid) and status = 'approved';
    update templates set status = 'approved', approved_by = app_uid(), approved_at = now() where id = (a.payload->>'template_id')::uuid;
  elsif a.kind = 'template' and not p_approve then
    update templates set status = 'draft' where id = (a.payload->>'template_id')::uuid;
  end if;
  perform notify_user(a.requested_by, 'Approval ' || case when p_approve then 'approved' else 'rejected' end, a.title, coalesce('/cases/' || a.case_id, '/approvals'), case when p_approve then 'ok' else 'warn' end);
end $function$;

-- doctor_raise_requirement(jsonb)
CREATE OR REPLACE FUNCTION public.doctor_raise_requirement(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_loc record;
  v_payload jsonb;
  v_res jsonb;
  v_case_id uuid;
  v_case_no text;
  v_pat_id uuid;
  v_dup_no text;
  v_doc_name text;
  v_doc_phone text;
  v_req_text text;
  v_priority text;
  v_bed text;
  v_pat_name text;
  v_mrn text;
  v_dm_name text;
  v_dm_mobile text;
  v_dm_rel text;
  v_dm_rel_other text;
  v_services_requested text;
  v_valid_sids uuid[];
  v_branch text;
  v_building text;
  v_floor text;
  v_ward text;
  v_block text;
  v_coord uuid;
  v_body text;
begin
  perform set_config('app.rpc', 'on', true);
  if not has_role('ward_doctor') then
    raise exception 'Only hospital doctors can raise ward requests';
  end if;

  if nullif(p->>'location_id', '') is not null then
    select * into v_loc from hospital_locations
    where id = (p->>'location_id')::uuid and workspace_id = me_ws() and active;
    if not found then
      raise exception 'Pick the patient''s ward';
    end if;
    v_branch := v_loc.branch;
    v_building := v_loc.building;
    v_floor := v_loc.floor;
    v_ward := v_loc.ward;
  else
    v_building := coalesce(nullif(trim(p->>'building'), ''), nullif(trim(p->>'hospital_building'), ''));
    v_floor := coalesce(nullif(trim(p->>'floor'), ''), nullif(trim(p->>'hospital_floor'), ''));
    v_ward := coalesce(nullif(trim(p->>'ward'), ''), nullif(trim(p->>'hospital_ward'), ''));
    v_block := coalesce(nullif(trim(p->>'block'), ''), nullif(trim(p->>'hospital_block'), ''));
    v_branch := coalesce(nullif(trim(p->>'branch'), ''), 'Mahim');
    if v_ward is null and v_building is null then
      raise exception 'Pick the patient''s ward';
    end if;
  end if;

  v_building := coalesce(nullif(trim(p->>'building'), ''), nullif(trim(p->>'hospital_building'), ''), v_building);
  v_floor := coalesce(nullif(trim(p->>'floor'), ''), nullif(trim(p->>'hospital_floor'), ''), v_floor);
  v_ward := coalesce(nullif(trim(p->>'ward'), ''), nullif(trim(p->>'hospital_ward'), ''), v_ward);
  v_block := coalesce(nullif(trim(p->>'block'), ''), nullif(trim(p->>'hospital_block'), ''), v_block);
  v_branch := coalesce(nullif(trim(p->>'branch'), ''), v_branch, 'Mahim');

  v_bed := trim(coalesce(p->>'bed', ''));
  if length(v_bed) < 1 or length(v_bed) > 20 or v_bed !~ '^[A-Za-z0-9 /-]+$' then
    raise exception 'Enter the bed number';
  end if;

  v_pat_name := trim(coalesce(p->'patient'->>'full_name', ''));
  if length(v_pat_name) < 2 or length(v_pat_name) > 120 then
    raise exception 'Enter the patient''s full name';
  end if;

  v_mrn := trim(coalesce(p->'patient'->>'mrn', ''));
  if v_mrn = '' then
    raise exception 'Enter the patient''s MRN or IP number';
  end if;

  if nullif(p->'patient'->>'age', '') is not null then
    if (p->'patient'->>'age')::int < 0 or (p->'patient'->>'age')::int > 120 then
      raise exception 'Age must be between 0 and 120';
    end if;
  end if;

  if nullif(p->'patient'->>'gender', '') is not null
     and lower(trim(p->'patient'->>'gender')) not in ('male', 'female', 'other') then
    raise exception 'Gender must be male, female or other';
  end if;

  v_dm_name := trim(coalesce(p->>'decision_maker_name', ''));
  v_dm_mobile := norm_mobile(p->>'decision_maker_mobile');
  if v_dm_name = '' or v_dm_mobile is null or length(v_dm_mobile) <> 13 or left(v_dm_mobile, 3) <> '+91' then
    raise exception 'Enter a valid 10-digit family mobile';
  end if;
  v_dm_rel := nullif(trim(coalesce(p->>'decision_maker_relation', '')), '');
  v_dm_rel_other := nullif(trim(coalesce(p->>'decision_maker_relation_other', '')), '');

  if coalesce((p->>'family_agreed')::boolean, false) is not true then
    raise exception 'Confirm the family agrees to be called by HHCS';
  end if;

  v_req_text := coalesce(nullif(trim(coalesce(p->>'requirements', '')), ''), nullif(trim(coalesce(p->>'other_requirements', '')), ''), nullif(trim(coalesce(p->>'clinical_notes', '')), ''));
  select array_agg(id) into v_valid_sids from services
  where workspace_id = me_ws() and active
    and id in (select (jsonb_array_elements_text(coalesce(p->'service_ids', '[]'::jsonb)))::uuid);

  if (v_valid_sids is null or array_length(v_valid_sids, 1) = 0) and v_req_text is null then
    raise exception 'Add at least one requirement';
  end if;

  v_priority := lower(trim(coalesce(p->>'priority', 'routine')));
  if v_priority not in ('routine', 'urgent') then
    v_priority := 'routine';
  end if;

  select c.case_no into v_dup_no
  from cases c
  join patients pt on pt.id = c.patient_id
  where c.workspace_id = me_ws()
    and c.referring_doctor_id = app_uid()
    and lower(pt.mrn) = lower(v_mrn)
    and c.stage not in ('closed', 'cancelled')
    and c.created_at > now() - interval '24 hours'
  limit 1;
  if v_dup_no is not null then
    raise exception 'You already raised a request for this patient today: %', v_dup_no;
  end if;

  select full_name, phone into v_doc_name, v_doc_phone from profiles where id = app_uid();

  if v_req_text is not null then
    v_services_requested := v_req_text;
  else
    select string_agg(name, ', ' order by name) into v_services_requested
    from services where id = any(v_valid_sids);
  end if;

  v_payload := jsonb_build_object(
    'workspace_id', me_ws(),
    'service_location', 'hospital',
    'patient', jsonb_build_object(
      'full_name', v_pat_name,
      'mrn', v_mrn,
      'age', nullif(p->'patient'->>'age', ''),
      'gender', nullif(p->'patient'->>'gender', ''),
      'mobile', v_dm_mobile
    ),
    'caller_name', v_doc_name,
    'caller_relation', 'doctor',
    'caller_mobile', v_doc_phone,
    'decision_maker_name', v_dm_name,
    'decision_maker_relation', v_dm_rel,
    'decision_maker_relation_other', v_dm_rel_other,
    'decision_maker_mobile', v_dm_mobile,
    'source_channel', 'referral',
    'referral_subtype', 'Doctor',
    'care_type', 'post_discharge',
    'intake_disposition', 'requirement_captured',
    'action_taken', 'Requirement raised by hospital doctor from the ward',
    'priority', v_priority,
    'branch', v_branch,
    'hospital_name', 'P. D. Hinduja Hospital, ' || coalesce(v_branch, 'Mahim'),
    'hospital_building', v_building,
    'hospital_floor', v_floor,
    'hospital_block', v_block,
    'hospital_ward', v_ward,
    'hospital_room', null,
    'hospital_bed', v_bed,
    'hospital_location_id', nullif(p->>'location_id', '')::uuid,
    'treating_doctor', v_doc_name,
    'services_requested', v_services_requested,
    'clinical_notes', nullif(trim(coalesce(p->>'clinical_notes', '')), ''),
    'additional_info', nullif(trim(coalesce(p->>'additional_info', '')), ''),
    'service_ids', coalesce(p->'service_ids', '[]'::jsonb),
    'service_days', coalesce(p->'service_days', '{}'::jsonb),
    'staff_counts', coalesce(p->'staff_counts', '{}'::jsonb),
    'items', coalesce(p->'items', '[]'::jsonb),
    'expected_discharge_on', p->>'expected_discharge_on',
    'requested_service_start_on', p->>'requested_service_start_on',
    'requested_service_end_on', p->>'requested_service_end_on',
    'consent', false
  );

  perform set_config('app.doctor_intake', 'on', true);
  v_res := create_enquiry(v_payload);
  perform set_config('app.doctor_intake', 'off', true);

  v_case_id := (v_res->>'case_id')::uuid;
  v_case_no := v_res->>'case_no';
  v_pat_id := (v_res->>'patient_id')::uuid;

  update patients set mrn = v_mrn where id = v_pat_id and (mrn is null or mrn like 'P-%');

  update cases set
    service_location = 'hospital',
    owner_id = null,
    branch = coalesce(v_branch, branch),
    hospital_building = v_building,
    hospital_floor = v_floor,
    hospital_block = v_block,
    hospital_ward = v_ward,
    hospital_bed = v_bed,
    hospital_location_id = nullif(p->>'location_id', '')::uuid,
    referring_doctor_id = app_uid(),
    hospital_room = null
  where id = v_case_id;

  perform log_interaction(
    v_case_id,
    'referral',
    'inbound',
    'Ward request from Dr ' || coalesce(v_doc_name, 'Doctor') || ' · ' || coalesce(v_branch, 'Mahim') || ', ' || coalesce(v_building, '') || ', ' || coalesce(v_floor, '') || ', ' || coalesce(v_ward, '') || ', bed ' || v_bed,
    null
  );
  perform log_interaction(
    v_case_id,
    'note',
    'internal',
    'Family agreed to be called (doctor confirmed)',
    null
  );

  v_body := coalesce(v_branch, 'Mahim') || ' · ' || coalesce(v_ward, '') || ' · bed ' || v_bed || ' · ' || v_priority;
  v_coord := assign_ward_investigator(v_case_id);
  if v_coord is not null then
    update notifications set kind = 'doctor_request', title = 'New ward request · ' || v_case_no, body = v_body
     where user_id = v_coord and link = '/cases/' || v_case_id and kind in ('case_assignment', 'info');
  else
    insert into notifications(workspace_id, user_id, role, kind, title, body, link)
    values
      (me_ws(), null, 'investigator', 'doctor_request', 'New ward request · ' || v_case_no, v_body, '/cases/' || v_case_id);
  end if;

  return jsonb_build_object(
    'case_id', v_case_id,
    'case_no', v_case_no,
    'patient_id', v_pat_id,
    'investigator_id', v_coord,
    'location_line', coalesce(v_branch, 'Mahim') || ' · ' ||
      coalesce(nullif(v_building, '') || ' · ', '') ||
      coalesce(nullif(v_floor, '') || ' · ', '') ||
      coalesce(v_ward, '') || ' · Bed ' || v_bed
  );
end $function$;

-- email_intake_decide(uuid,text,text)
CREATE OR REPLACE FUNCTION public.email_intake_decide(p_email uuid, p_action text, p_block text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_mail record;
  v_enq jsonb;
  v_case_id uuid;
  v_pat_id uuid;
  v_block_val text;
  v_domain text;
begin
  if not (has_role('agent', 'telecaller', 'investigator', 'supervisor', 'admin') or has_role('administrator')) then
    raise exception 'Not allowed for your role';
  end if;

  select * into v_mail
  from inbound_emails
  where id = p_email and workspace_id = me_ws();

  if not found then
    raise exception 'Email not found';
  end if;

  if p_action = 'create' then
    if v_mail.intake_status is distinct from 'held' then
      raise exception 'Only held emails can be converted to an enquiry';
    end if;

    v_enq := create_enquiry(jsonb_build_object(
      'workspace_id', v_mail.workspace_id,
      'source_channel', 'email',
      'services_requested', substring(coalesce(v_mail.subject, '') || E'\n' || coalesce(v_mail.text_body, '') from 1 for 500),
      'patient', jsonb_build_object(
        'full_name', coalesce(v_mail.from_address, 'Email Sender'),
        'email', v_mail.from_address
      )
    ));

    v_case_id := (v_enq->>'case_id')::uuid;
    v_pat_id := (v_enq->>'patient_id')::uuid;

    update inbound_emails
    set case_id = v_case_id,
        patient_id = v_pat_id,
        intake_status = 'converted',
        decided_by = app_uid(),
        decided_at = now()
    where id = p_email;

    insert into interactions (workspace_id, case_id, patient_id, channel, direction, actor_label, summary, body, evidence)
    values (
      v_mail.workspace_id, v_case_id, v_pat_id, 'email', 'inbound',
      coalesce(v_mail.from_address, 'Email'),
      'Email: ' || coalesce(v_mail.subject, '(no subject)'),
      coalesce(v_mail.text_body, ''),
      'Held email converted to enquiry'
    );

    return jsonb_build_object('ok', true, 'action', 'create', 'case_id', v_case_id, 'patient_id', v_pat_id);

  elsif p_action = 'discard' then
    update inbound_emails
    set intake_status = 'discarded',
        decided_by = app_uid(),
        decided_at = now()
    where id = p_email;

    return jsonb_build_object('ok', true, 'action', 'discard');

  elsif p_action in ('block_sender', 'block_domain') then
    if p_action = 'block_sender' then
      v_block_val := lower(trim(coalesce(nullif(p_block, ''), v_mail.from_address)));
      if v_block_val is null or v_block_val = '' then
        raise exception 'No sender address to block';
      end if;

      insert into integration_settings (provider, settings, updated_at, updated_by)
      values ('email_intake', jsonb_build_object(
        'mode', 'off',
        'mailbox', 'customer.support@secondmedic.com',
        'own_domains', jsonb_build_array('secondmedic.com'),
        'blocked_senders', jsonb_build_array(v_block_val),
        'blocked_domains', '[]'::jsonb
      ), now(), app_uid())
      on conflict (provider) do update
      set settings = jsonb_set(
        integration_settings.settings,
        '{blocked_senders}',
        case when not (coalesce(integration_settings.settings->'blocked_senders', '[]'::jsonb) ? v_block_val)
             then coalesce(integration_settings.settings->'blocked_senders', '[]'::jsonb) || to_jsonb(v_block_val)
             else coalesce(integration_settings.settings->'blocked_senders', '[]'::jsonb) end
      ),
      updated_at = now(),
      updated_by = app_uid();

    else -- block_domain
      v_domain := lower(trim(coalesce(nullif(p_block, ''), split_part(v_mail.from_address, '@', 2))));
      if v_domain is null or v_domain = '' then
        raise exception 'No domain to block';
      end if;

      insert into integration_settings (provider, settings, updated_at, updated_by)
      values ('email_intake', jsonb_build_object(
        'mode', 'off',
        'mailbox', 'customer.support@secondmedic.com',
        'own_domains', jsonb_build_array('secondmedic.com'),
        'blocked_senders', '[]'::jsonb,
        'blocked_domains', jsonb_build_array(v_domain)
      ), now(), app_uid())
      on conflict (provider) do update
      set settings = jsonb_set(
        integration_settings.settings,
        '{blocked_domains}',
        case when not (coalesce(integration_settings.settings->'blocked_domains', '[]'::jsonb) ? v_domain)
             then coalesce(integration_settings.settings->'blocked_domains', '[]'::jsonb) || to_jsonb(v_domain)
             else coalesce(integration_settings.settings->'blocked_domains', '[]'::jsonb) end
      ),
      updated_at = now(),
      updated_by = app_uid();
    end if;

    update inbound_emails
    set intake_status = 'discarded',
        decided_by = app_uid(),
        decided_at = now()
    where id = p_email;

    return jsonb_build_object('ok', true, 'action', p_action, 'blocked', coalesce(v_block_val, v_domain));

  else
    raise exception 'Unknown action: %', p_action;
  end if;
end $function$;

-- email_threads_rows()
CREATE OR REPLACE FUNCTION public.email_threads_rows()
 RETURNS TABLE(id uuid, patient_id uuid, workspace_id uuid, patient_name text, patient_mrn text, patient_email text, patient_mobile text, case_id uuid, case_no text, case_stage case_stage, priority text, branch text, sla_state text, owner_id uuid, owner_name text, last_message_id uuid, last_message_at timestamp with time zone, last_direction text, last_subject text, last_body text, last_actor text, last_status text, last_inbound_at timestamp with time zone, last_outbound_at timestamp with time zone, needs_reply boolean, inbound_count integer, outbound_count integer, message_count integer)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with me as materialized (
    select me_ws() as ws,
           has_role('agent','investigator','supervisor','medical_desk','client_manager','client_clinical') as ok,
           has_role('supervisor','medical_desk','client_manager','client_clinical') as senior,
           has_role('agent') as masked
    where not integration_principal()
  ),
  vis as materialized (
    select c.id, c.patient_id from cases c, me
    where me.ok and c.workspace_id = me.ws and (me.senior or can_see_case(c.id))
  ),
  em as (
    select i.id, i.workspace_id, coalesce(i.patient_id, v.patient_id) as patient_id, i.case_id, i.direction, i.actor_label,
      i.summary, i.body, i.occurred_at, i.meta,
      row_number() over w as rn,
      count(*) over w_all as message_count,
      count(*) filter (where i.direction = 'inbound') over w_all as inbound_count,
      count(*) filter (where i.direction = 'outbound') over w_all as outbound_count,
      max(i.occurred_at) over w_all as last_message_at,
      max(i.occurred_at) filter (where i.direction = 'inbound') over w_all as last_inbound_at,
      max(i.occurred_at) filter (where i.direction = 'outbound') over w_all as last_outbound_at
    from interactions i
    cross join me
    left join vis v on v.id = i.case_id
    where me.ok and i.channel = 'email' and i.workspace_id = me.ws
      and (v.id is not null or i.case_id is null)
      and coalesce(i.patient_id, v.patient_id) is not null
    window w as (partition by i.workspace_id, coalesce(i.patient_id, v.patient_id) order by i.occurred_at desc, i.id desc),
           w_all as (partition by i.workspace_id, coalesce(i.patient_id, v.patient_id))
  )
  select
    p.id,
    p.id,
    p.workspace_id,
    p.full_name,
    p.mrn,
    p.email,
    case when me.masked then mask_mobile(p.mobile) else p.mobile end,
    c.id,
    c.case_no,
    c.stage,
    c.priority,
    c.branch,
    c.sla_state,
    c.owner_id,
    o.full_name,
    e.id,
    e.last_message_at,
    e.direction,
    coalesce(nullif(e.meta->>'subject', ''), regexp_replace(coalesce(e.summary, ''), '^Email: ', '')),
    coalesce(nullif(e.body, ''), e.summary),
    e.actor_label,
    coalesce(e.meta->>'delivery_status', case when e.direction = 'outbound' then 'sent' else 'received' end),
    e.last_inbound_at,
    e.last_outbound_at,
    (e.direction = 'inbound'),
    e.inbound_count::int,
    e.outbound_count::int,
    e.message_count::int
  from em e
  cross join me
  join patients p on p.id = e.patient_id and p.workspace_id = e.workspace_id and p.workspace_id = me.ws
  left join lateral (
    select cs.*
    from cases cs
    where cs.patient_id = p.id and cs.id in (select v.id from vis v where v.patient_id = p.id)
    order by (cs.id = e.case_id and cs.stage not in ('closed','cancelled')) desc,
             (cs.stage not in ('closed','cancelled')) desc,
             cs.created_at desc
    limit 1
  ) c on true
  left join profiles o on o.id = c.owner_id and (o.workspace_id = me.ws or o.id = app_uid())
  where e.rn = 1
$function$;

-- feedback_issue_link(uuid,text)
CREATE OR REPLACE FUNCTION public.feedback_issue_link(p_request uuid, p_hash text)
 RETURNS timestamp with time zone
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare r feedback_requests; v_expiry timestamptz;
begin
  if not has_role('agent','investigator','supervisor','medical_desk','client_manager','client_clinical') then raise exception 'Not allowed'; end if;
  select * into r from feedback_requests where id=p_request for update;
  if not found or r.workspace_id is distinct from me_ws() or (r.case_id is not null and not can_see_case(r.case_id))
    or (r.experience='call' and not exists(select 1 from calls c where c.id=r.call_id and c.workspace_id=me_ws()
      and (has_role('investigator','supervisor','medical_desk','client_manager','client_clinical') or c.agent_id=app_uid() or c.agent_id is null)))
    then raise exception 'Feedback request not found'; end if;
  if r.status='submitted' then raise exception 'Feedback has already been submitted'; end if;
  if r.delivery_status='sending' then raise exception 'Email is being sent. Try again later'; end if;
  if p_hash is null or p_hash !~ '^[a-f0-9]{64}$' then raise exception 'Invalid link'; end if;
  v_expiry:=now()+make_interval(hours=>feedback_expiry_hours(r.workspace_id));
  update feedback_requests set token_hash=p_hash,expires_at=v_expiry,channel='manual',delivery_status='manual',delivery_error=null where id=r.id;
  return v_expiry;
end $function$;

-- field_update(uuid,text,jsonb)
CREATE OR REPLACE FUNCTION public.field_update(p_assignment uuid, p_action text, p jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  a record;
  c record;
  pt record;
  v_dist int;
  v_var int;
  v_now timestamptz := now();
  v_new_status text;
  v_due numeric;
begin
  select * into a from assignments where id = p_assignment;
  if not (a.staff_id = app_uid() or has_role('investigator','supervisor','admin')) then
    raise exception 'Not your visit';
  end if;

  select * into c from cases where id = a.case_id;
  select * into pt from patients where id = c.patient_id;

  if p_action in ('en_route', 'start', 'started') then
    v_new_status := case when p_action in ('start', 'started') then 'started' else 'en_route' end;
    update assignments
    set status = v_new_status, eta = coalesce(nullif(p->>'eta','')::timestamptz, eta)
    where id = p_assignment;

    perform log_interaction(a.case_id, 'field', 'internal',
      case when a.task = 'phlebotomy' then 'Phlebotomist started journey' else 'Technician en route' end ||
      coalesce(' · ETA ' || to_char((p->>'eta')::timestamptz at time zone 'Asia/Kolkata','HH24:MI'),''), null);

  elsif p_action in ('checkin', 'reached') then
    if pt.lat is not null and pt.lng is not null and (p->>'lat') is not null and (p->>'lng') is not null then
      v_dist := haversine_m(pt.lat, pt.lng, (p->>'lat')::float8, (p->>'lng')::float8);
    end if;
    v_var := round(extract(epoch from (v_now - coalesce(a.eta, a.window_start, c.booked_slot))) / 60)::int;
    v_new_status := case when p_action = 'reached' then 'reached' else 'checked_in' end;

    update assignments
    set status = v_new_status,
        checkin_at = v_now,
        actual_arrival_at = coalesce(actual_arrival_at, v_now),
        checkin_lat = nullif(p->>'lat','')::float8,
        checkin_lng = nullif(p->>'lng','')::float8,
        checkin_distance_m = v_dist,
        eta_vs_ata_variance_min = v_var
    where id = p_assignment;

    if (p->>'lat') is not null and (p->>'lng') is not null then
      insert into staff_locations(workspace_id, staff_id, assignment_id, case_id, lat, lng, recorded_at)
      values (a.workspace_id, a.staff_id, a.id, a.case_id, (p->>'lat')::float8, (p->>'lng')::float8, v_now);
    end if;

    perform log_interaction(a.case_id, 'field', 'internal',
      case when a.task = 'phlebotomy' then 'Phlebotomist reached patient address' else 'Geo-tagged check-in at patient address' end ||
      coalesce(' · ' || v_dist || ' m from pin', '') || coalesce(' · ATA ' || to_char(v_now at time zone 'Asia/Kolkata','HH24:MI'),''),
      null,
      case when (p->>'lat') is not null then 'GPS ' || round((p->>'lat')::numeric,5) || ',' || round((p->>'lng')::numeric,5) else null end);

  elsif p_action = 'collected' then
    update assignments
    set status = 'collected',
        tube_count = coalesce((p->>'tube_count')::int, tube_count),
        sample_barcodes = case
          when p->'sample_barcodes' is not null then array(select jsonb_array_elements_text(p->'sample_barcodes'))
          else sample_barcodes
        end,
        checklist = coalesce(p->'checklist', checklist)
    where id = p_assignment;

    perform log_interaction(a.case_id, 'field', 'internal',
      'Samples collected · ' || coalesce(p->>'tube_count', '0') || ' tubes' ||
      case when p->'sample_barcodes' is not null then ' · Barcodes: ' || (p->>'sample_barcodes') else '' end, null);

  elsif p_action in ('handed_to_lab', 'handover') then
    update assignments
    set status = 'handed_to_lab',
        lab_handover_at = coalesce((p->>'lab_handover_at')::timestamptz, v_now),
        checkout_at = v_now,
        patient_signoff = coalesce((p->>'signoff')::boolean, patient_signoff)
    where id = p_assignment;

    perform log_interaction(a.case_id, 'field', 'internal',
      'Sample handed over to lab · Handover at ' || to_char(coalesce((p->>'lab_handover_at')::timestamptz, v_now) at time zone 'Asia/Kolkata', 'HH24:MI') ||
      coalesce(' · ' || (p->>'lab_notes'), ''), null);

    if not exists (select 1 from assignments where case_id = a.case_id and status not in ('completed','handed_to_lab','cancelled','reassigned')) then
      perform rpc_on();
      update cases set service_completed_at = v_now where id = a.case_id;
    end if;

  elsif p_action = 'delay' then
    update assignments set delay_reason = p->>'reason', eta = coalesce(nullif(p->>'eta','')::timestamptz, eta) where id = p_assignment;
    insert into escalations(workspace_id, case_id, type, level, trigger_text, raised_by)
    values (a.workspace_id, a.case_id, 'delay', 1, 'Field delay: ' || coalesce(p->>'reason','not specified'), app_uid());

  elsif p_action = 'complete' then
    v_due := case_amount_due(a.case_id);
    if v_due > 0 then
      raise exception 'Payment pending: Rs % due. Collect payment before completing.', v_due;
    end if;

    update assignments set status = 'completed', checkout_at = v_now,
      checklist = coalesce(p->'checklist', checklist), patient_signoff = coalesce((p->>'signoff')::boolean, false)
    where id = p_assignment;
    if (p->'checklist'->>'consent')::boolean then
      update patients set consent_digital_at = coalesce(consent_digital_at, v_now) where id = pt.id;
    end if;
    perform log_interaction(a.case_id, 'field', 'internal', 'Visit completed · ' || a.task || ' · patient sign-off ' ||
      case when (p->>'signoff')::boolean then 'yes' else 'no' end, null);
    if not exists (select 1 from assignments where case_id = a.case_id and status not in ('completed','handed_to_lab','cancelled','reassigned')) then
      perform rpc_on();
      update cases set service_completed_at = v_now where id = a.case_id;
    end if;
  else
    raise exception 'Unknown action %', p_action;
  end if;
  return jsonb_build_object('ok', true, 'distance_m', v_dist, 'actual_arrival_at', v_now, 'variance_min', v_var);
end $function$;

-- has_role(app_role[])
CREATE OR REPLACE FUNCTION public.has_role(VARIADIC roles app_role[])
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select coalesce((select role = any(roles)
      or (role::text = 'administrator'
          and roles && array['supervisor','client_manager','client_clinical','investigator','medical_desk']::app_role[])
    from profiles where id = app_uid() and active), false)
$function$;

-- has_role(text[])
CREATE OR REPLACE FUNCTION public.has_role(VARIADIC roles text[])
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select coalesce((select role::text = any(roles)
      or (role::text = 'administrator'
          and roles && array['supervisor','client_manager','client_clinical','investigator','medical_desk'])
    from profiles where id = app_uid() and active), false)
$function$;

-- is_my_case(cases)
CREATE OR REPLACE FUNCTION public.is_my_case(c cases)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select has_role('supervisor','administrator','client_manager','client_clinical','admin','medical_desk')
      or c.created_by = app_uid()
      or c.owner_id = app_uid()
      or c.investigator_id = app_uid();
$function$;

-- is_ops()
CREATE OR REPLACE FUNCTION public.is_ops()
 RETURNS boolean
 LANGUAGE sql
 STABLE
AS $function$ select has_role('agent','investigator','supervisor','medical_desk') $function$;

-- log_deployment(uuid,jsonb)
CREATE OR REPLACE FUNCTION public.log_deployment(p_referral uuid, p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  r record; pv record; d record;
  v_id uuid := nullif(p->>'id','')::uuid;
  v_status text; v_type text; v_item uuid;
  v_at timestamptz := coalesce(nullif(p->>'at','')::timestamptz, now());
  v_rank int; v_old int; v_label text;
  v_pname text; v_pphone text; v_prole text; v_pstart date;
begin
  select * into r from case_referrals where id = p_referral for update;
  if not found or r.workspace_id is distinct from me_ws() then raise exception 'Lead not found'; end if;
  select * into pv from providers where id = r.provider_id;
  if not (has_role('supervisor','client_manager','investigator') or (has_role('provider') and r.provider_id = me_provider())) then
    raise exception 'Not allowed for your role';
  end if;
  if pv.code = 'SM' then raise exception 'SecondMedic work is logged as field visits and samples on the case'; end if;
  if r.status not in ('accepted','scheduled','dispatched','in_progress') then
    raise exception 'Accept the lead before logging staff or equipment (lead is %)', r.status;
  end if;
  v_status := coalesce(nullif(p->>'status',''), 'dispatched');
  if v_status not in ('dispatched','delivered','installed','active','returned','cancelled') then raise exception 'Unknown status %', v_status; end if;
  v_rank := array_position(array['dispatched','delivered','installed','active','returned'], v_status);

  select * into d from partner_deployments where id = v_id and referral_id = p_referral for update;
  if v_id is not null then
    if d.id is null then raise exception 'Work order not found'; end if;
    if d.status in ('returned','cancelled') then raise exception 'This work order is already %', d.status; end if;
    v_old := array_position(array['dispatched','delivered','installed','active','returned'], d.status);
    if v_status <> 'cancelled' and v_rank < v_old then raise exception 'Status cannot go back from % to %', d.status, v_status; end if;
    v_type := d.resource_type;
  else
    v_type := nullif(p->>'resource_type','');
    if v_type is null or v_type not in ('staff','equipment') then raise exception 'Choose staff or equipment'; end if;
  end if;

  v_item := coalesce(nullif(p->>'case_item_id','')::uuid, d.case_item_id);
  if v_item is not null and not exists (select 1 from case_items i where i.id = v_item and i.case_id = r.case_id and not i.excluded
                                        and (i.category = any(r.categories) or cardinality(r.categories) = 0)) then
    raise exception 'That item is not part of this lead';
  end if;

  v_pname  := coalesce(nullif(trim(p->>'assigned_person_name'),''), nullif(trim(p->>'staff_name'),''), d.assigned_person_name, d.staff_name);
  v_pphone := coalesce(nullif(trim(p->>'assigned_person_phone'),''), d.assigned_person_phone);
  v_prole  := coalesce(nullif(trim(p->>'assigned_person_role'),''), d.assigned_person_role);
  v_pstart := coalesce(nullif(p->>'assigned_person_start','')::date, d.assigned_person_start);

  if v_type = 'staff' and v_pname is null then raise exception 'Enter the assigned person name'; end if;
  if v_type = 'staff' and coalesce(nullif(trim(p->>'staff_ref'),''), v_pphone, d.staff_ref) is null then raise exception 'Enter the staff ID or phone number'; end if;
  if v_type = 'staff' and v_status in ('delivered','installed') then raise exception 'Staff go from dispatched to active (on duty)'; end if;
  if v_type = 'equipment' and v_status in ('delivered','installed','active')
     and coalesce(nullif(trim(p->>'equipment_serial'),''), d.equipment_serial) is null then
    raise exception 'Enter the equipment serial number';
  end if;

  if v_id is null then
    v_id := gen_random_uuid();
    perform set_config('app.provider_job', v_id::text, true);
    insert into partner_deployments (
      id, workspace_id, case_id, referral_id, case_item_id, resource_type, staff_name, staff_ref, shift,
      assigned_person_name, assigned_person_phone, assigned_person_role, assigned_person_start,
      equipment_model, equipment_serial, status, dispatched_at, delivered_at, installed_at, active_from, note, created_by
    ) values (
      v_id, r.workspace_id, r.case_id, p_referral, v_item, v_type, v_pname,
      coalesce(nullif(trim(p->>'staff_ref'),''), v_pphone),
      nullif(p->>'shift',''),
      v_pname, v_pphone, v_prole, v_pstart,
      nullif(trim(p->>'equipment_model'),''), nullif(trim(p->>'equipment_serial'),''), v_status, v_at,
      case when v_status in ('delivered','installed','active') and v_type = 'equipment' then v_at end,
      case when v_status in ('installed','active') and v_type = 'equipment' then v_at end,
      case when v_status = 'active' then v_at end, nullif(trim(p->>'note'),''), app_uid()
    ) returning * into d;
  else
    perform set_config('app.provider_job', d.id::text, true);
    update partner_deployments set status = v_status, case_item_id = v_item,
      staff_name = coalesce(v_pname, staff_name),
      staff_ref = coalesce(nullif(trim(p->>'staff_ref'),''), v_pphone, staff_ref),
      shift = coalesce(nullif(p->>'shift',''), shift),
      assigned_person_name = v_pname,
      assigned_person_phone = v_pphone,
      assigned_person_role = v_prole,
      assigned_person_start = v_pstart,
      equipment_model = coalesce(nullif(trim(p->>'equipment_model'),''), equipment_model),
      equipment_serial = coalesce(nullif(trim(p->>'equipment_serial'),''), equipment_serial),
      delivered_at = case when v_status in ('delivered','installed','active') and resource_type = 'equipment' then coalesce(delivered_at, v_at) else delivered_at end,
      installed_at = case when v_status in ('installed','active') and resource_type = 'equipment' then coalesce(installed_at, v_at) else installed_at end,
      active_from  = case when v_status = 'active' then coalesce(active_from, v_at) else active_from end,
      ended_at     = case when v_status in ('returned','cancelled') then v_at else ended_at end,
      note = coalesce(nullif(trim(p->>'note'),''), note), updated_at = now()
    where id = d.id returning * into d;
  end if;

  v_label := pv.name || ': ' || case v_type when 'staff' then coalesce(d.assigned_person_name, d.staff_name, 'staff') || coalesce(' (' || nullif(d.assigned_person_role,'') || ')', '')
      else coalesce(d.equipment_model, 'equipment') || coalesce(' · serial ' || d.equipment_serial, '') end
    || ' ' || case v_status when 'active' then case v_type when 'staff' then 'on duty' else 'in use' end else v_status end;
  perform log_interaction(r.case_id, 'system', 'internal', v_label, nullif(trim(p->>'note'),''), null,
    jsonb_build_object('referral_id', p_referral, 'deployment_id', d.id, 'status', v_status));

  if v_status in ('dispatched','delivered') and r.status in ('accepted','scheduled') then
    perform update_referral(p_referral, 'dispatched', null, null);
  elsif v_status in ('installed','active') and r.status in ('accepted','scheduled','dispatched') then
    perform update_referral(p_referral, 'in_progress', null, null);
  end if;
  return to_jsonb(d);
end $function$;

-- margin_report(date,date,uuid,uuid,text)
CREATE OR REPLACE FUNCTION public.margin_report(p_from date, p_to date, p_provider uuid DEFAULT NULL::uuid, p_service uuid DEFAULT NULL::uuid, p_case text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_ws uuid := me_ws(); v_tz text; v jsonb;
begin
  if not has_role('supervisor','investigator') then raise exception 'Not allowed for your role'; end if;
  if p_from is null or p_to is null or p_to < p_from then raise exception 'Choose a valid period'; end if;
  if p_to - p_from > 400 then raise exception 'Choose a period of at most 400 days'; end if;
  select timezone into v_tz from workspaces where id = v_ws;
  with bk as (
    select c.id, c.case_no, c.stage, c.booking_confirmed_at, (c.service_completed_at is not null) completed
    from cases c
    where c.workspace_id = v_ws and c.booking_confirmed_at is not null and c.stage <> 'cancelled'
      and (c.booking_confirmed_at at time zone v_tz)::date between p_from and p_to
      and (p_case is null or trim(p_case) = '' or c.case_no ilike '%' || trim(p_case) || '%')
      and can_see_case(c.id)),
  ln as (
    select bk.*, l.* from bk cross join lateral margin_lines(bk.id) l
    where l.included and (p_provider is null or l.provider_id = p_provider) and (p_service is null or l.service_id = p_service)),
  per as (
    select id, case_no, stage, booking_confirmed_at, completed, count(*) lines,
      sum(net_selling) net, count(*) filter (where cost_status <> 'ok') open_lines,
      bool_and(cost_status = 'not_captured') legacy,
      sum(buying_total) filter (where cost_status = 'ok') kb, sum(net_selling) filter (where cost_status = 'ok') kn,
      sum(margin) filter (where cost_status = 'ok') km
    from ln group by id, case_no, stage, booking_confirmed_at, completed),
  grp as (select * from per),
  agg as (
    select jsonb_build_object(
      'bookings', count(*), 'lines', coalesce(sum(lines), 0), 'net_selling', coalesce(sum(net), 0),
      'complete', jsonb_build_object('bookings', count(*) filter (where open_lines = 0),
        'net_selling', coalesce(sum(net) filter (where open_lines = 0), 0), 'buying', coalesce(sum(kb) filter (where open_lines = 0), 0),
        'margin', coalesce(sum(km) filter (where open_lines = 0), 0),
        'margin_pct', case when coalesce(sum(net) filter (where open_lines = 0), 0) <> 0
                           then round(sum(km) filter (where open_lines = 0) * 100 / sum(net) filter (where open_lines = 0), 2) end),
      'incomplete', jsonb_build_object('bookings', count(*) filter (where open_lines > 0 and not legacy),
        'net_selling', coalesce(sum(net) filter (where open_lines > 0 and not legacy), 0),
        'known_net', coalesce(sum(kn) filter (where open_lines > 0 and not legacy), 0),
        'known_buying', coalesce(sum(kb) filter (where open_lines > 0 and not legacy), 0),
        'known_margin', coalesce(sum(km) filter (where open_lines > 0 and not legacy), 0)),
      'not_captured', jsonb_build_object('bookings', count(*) filter (where legacy), 'net_selling', coalesce(sum(net) filter (where legacy), 0))) t
    from grp)
  select jsonb_build_object(
    'from', p_from, 'to', p_to,
    'basis', 'Bookings confirmed in the period (date of booking confirmation, IST). Cancelled bookings are left out. Projected = service not completed yet; completed = service completion recorded. Gross margin = net selling value after discount minus buying cost, before collections and refunds.',
    'totals', (select t from agg),
    'projected', (select jsonb_build_object('bookings', count(*), 'net_selling', coalesce(sum(net), 0), 'complete_bookings', count(*) filter (where open_lines = 0),
        'complete_net', coalesce(sum(net) filter (where open_lines = 0), 0), 'buying', coalesce(sum(kb) filter (where open_lines = 0), 0),
        'margin', coalesce(sum(km) filter (where open_lines = 0), 0),
        'margin_pct', case when coalesce(sum(net) filter (where open_lines = 0), 0) <> 0 then round(sum(km) filter (where open_lines = 0) * 100 / sum(net) filter (where open_lines = 0), 2) end)
      from per where not completed),
    'completed', (select jsonb_build_object('bookings', count(*), 'net_selling', coalesce(sum(net), 0), 'complete_bookings', count(*) filter (where open_lines = 0),
        'complete_net', coalesce(sum(net) filter (where open_lines = 0), 0), 'buying', coalesce(sum(kb) filter (where open_lines = 0), 0),
        'margin', coalesce(sum(km) filter (where open_lines = 0), 0),
        'margin_pct', case when coalesce(sum(net) filter (where open_lines = 0), 0) <> 0 then round(sum(km) filter (where open_lines = 0) * 100 / sum(net) filter (where open_lines = 0), 2) end)
      from per where completed),
    'by_provider', (select coalesce(jsonb_agg(x order by x->>'name'), '[]'::jsonb) from (
        select jsonb_build_object('provider_id', provider_id, 'code', coalesce(provider_code, '-'), 'name', coalesce(provider_name, 'Provider not chosen'),
          'lines', count(*), 'net_selling', sum(net_selling), 'costed_net', coalesce(sum(net_selling) filter (where cost_status = 'ok'), 0),
          'buying', coalesce(sum(buying_total) filter (where cost_status = 'ok'), 0), 'margin', coalesce(sum(margin) filter (where cost_status = 'ok'), 0),
          'margin_pct', case when coalesce(sum(net_selling) filter (where cost_status = 'ok'), 0) <> 0
                             then round(sum(margin) filter (where cost_status = 'ok') * 100 / sum(net_selling) filter (where cost_status = 'ok'), 2) end,
          'lines_without_cost', count(*) filter (where cost_status <> 'ok')) x
        from ln group by provider_id, provider_code, provider_name) g),
    'by_service', (select coalesce(jsonb_agg(x order by x->>'code'), '[]'::jsonb) from (
        select jsonb_build_object('service_id', service_id, 'code', service_code, 'name', service_name, 'unit', unit,
          'lines', count(*), 'qty', sum(qty), 'net_selling', sum(net_selling), 'costed_net', coalesce(sum(net_selling) filter (where cost_status = 'ok'), 0),
          'buying', coalesce(sum(buying_total) filter (where cost_status = 'ok'), 0), 'margin', coalesce(sum(margin) filter (where cost_status = 'ok'), 0),
          'margin_pct', case when coalesce(sum(net_selling) filter (where cost_status = 'ok'), 0) <> 0
                             then round(sum(margin) filter (where cost_status = 'ok') * 100 / sum(net_selling) filter (where cost_status = 'ok'), 2) end,
          'lines_without_cost', count(*) filter (where cost_status <> 'ok')) x
        from ln group by service_id, service_code, service_name, unit) g),
    'bookings', (select coalesce(jsonb_agg(jsonb_build_object('case_id', id, 'case_no', case_no, 'stage', stage, 'booked_at', booking_confirmed_at,
          'completed', completed, 'lines', lines, 'net_selling', net, 'lines_without_cost', open_lines,
          'status', case when legacy then 'not_captured' when open_lines = 0 then 'complete' else 'incomplete' end,
          'buying', case when open_lines = 0 then kb end, 'margin', case when open_lines = 0 then km end,
          'margin_pct', case when open_lines = 0 and net <> 0 then round(km * 100 / net, 2) end,
          'known_buying', case when open_lines > 0 and not legacy then coalesce(kb, 0) end) order by booking_confirmed_at desc), '[]'::jsonb)
        from (select * from per order by booking_confirmed_at desc limit 1000) b))
  into v;
  return v;
end $function$;

-- my_live_calls()
CREATE OR REPLACE FUNCTION public.my_live_calls()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_uid uuid := app_uid();
  v_ws uuid;
  v_role text;
  v_rows jsonb;
begin
  select workspace_id, role::text into v_ws, v_role from profiles where id = v_uid and active;
  if v_ws is null or v_role not in ('agent','telecaller','investigator','supervisor','administrator','medical_desk','admin') then
    raise exception 'Not allowed for your role' using errcode = '42501';
  end if;

  with live as (
    (select cl.* from calls cl
     where cl.workspace_id = v_ws and cl.agent_id = v_uid and cl.ended_at is null
       and cl.status in ('ringing','answered') and cl.started_at >= now() - interval '2 hours'
     order by cl.started_at desc limit 10)
    union all
    (select cl.* from calls cl
     where cl.workspace_id = v_ws and cl.agent_id is null and cl.ended_at is null
       and cl.direction = 'inbound' and cl.status = 'ringing' and cl.started_at >= now() - interval '10 minutes'
       and v_role in ('agent','telecaller','investigator','supervisor','administrator','admin')
     order by cl.started_at desc limit 10)
  )
  select coalesce(jsonb_agg(
    jsonb_build_object('id', cl.id, 'direction', cl.direction, 'status', cl.status,
      'agent_id', cl.agent_id, 'started_at', cl.started_at, 'answered_at', cl.answered_at, 'ended_at', cl.ended_at,
      'line_label', coalesce(w.settings->'did_labels'->>cl.did_number, 'Main line'), 'restricted', v_role = 'admin')
    || case when v_role = 'admin' then '{}'::jsonb else
      jsonb_build_object('session_id', cl.session_id, 'did_number', cl.did_number,
        'customer_number', case when v_role in ('agent','telecaller') then mask_mobile(cl.customer_number) else cl.customer_number end,
        'patient_id', p.id, 'patient_name', p.full_name, 'case_id', c.id, 'case_no', c.case_no, 'department', cl.department,
        'ring_seconds', cl.ring_seconds, 'click_to_call_ref', cl.click_to_call_ref)
    end order by cl.started_at desc, cl.id), '[]'::jsonb) into v_rows
  from live cl
  join workspaces w on w.id = cl.workspace_id
  left join patients p on p.id = cl.patient_id and p.workspace_id = v_ws and v_role <> 'admin'
  left join cases c on c.id = cl.case_id and c.workspace_id = v_ws and v_role <> 'admin';
  return v_rows;
end $function$;

-- override_payment_guard(uuid,text)
CREATE OR REPLACE FUNCTION public.override_payment_guard(p_case uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c record;
  v_user uuid := app_uid();
begin
  if not has_role('supervisor', 'investigator') then
    raise exception 'Only supervisors and investigators can override payment requirements';
  end if;

  if p_reason is null or trim(p_reason) = '' then
    raise exception 'Override reason is required';
  end if;

  select * into c from cases where id = p_case for update;
  if not found then
    raise exception 'Case not found';
  end if;

  -- Investigator may only override their own case
  if has_role('investigator') and not has_role('supervisor') then
    if c.investigator_id is distinct from v_user then
      raise exception 'Investigator can only override payment on their own cases';
    end if;
  end if;

  perform rpc_on();
  update cases
  set payment_override_at = now(),
      payment_override_by = v_user,
      payment_override_reason = trim(p_reason)
  where id = p_case;

  perform log_interaction(p_case, 'payment', 'internal',
    'Payment requirement overridden: ' || trim(p_reason), null);

  return jsonb_build_object('ok', true, 'case_id', p_case, 'overridden_at', now());
end $function$;

-- patient_followup_claim(uuid)
CREATE OR REPLACE FUNCTION public.patient_followup_claim(p_case_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_case record;
  p record;
  v_cb_id uuid;
  v_tpl_id uuid;
  v_text text;
  v_coord_id uuid;
begin
  if not (is_service() or is_ops()) then raise exception 'Not allowed'; end if;

  select * into v_case
  from cases
  where (p_case_id is null or id = p_case_id)
    and patient_followup_status = 'pending'
    and (p_case_id is not null or patient_followup_due_at <= now())
    and stage <> 'cancelled'
  order by patient_followup_due_at asc
  limit 1
  for update skip locked;

  if not found then return null; end if;

  select * into p from patients where id = v_case.patient_id;

  v_coord_id := coalesce(v_case.investigator_id, v_case.owner_id);

  -- 1. Create investigator callback task
  insert into callbacks (
    workspace_id,
    number,
    patient_id,
    reason,
    due_at,
    status,
    assigned_to,
    notes
  ) values (
    v_case.workspace_id,
    coalesce(v_case.caller_mobile, p.mobile),
    v_case.patient_id,
    'followup',
    now(),
    'pending',
    v_coord_id,
    '3-day post-service patient follow-up for Case ' || v_case.case_no || ' (' || coalesce(p.full_name, 'Patient') || ') · Check recovery and doctor OPD status'
  ) returning id into v_cb_id;

  -- 2. Render approved template T-11
  select id into v_tpl_id from templates
  where workspace_id = v_case.workspace_id and code = 'T-11' and status = 'approved'
  order by version desc limit 1;

  if v_tpl_id is not null then
    v_text := render_template(v_tpl_id, v_case.id);
  else
    v_text := 'Namaste ' || coalesce(v_case.caller_name, p.full_name, 'Patient') || ', we hope ' || coalesce(p.full_name, 'the patient') || ' is recovering well following your recent Hinduja Home Care service (Case Ref: ' || v_case.case_no || '). Our Homecare Patient Investigator will connect with you today to check on patient recovery and doctor OPD visits. For assistance call ' || coalesce((select support_number from workspaces where id = v_case.workspace_id), 'Hinduja Home Care') || '.';
  end if;

  -- 3. Log timeline interaction
  insert into interactions (
    workspace_id,
    case_id,
    patient_id,
    channel,
    direction,
    actor_id,
    actor_label,
    summary,
    body,
    template_id
  ) values (
    v_case.workspace_id,
    v_case.id,
    v_case.patient_id,
    'system',
    'internal',
    v_coord_id,
    'Follow-up Automation',
    'Post-service follow-up triggered · Investigator callback assigned',
    v_text,
    v_tpl_id
  );

  -- 4. Update case status
  update cases set
    patient_followup_status = 'triggered',
    patient_followup_sent_at = now(),
    patient_followup_callback_id = v_cb_id
  where id = v_case.id;

  -- 5. Return payload for Worker outbound message dispatch
  return jsonb_build_object(
    'case_id', v_case.id,
    'case_no', v_case.case_no,
    'patient_id', v_case.patient_id,
    'patient_name', p.full_name,
    'caller_name', coalesce(v_case.caller_name, p.full_name),
    'mobile', coalesce(v_case.caller_mobile, p.mobile),
    'email', p.email,
    'callback_id', v_cb_id,
    'message_text', v_text,
    'workspace_id', v_case.workspace_id,
    'template_id', v_tpl_id
  );
end $function$;

-- provider_mark_reached(uuid,timestamp with time zone,text)
CREATE OR REPLACE FUNCTION public.provider_mark_reached(p_deployment uuid, p_reached_at timestamp with time zone DEFAULT now(), p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  d partner_deployments;
  c cases;
  r case_referrals;
  pv providers;
  v_at timestamptz := coalesce(p_reached_at, now());
  v_who text;
begin
  select * into d from partner_deployments where id = p_deployment and workspace_id = me_ws() for update;
  if not found then raise exception 'Deployment not found'; end if;
  select * into r from case_referrals where id = d.referral_id;
  select * into c from cases where id = d.case_id;
  select * into pv from providers where id = r.provider_id;

  if not (
    (has_role('provider') and r.provider_id = me_provider())
    or (has_role('investigator') and can_see_case(c.id))
    or has_role('supervisor')
  ) then
    raise exception 'Not allowed for your role';
  end if;

  perform set_config('app.provider_job', d.id::text, true);
  update partner_deployments set
    reached_patient_at = v_at,
    arrived_at = coalesce(arrived_at, v_at),
    updated_at = now()
  where id = d.id returning * into d;

  v_who := coalesce(nullif(trim(d.assigned_person_name),''), nullif(trim(d.staff_name),''), pv.name);
  perform log_interaction(c.id, 'system', 'internal',
    'Provider marked reached patient: ' || v_who || ' at ' || to_char(v_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI'),
    nullif(trim(p_note), ''), null,
    jsonb_build_object('deployment_id', d.id, 'reached_patient_at', v_at));

  if c.owner_id is not null then
    perform notify_user(c.owner_id, 'Staff reached patient · ' || c.case_no,
      v_who || ' reached patient', '/cases/' || c.id, 'info');
  end if;
  if c.investigator_id is not null and c.investigator_id is distinct from c.owner_id then
    perform notify_user(c.investigator_id, 'Staff reached patient · ' || c.case_no,
      v_who || ' reached patient', '/cases/' || c.id, 'info');
  end if;

  return jsonb_build_object('ok', true, 'deployment_id', d.id, 'reached_patient_at', d.reached_patient_at);
end $function$;

-- provider_portal(uuid)
CREATE OR REPLACE FUNCTION public.provider_portal(p_referral uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v jsonb;
begin
 if not has_role('provider','field_staff','supervisor','investigator','agent','client_manager','client_clinical','medical_desk') then raise exception 'Not allowed for your role'; end if;
 if p_referral is not null and not provider_portal_visible(p_referral) then raise exception 'Lead not found'; end if;
 with refs as (
  select r.*, c.case_no,c.patient_id,c.address,c.pincode,c.stage,c.signoff_at,c.care_type,c.investigator_id,pv.active provider_active,pv.name provider_name
  from case_referrals r join cases c on c.id=r.case_id join providers pv on pv.id=r.provider_id
  where r.workspace_id=me_ws() and provider_portal_visible(r.id) and (p_referral is null or r.id=p_referral)
  order by r.updated_at desc,r.id limit 100
 ), jobs as (
  select d.*,i.service_name,i.unit,pr.full_name assigned_name,r.case_no,r.provider_name,r.provider_id,pt.full_name patient_name,r.address,r.pincode,
    (not r.provider_active or r.stage in ('closed','cancelled') or r.status in ('declined','cancelled') or i.excluded or (r.care_type='post_discharge' and r.signoff_at is null)) on_hold,
    provider_portal_manage(r.id) can_manage
  from refs r join partner_deployments d on d.referral_id=r.id
   join case_items i on i.id=d.case_item_id join patients pt on pt.id=r.patient_id
   left join profiles pr on pr.id=d.assigned_staff_id
  where d.portal_managed and (not has_role('field_staff') or d.assigned_staff_id=app_uid())
 )
 select jsonb_build_object(
 'leads',coalesce((select jsonb_agg(jsonb_build_object('id',r.id,'case_id',r.case_id,'case_no',r.case_no,
  'provider_name',r.provider_name,'provider_id',r.provider_id,'status',r.status,'scheduled_at',r.scheduled_at,
  'patient_name',pt.full_name,'can_manage',provider_portal_manage(r.id),
  'on_hold',not r.provider_active or r.stage in ('closed','cancelled') or r.status in ('declined','cancelled') or (r.care_type='post_discharge' and r.signoff_at is null),
  'required',(select coalesce(sum(i.qty),0) from case_items i where i.case_id=r.case_id and not i.excluded and (i.vendor_id = r.provider_id or (i.vendor_id is null and i.category=any(r.categories)))),
  'completed',(select count(*) from partner_deployments d where d.referral_id=r.id and d.portal_managed and not d.issue_open and (d.status='returned' or (d.status='completed' and not d.return_required))),
  'items',case when has_role('field_staff') then '[]'::jsonb else
    (select coalesce(jsonb_agg(jsonb_build_object('id',i.id,'name',i.service_name,'qty',i.qty,'unit',coalesce(i.unit,s.unit),'category',i.category,
      'planned',(select count(*) from partner_deployments d where d.referral_id=r.id and d.case_item_id=i.id and d.portal_managed and d.status<>'cancelled')) order by i.created_at),
      '[]'::jsonb) from case_items i join services s on s.id=i.service_id where i.case_id=r.case_id and not i.excluded and (i.vendor_id = r.provider_id or (i.vendor_id is null and i.category=any(r.categories)))) end)
   order by r.updated_at desc) from refs r join patients pt on pt.id=r.patient_id),'[]'::jsonb),
 'jobs',coalesce((select jsonb_agg(to_jsonb(j) order by j.scheduled_at,j.id) from (select * from jobs order by scheduled_at,id limit 500) j),'[]'::jsonb),
 'staff',case when has_role('field_staff') then '[]'::jsonb else coalesce((select jsonb_agg(jsonb_build_object('id',p.id,'name',p.full_name,'provider_id',p.provider_id) order by p.full_name)
  from profiles p where p.workspace_id=me_ws() and p.active and p.role='field_staff' and exists(select 1 from refs r where r.provider_id=p.provider_id and provider_portal_manage(r.id))),'[]'::jsonb) end,
 'events',coalesce((select jsonb_agg(to_jsonb(e) order by e.occurred_at desc,e.id desc) from
    (select ev.id,ev.deployment_id,ev.action,ev.from_status,ev.to_status,ev.note,ev.occurred_at,p.full_name actor_name
       from provider_fulfilment_events ev join jobs j on j.id=ev.deployment_id join profiles p on p.id=ev.actor_id
       order by ev.occurred_at desc,ev.id desc limit 200) e),'[]'::jsonb),
 'job_count',(select count(*) from jobs),'lead_limit',100) into v;
 return v;
end $function$;

-- provider_portal_manage(uuid)
CREATE OR REPLACE FUNCTION public.provider_portal_manage(p_referral uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
 select exists(select 1 from case_referrals r join providers pv on pv.id=r.provider_id
   where r.id=p_referral and r.workspace_id=me_ws() and pv.workspace_id=me_ws() and pv.code<>'SM' and (pv.active or has_role('supervisor'))
   and (has_role('supervisor') or (has_role('investigator') and can_see_case(r.case_id))
        or (has_role('provider') and r.provider_id=me_provider())))
$function$;

-- provider_portal_visible(uuid)
CREATE OR REPLACE FUNCTION public.provider_portal_visible(p_referral uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
 select exists(select 1 from case_referrals r join providers pv on pv.id=r.provider_id
 where r.id=p_referral and r.workspace_id=me_ws() and pv.workspace_id=me_ws() and pv.code<>'SM'
 and (has_role('supervisor','client_manager','client_clinical','medical_desk')
   or (has_role('investigator','agent') and can_see_case(r.case_id))
   or (has_role('provider') and r.provider_id=me_provider())
   or (has_role('field_staff') and exists(select 1 from partner_deployments d join profiles pr on pr.id=app_uid()
      where d.referral_id=r.id and d.portal_managed and d.assigned_staff_id=app_uid()
        and pr.active and pr.provider_id=r.provider_id and pr.workspace_id=r.workspace_id))))
$function$;

-- reassign_staff(uuid,uuid,uuid,text,timestamp with time zone,text,text)
CREATE OR REPLACE FUNCTION public.reassign_staff(p_case uuid, p_assignment uuid, p_staff uuid, p_reason text, p_eta timestamp with time zone DEFAULT NULL::timestamp with time zone, p_note text DEFAULT NULL::text, p_override_reason text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c record;
  s record;
  v_old record;
  v_assignment_id uuid;
  v_clash record;
  v_window_start timestamptz;
  v_window_end timestamptz;
  v_reason_label text;
begin
  if not has_role('investigator','supervisor') then
    raise exception 'Only investigators assign field staff';
  end if;

  if coalesce(trim(p_reason), '') = '' then
    raise exception 'Reassignment reason is mandatory';
  end if;

  if p_reason = 'other' and coalesce(trim(p_note), '') = '' then
    raise exception 'Please specify a note for other reason';
  end if;

  select * into c from cases where id = p_case for update;
  if not found then raise exception 'Case not found'; end if;

  select * into v_old from assignments
  where id = p_assignment and case_id = p_case
  for update;
  if not found then raise exception 'Assignment not found'; end if;

  if v_old.status in ('cancelled', 'reassigned', 'completed') then
    raise exception 'Assignment is already %', v_old.status;
  end if;

  if v_old.staff_id = p_staff then
    raise exception 'Cannot reassign to the same staff member';
  end if;

  select * into s from profiles where id = p_staff
    and role::text in ('field_staff', 'phlebotomist', 'nurse', 'physiotherapist', 'icu_nurse', 'eldercare_attendant', 'delivery_executive', 'doctor');
  if not found then raise exception 'Not a field staff member'; end if;

  if not s.active then raise exception 'Staff % is inactive', s.full_name; end if;

  -- Skill check for new staff
  if v_old.task <> 'visit' then
    if not (
      s.role::text = 'field_staff' or
      (v_old.task = any(coalesce(s.skills, '{}'::text[]))) or
      (v_old.task = 'phlebotomy' and s.role::text = 'phlebotomist') or
      (v_old.task = 'nursing' and s.role::text in ('nurse', 'icu_nurse')) or
      (v_old.task = 'physio' and s.role::text = 'physiotherapist') or
      (v_old.task = 'icu_care' and s.role::text = 'icu_nurse') or
      (v_old.task = 'eldercare' and s.role::text = 'eldercare_attendant') or
      (v_old.task in ('delivery', 'pickup') and s.role::text = 'delivery_executive') or
      (v_old.task = 'doctor_visit' and s.role::text = 'doctor')
    ) then
      raise exception 'Staff % does not have skill for task %', s.full_name, v_old.task;
    end if;
  end if;

  -- Schedule clash check
  v_window_start := coalesce(p_eta, v_old.eta, c.booked_slot, now()) - interval '45 minutes';
  v_window_end   := coalesce(p_eta, v_old.eta, c.booked_slot, now()) + interval '45 minutes';

  select a.id, oc.case_no as other_case_no,
    case when a.eta between v_window_start and v_window_end then a.eta else oc.booked_slot end as clash_at
  into v_clash
  from assignments a
  join cases oc on oc.id = a.case_id
  where a.staff_id = p_staff
    and a.case_id <> p_case
    and a.status in ('assigned', 'en_route', 'started', 'checked_in', 'reached')
    and (
      (a.eta is not null and a.eta between v_window_start and v_window_end)
      or (oc.booked_slot is not null and oc.booked_slot between v_window_start and v_window_end)
    )
  limit 1;

  if found then
    if not has_role('supervisor') or coalesce(trim(p_override_reason), '') = '' then
      raise exception 'Staff clash: % already has an active visit for % at % (SLA overlap). Supervisor override with reason required.',
        s.full_name, v_clash.other_case_no, to_char(v_clash.clash_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI')
        using errcode = 'P0001';
    end if;
  end if;

  -- Mark old assignment reassigned
  update assignments set
    status = 'reassigned',
    reassign_reason = p_reason,
    reassign_note = p_note
  where id = v_old.id;

  -- Insert new assignment
  insert into assignments(
    workspace_id, case_id, staff_id, task, assigned_by, eta,
    window_start, window_end, backup_for, role, status, override_reason,
    tests_list, fasting_required, tube_count
  )
  values (
    c.workspace_id, p_case, p_staff, v_old.task, app_uid(), coalesce(p_eta, v_old.eta),
    v_old.window_start, v_old.window_end, v_old.backup_for, 'primary', 'assigned', p_override_reason,
    v_old.tests_list, v_old.fasting_required, v_old.tube_count
  )
  returning id into v_assignment_id;

  v_reason_label := case p_reason
    when 'staff_unavailable' then 'Staff unavailable'
    when 'patient_request' then 'Patient request'
    when 'no_show' then 'No-show'
    else coalesce(p_note, 'Other')
  end;

  -- Case timeline & audit log
  perform log_interaction(p_case, 'field', 'internal',
    'Reassigned ' || v_old.task || ' from ' || (select full_name from profiles where id = v_old.staff_id) ||
    ' to ' || s.full_name || ' · Reason: ' || v_reason_label ||
    case when p_note is not null and p_reason <> 'other' then ' (' || p_note || ')' else '' end ||
    case when p_override_reason is not null then ' · Supervisor override: ' || p_override_reason else '' end, null);

  -- Notify previous staff
  insert into notifications(workspace_id, user_id, kind, title, body, link)
  values (
    c.workspace_id, v_old.staff_id, 'field_assignment',
    'Visit reassigned · ' || c.case_no,
    'Your ' || v_old.task || ' assignment for ' || c.case_no || ' has been reassigned (' || v_reason_label || ').',
    '/my-visits'
  );

  -- Notify new staff
  insert into notifications(workspace_id, user_id, kind, title, body, link)
  values (
    c.workspace_id, p_staff, 'field_assignment',
    'New ' || v_old.task || ' assignment · ' || c.case_no,
    'You have been reassigned to ' || c.case_no || coalesce(' · ETA ' || to_char(coalesce(p_eta, v_old.eta) at time zone 'Asia/Kolkata','HH24:MI'), ''),
    '/my-visits'
  );

  return v_assignment_id;
end $function$;

-- reconcile_payment(uuid,boolean,text)
CREATE OR REPLACE FUNCTION public.reconcile_payment(p_payment uuid, p_ok boolean, p_exception text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare p record;
begin
  if not (has_role('supervisor','investigator') or is_service()) then raise exception 'Not allowed'; end if;
  update payments set reconciled = p_ok, reconciled_at = case when p_ok then now() end, reconciled_by = app_uid(),
    settled_at = coalesce(settled_at, case when p_ok then now() end), exception = case when p_ok then null else p_exception end
  where id = p_payment returning * into p;
  perform refresh_payment_status(p.case_id);
  perform log_interaction(p.case_id, 'payment', 'internal', case when p_ok then 'Payment reconciled' else 'Reconciliation exception: ' || coalesce(p_exception,'') end, null);
end $function$;

-- record_payment(uuid,numeric,text,text,text)
CREATE OR REPLACE FUNCTION public.record_payment(p_case uuid, p_amount numeric, p_mode text, p_txn text, p_account text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c record;
  v uuid;
  v_rcpt text;
  v_uid uuid := app_uid();
begin
  if not (is_ops() or has_role('field_staff', 'accounts') or is_service()) then
    raise exception 'Not allowed';
  end if;
  if p_account is null or p_account not in ('HHC_HINDUJA', 'HHC_SECONDMEDIC') then
    raise exception 'Choose a valid bank account';
  end if;
  select * into c from cases where id = p_case;
  if not found then raise exception 'Case not found'; end if;

  if has_role('agent') and not has_role('investigator', 'supervisor') and not is_service() then
    if c.owner_id is distinct from v_uid then
      raise exception 'Only the owning agent or investigator can record payment';
    end if;
  end if;

  if p_mode = 'cash' and not coalesce((select (settings->>'allow_cash')::boolean from workspaces where id = c.workspace_id), false) then
    raise exception 'Cash collection is not enabled for this workspace';
  end if;
  v_rcpt := 'RCPT-' || replace(c.case_no, '-', '') || '-' || (select count(*) + 1 from payments where case_id = p_case);
  insert into payments(workspace_id, case_id, amount, mode, txn_ref, receipt_no, collected_by, destination_account)
  values (c.workspace_id, p_case, p_amount, p_mode, p_txn, v_rcpt, v_uid, p_account) returning id into v;
  perform refresh_payment_status(p_case);
  perform log_interaction(p_case, 'payment', 'internal', 'Payment ₹' || p_amount || ' via ' || upper(p_mode) || ' · receipt ' || v_rcpt, null, coalesce('Txn ' || p_txn, 'Receipt'));
  return v;
end $function$;

-- record_quote_response(uuid,text,text,text)
CREATE OR REPLACE FUNCTION public.record_quote_response(p_case uuid, p_response text, p_reason text DEFAULT NULL::text, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c cases;
  p patients;
  v_uid uuid := app_uid();
  v_signoff jsonb;
  v_signed_by text;
  v_new_count int;
  v_limit int;
  v_gap int;
  v_assignee uuid;
  v_num text;
  v_elig timestamptz;
  v_cb uuid;
begin
  if not (has_role('agent', 'investigator') or is_service()) then
    raise exception 'Only the owning agent or case investigator can record customer quote response';
  end if;

  if p_response not in ('accepted', 'declined') then
    raise exception 'Response must be accepted or declined';
  end if;

  select * into c from cases where id = p_case for update;
  if not found or not (is_service() or can_see_case(p_case)) then
    raise exception 'Case not found';
  end if;

  if c.investigator_rounds > 1 and c.requirements_reviewed_at is null then
    raise exception 'Waiting for investigator review';
  end if;

  if not is_service() then
    if has_role('investigator') and not (c.investigator_id = v_uid or c.owner_id = v_uid) then
      raise exception 'Only the owning agent or case investigator can record customer quote response';
    elsif has_role('agent') and not has_role('investigator') and c.owner_id is distinct from v_uid then
      raise exception 'Only the owning agent or case investigator can record customer quote response';
    end if;
  end if;

  if c.stage <> 'pricing' then
    raise exception 'Case must be in Pricing to record quote response (currently %)', c.stage;
  end if;

  select * into p from patients where id = c.patient_id;

  if p_response = 'accepted' then
    if c.quote_status not in ('approved', 'sent') then
      raise exception 'Quote is %; approval needed before customer can accept', c.quote_status;
    end if;
    if coalesce(trim(c.address), '') = '' or coalesce(trim(c.pincode), '') = '' then
      raise exception 'Address and pincode are required before customer acceptance';
    end if;
    if c.total <= 0 or not exists (select 1 from case_items where case_id = p_case and not excluded) then
      raise exception 'Add services from the rate card before customer acceptance';
    end if;
    if exists (select 1 from vendor_offers where workspace_id = c.workspace_id and status = 'active') then
      if exists (select 1 from case_items where case_id = p_case and not excluded and vendor_id is null) then
        raise exception 'Choose a vendor for every service before customer acceptance';
      end if;
    end if;

    perform rpc_on();
    update cases set
      quote_response = 'accepted',
      quote_response_at = now(),
      quote_response_by = v_uid,
      quote_decline_reason = null
    where id = p_case;

    if c.signoff_at is null then
      v_signed_by := coalesce(
        nullif(trim(c.decision_maker_name), ''),
        nullif(trim(c.caller_name), ''),
        nullif(trim(p.full_name), ''),
        'Customer'
      );
      v_signoff := record_signoff(p_case, jsonb_build_object(
        'signed_by', v_signed_by,
        'mode', 'phone',
        'note', coalesce(nullif(trim(p_note), ''), 'Customer accepted quotation')
      ));
    end if;

    update callbacks set
      status = 'done',
      outcome = coalesce(outcome, 'accepted'),
      outcome_note = coalesce(outcome_note, nullif(trim(p_note), '')),
      completed_at = coalesce(completed_at, now()),
      completed_by = coalesce(completed_by, v_uid),
      next_attempt_at = null
    where case_id = p_case and reason = 'persuade' and status in ('pending', 'in_progress', 'reached');

    perform rpc_on();
    update cases set stage = 'booking' where id = p_case;
    insert into case_stage_history(case_id, from_stage, to_stage, changed_by, note)
    values (p_case, 'pricing', 'booking', v_uid, coalesce(nullif(trim(p_note), ''), 'Customer accepted quotation'));
    perform log_interaction(p_case, 'system', 'internal',
      'Customer accepted quotation · moved to Booking', nullif(trim(p_note), ''));
    perform set_config('app.routing', 'on', true);
    perform route_case(p_case);

    return jsonb_build_object(
      'case_id', p_case,
      'quote_response', 'accepted',
      'stage', 'booking',
      'signoff', v_signoff
    );
  end if;

  if coalesce(p_reason, '') not in ('price', 'timing', 'chose_other_provider', 'not_needed', 'no_reply', 'other') then
    raise exception 'Choose a valid decline reason (price, timing, chose_other_provider, not_needed, no_reply, other)';
  end if;

  v_new_count := coalesce(c.persuade_count, 0) + 1;
  v_limit := persuade_attempts_limit(c.workspace_id);
  v_gap := persuade_gap_hours(c.workspace_id);

  perform rpc_on();
  update cases set
    quote_response = 'declined',
    quote_response_at = now(),
    quote_response_by = v_uid,
    quote_decline_reason = p_reason,
    persuade_count = v_new_count
  where id = p_case;

  update callbacks set
    status = 'done',
    outcome = coalesce(outcome, 'still_declined'),
    completed_at = coalesce(completed_at, now()),
    completed_by = coalesce(completed_by, v_uid),
    next_attempt_at = null
  where case_id = p_case and reason = 'persuade' and status in ('pending', 'in_progress', 'reached');

  perform log_interaction(p_case, 'system', 'internal',
    'Customer declined quotation (' || p_reason || ') · attempt ' || v_new_count || ' of ' || v_limit,
    nullif(trim(p_note), ''));

  if v_new_count >= v_limit then
    perform cancel_case(p_case, 'Lost: ' || p_reason);
    return jsonb_build_object(
      'case_id', p_case,
      'quote_response', 'declined',
      'quote_decline_reason', p_reason,
      'persuade_count', v_new_count,
      'stage', 'cancelled',
      'cancel_reason', 'Lost: ' || p_reason
    );
  end if;

  v_assignee := coalesce(c.owner_id, c.intake_agent_id);
  v_num := coalesce(nullif(c.decision_maker_mobile, ''), nullif(c.caller_mobile, ''), p.mobile);
  v_elig := now() + make_interval(hours => v_gap);

  if v_num is not null then
    insert into callbacks(workspace_id, case_id, number, patient_id, reason, due_at, eligible_at, assigned_to, notes)
    values (
      c.workspace_id, p_case, v_num, c.patient_id, 'persuade',
      v_elig + interval '4 hours', v_elig, v_assignee,
      'Persuade · ' || c.case_no || ' · declined (' || p_reason || ') · attempt ' || v_new_count || ' of ' || v_limit
        || coalesce(' · ' || nullif(trim(p_note), ''), '')
    ) returning id into v_cb;
  end if;

  return jsonb_build_object(
    'case_id', p_case,
    'quote_response', 'declined',
    'persuade_count', v_new_count,
    'callback_id', v_cb,
    'stage', c.stage
  );
end $function$;

-- record_validation(uuid,jsonb)
CREATE OR REPLACE FUNCTION public.record_validation(p_case uuid, p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare c record; a record; v_ready text; v_items int := 0; x jsonb; v_type text;
begin
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then raise exception 'Case not found'; end if;
  select * into a from discharge_assessments where case_id = p_case and status = 'scheduled' order by created_at desc limit 1 for update;
  if not (has_role('investigator','supervisor','medical_desk') or (has_role('field_staff') and a.nurse_id = app_uid())) then
    raise exception 'Not allowed for your role';
  end if;
  if c.care_type <> 'post_discharge' then raise exception 'Mark the case as post-discharge first'; end if;
  if c.stage not in ('enquiry','pricing') then raise exception 'Validation is done before the commercials'; end if;
  v_type := coalesce(nullif(p->>'assessment_type',''), a.assessment_type, c.assessment_type, 'hospital_bedside');
  if v_type not in ('hospital_bedside', 'home_visit') then raise exception 'Invalid assessment type %', v_type; end if;
  v_ready := nullif(p->>'readiness','');
  if v_ready is null or v_ready not in ('ready','not_ready','deferred') then raise exception 'Record discharge readiness'; end if;

  if v_type = 'hospital_bedside' and v_ready = 'ready' then
    if not coalesce((p->>'met_doctor')::boolean, false) then
      raise exception 'Meet the treating doctor before confirming discharge readiness';
    end if;
    if not coalesce((p->>'met_ward_staff')::boolean, false) then
      raise exception 'Meet the ward nurse or staff before confirming discharge readiness';
    end if;
    if not coalesce((p->>'met_family')::boolean, false) then
      raise exception 'Meet the family before confirming discharge readiness';
    end if;
  end if;

  if v_type = 'home_visit' and v_ready = 'ready' then
    if not coalesce((p->>'met_family')::boolean, false) then
      raise exception 'Meet the family before confirming discharge readiness';
    end if;
  end if;

  if a.id is null then
    insert into discharge_assessments (workspace_id, case_id, nurse_id, status, scheduled_at, assessment_type, created_by)
    values (c.workspace_id, p_case, app_uid(), 'scheduled', now(), v_type, app_uid()) returning * into a;
  end if;
  update discharge_assessments set status = 'done', visited_at = coalesce(nullif(p->>'visited_at','')::timestamptz, now()),
    assessment_type = v_type,
    met_doctor = coalesce((p->>'met_doctor')::boolean, false), doctor_name = nullif(p->>'doctor_name',''),
    met_ward_staff = coalesce((p->>'met_ward_staff')::boolean, false), met_family = coalesce((p->>'met_family')::boolean, false),
    readiness = v_ready, revised_discharge_on = nullif(p->>'revised_discharge_on','')::date,
    home_setup_notes = nullif(p->>'home_setup_notes',''), clinical_summary = nullif(p->>'clinical_summary',''),
    doctor_recommendations = nullif(p->>'doctor_recommendations',''),
    hospital_building = coalesce(nullif(p->>'hospital_building',''), hospital_building),
    hospital_floor = coalesce(nullif(p->>'hospital_floor',''), hospital_floor),
    hospital_block = coalesce(nullif(p->>'hospital_block',''), hospital_block),
    hospital_ward = coalesce(nullif(p->>'hospital_ward',''), hospital_ward),
    hospital_room = coalesce(nullif(p->>'hospital_room',''), hospital_room),
    hospital_bed = coalesce(nullif(p->>'hospital_bed',''), hospital_bed),
    updated_at = now()
  where id = a.id;

  -- the recommended list replaces the earlier recommended list; items added by hand stay
  if jsonb_typeof(p->'items') = 'array' then
    delete from case_items where case_id = p_case and recommended;
    for x in select * from jsonb_array_elements(p->'items') loop
      if coalesce((x->>'qty')::int, 0) < 1 then raise exception 'Quantity must be greater than or equal to 1'; end if;
      insert into case_items (case_id, service_id, qty, recommended, shift, staff_count, period_days)
      values (
        p_case,
        (x->>'service_id')::uuid,
        coalesce((x->>'qty')::int, 1),
        true,
        nullif(x->>'shift', ''),
        greatest(1, coalesce((x->>'staff_count')::int, 1)),
        (x->>'period_days')::int
      );
      v_items := v_items + 1;
    end loop;
  end if;
  perform rpc_on();
  update cases set validation_status = case when v_ready = 'ready' then 'done' else 'not_ready' end,
    assessment_type = v_type,
    expected_discharge_on = coalesce(nullif(p->>'revised_discharge_on','')::date, expected_discharge_on),
    treating_doctor = coalesce(nullif(p->>'doctor_name',''), treating_doctor),
    hospital_building = coalesce(nullif(p->>'hospital_building',''), hospital_building),
    hospital_floor = coalesce(nullif(p->>'hospital_floor',''), hospital_floor),
    hospital_block = coalesce(nullif(p->>'hospital_block',''), hospital_block),
    hospital_ward = coalesce(nullif(p->>'hospital_ward',''), hospital_ward),
    hospital_room = coalesce(nullif(p->>'hospital_room',''), hospital_room),
    hospital_bed = coalesce(nullif(p->>'hospital_bed',''), hospital_bed)
  where id = p_case;
  if v_ready = 'ready' then
    perform sla_meet('validation', p_case);
    perform sla_start(c.workspace_id, 'signoff', p_case, null, null);
  end if;
  perform log_interaction(p_case, 'field', 'internal',
    (case when v_type = 'home_visit' then 'Home assessment: ' else 'Hospital validation: ' end)
    || case v_ready when 'ready' then 'discharge ready'
       when 'not_ready' then 'not ready for discharge' else 'discharge deferred' end
    || case when v_items > 0 then ' · ' || v_items || ' items recommended' else '' end,
    concat_ws(' · ', case when (p->>'met_doctor')::boolean then 'Doctor met' end,
                    case when (p->>'met_ward_staff')::boolean then 'Ward staff met' end,
                    case when (p->>'met_family')::boolean then 'Family met' end),
    case when v_type = 'home_visit' then 'Home assessment record' else 'Validation record' end);
  return jsonb_build_object('validation_status', case when v_ready = 'ready' then 'done' else 'not_ready' end, 'items', v_items, 'assessment_type', v_type);
end $function$;

-- render_template(uuid,uuid)
CREATE OR REPLACE FUNCTION public.render_template(p_template uuid, p_case uuid)
 RETURNS text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  t record;
  c record;
  p record;
  v text;
  items text;
  v_slot text;
  v_nurse text;
  v_greeting text;
  v_receipt text;
  v_balance numeric;
begin
  select * into t from templates where id = p_template;
  if not found then return null; end if;

  select * into c from cases where id = p_case;
  if not found then return t.body; end if;

  select * into p from patients where id = c.patient_id;

  select string_agg(service_name || ' ₹' || line_total, ', ' order by created_at)
  into items
  from case_items
  where case_id = p_case and not coalesce(excluded, false);

  v_slot := coalesce(
    to_char(c.booked_slot at time zone 'Asia/Kolkata', 'DD Mon, HH12:MI AM'),
    to_char((select scheduled_at from discharge_assessments where case_id = p_case and status in ('scheduled', 'done') order by created_at desc limit 1) at time zone 'Asia/Kolkata', 'DD Mon, HH12:MI AM'),
    to_char(c.preferred_slot at time zone 'Asia/Kolkata', 'DD Mon, HH12:MI AM'),
    ''
  );

  select coalesce(
    (select pr.full_name from discharge_assessments da join profiles pr on pr.id = da.nurse_id where da.case_id = p_case and da.status in ('scheduled', 'done') order by da.created_at desc limit 1),
    (select pr.full_name from profiles pr where pr.id = c.investigator_id),
    (select pr.full_name from profiles pr where pr.id = c.owner_id),
    (select pr.full_name from profiles pr where pr.id = app_uid()),
    'Homecare Patient Investigator'
  ) into v_nurse;

  v_greeting := case
    when extract(hour from now() at time zone 'Asia/Kolkata') < 12 then 'morning'
    when extract(hour from now() at time zone 'Asia/Kolkata') < 17 then 'afternoon'
    else 'evening'
  end;

  select coalesce(
    nullif((select string_agg(receipt_no, ', ' order by collected_at) from payments where case_id = p_case and receipt_no is not null and trim(receipt_no) <> ''), ''),
    '–'
  ) into v_receipt;

  v_balance := greatest(coalesce(c.total, 0) - coalesce(c.amount_collected, 0), 0);

  v := t.body;
  v := replace(v, '{{patient_name}}', coalesce(p.full_name, ''));
  v := replace(v, '{{caller_name}}', coalesce(c.caller_name, p.full_name, ''));
  v := replace(v, '{{case_no}}', coalesce(c.case_no, ''));
  v := replace(v, '{{services}}', coalesce(items, ''));
  v := replace(v, '{{subtotal}}', coalesce(c.subtotal::text, '0'));
  v := replace(v, '{{discount}}', coalesce(c.discount_amount::text, '0'));
  v := replace(v, '{{total}}', coalesce(c.total::text, '0'));
  v := replace(v, '{{slot}}', v_slot);
  v := replace(v, '{{brand}}', coalesce((select brand_name from workspaces where id = c.workspace_id), ''));
  v := replace(v, '{{support_number}}', coalesce((select support_number from workspaces where id = c.workspace_id), ''));
  v := replace(v, '{{balance}}', coalesce(v_balance::text, '0'));
  v := replace(v, '{{amount_collected}}', coalesce(c.amount_collected::text, '0'));
  v := replace(v, '{{receipt_no}}', coalesce(v_receipt, '–'));
  v := replace(v, '{{payment_status}}', coalesce(c.payment_status, 'unpaid'));
  v := replace(v, '{{agent_name}}', coalesce(v_nurse, ''));
  v := replace(v, '{{greeting_time}}', v_greeting);

  return v;
end $function$;

-- renew_service(uuid,uuid[],integer)
CREATE OR REPLACE FUNCTION public.renew_service(p_case uuid, p_items uuid[], p_days integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c cases;
  it case_items;
  vo vendor_offers;
  v_uid uuid := app_uid();
  v_due numeric;
  v_today date;
  v_start date;
  v_offer_id uuid;
  v_new_id uuid;
  v_created uuid[] := array[]::uuid[];
  v_selected int;
  v_cnt int := 0;
  v_total numeric;
begin
  if not has_role('agent', 'investigator', 'supervisor') then
    raise exception 'Not allowed';
  end if;

  select * into c from cases where id = p_case and workspace_id = me_ws() for update;
  if c.id is null then
    raise exception 'Case not found';
  end if;

  if has_role('agent') and not has_role('investigator', 'supervisor') then
    if c.owner_id is distinct from v_uid then
      raise exception 'Only the owning agent or investigator can renew services';
    end if;
  elsif has_role('investigator') and not has_role('supervisor') then
    if c.investigator_id is distinct from v_uid then
      raise exception 'Only the owning agent or investigator can renew services';
    end if;
  end if;

  if c.stage not in ('booking', 'deployment', 'completion', 'payment', 'closure') then
    raise exception 'Renewal is only available on booked or active cases';
  end if;

  v_due := case_amount_due(p_case);
  if v_due > 0 then
    raise exception 'Pending payment of ₹% must be settled or overridden by investigator before renewal', round(v_due, 2);
  end if;

  if p_days is null or p_days < 1 or p_days > 365 then
    raise exception 'Choose renewal days between 1 and 365';
  end if;

  select count(*) into v_selected
  from (select distinct unnest(coalesce(p_items, array[]::uuid[])) as id) x;
  if v_selected = 0 then
    raise exception 'Choose at least one time-based service line to renew';
  end if;

  v_today := ws_today(c.workspace_id);

  for it in
    select * from case_items
    where case_id = p_case
      and id = any(p_items)
      and not excluded
    order by created_at, id
  loop
    if it.period_days is null or it.service_end_on is null then
      raise exception 'Only time-based services with an end date can be renewed (% is per visit/unit)', it.service_name;
    end if;
    v_cnt := v_cnt + 1;
  end loop;

  if v_cnt <> v_selected then
    raise exception 'All chosen items must be active time-based lines on this case';
  end if;

  perform set_config('app.renewing', 'on', true);
  perform set_config('app.price_refresh', 'on', true);

  for it in
    select * from case_items
    where case_id = p_case
      and id = any(p_items)
      and not excluded
    order by created_at, id
  loop
    v_start := (it.service_end_on + 1)::date;
    v_offer_id := null;
    if it.vendor_id is not null then
      select * into vo from vendor_offers
      where workspace_id = c.workspace_id
        and provider_id = it.vendor_id
        and service_id = it.service_id
        and status = 'active'
        and v_today >= effective_from
        and (effective_to is null or v_today < effective_to)
        and (it.vendor_variant is null or variant is not distinct from it.vendor_variant)
      order by
        case when c.zone_id is null or zone_ids is null or c.zone_id = any(zone_ids) then 0 else 1 end asc,
        price asc
      limit 1;
      if found then
        v_offer_id := vo.id;
      end if;
    end if;

    insert into case_items (
      case_id, service_id, shift, period_days, service_start_on,
      cover_per_day, staff_count, unit,
      vendor_id, vendor_offer_id, vendor_variant, vendor_chosen_at, vendor_chosen_by
    ) values (
      p_case, it.service_id, it.shift, p_days, v_start,
      coalesce(it.cover_per_day, 1), coalesce(it.staff_count, 1), it.unit,
      it.vendor_id, v_offer_id, coalesce(vo.variant, it.vendor_variant),
      case when it.vendor_id is not null then now() end,
      case when it.vendor_id is not null then v_uid end
    ) returning id into v_new_id;

    if it.vendor_id is not null then
      perform capture_item_cost(v_new_id, it.vendor_id, 'renewal', 'Service renewed');
    end if;

    v_created := array_append(v_created, v_new_id);
  end loop;

  perform recalc_case(p_case);
  perform refresh_payment_status(p_case);

  perform set_config('app.routing', 'on', true);
  perform route_case(p_case);

  select total into v_total from cases where id = p_case;

  perform log_interaction(
    p_case,
    'system',
    'internal',
    'Service renewed · ' || v_cnt || case when v_cnt = 1 then ' line' else ' lines' end || ' extended by ' || p_days || ' days',
    null,
    null,
    jsonb_build_object('renewed_items', v_created, 'days', p_days, 'total', v_total)
  );

  if c.investigator_id is not null and c.investigator_id is distinct from v_uid then
    perform notify_user(c.investigator_id, 'Service renewed · ' || c.case_no, v_cnt || ' line(s) for ' || p_days || ' days', '/cases/' || c.id, 'info');
  end if;
  if c.owner_id is not null and c.owner_id is distinct from v_uid and c.owner_id is distinct from c.investigator_id then
    perform notify_user(c.owner_id, 'Service renewed · ' || c.case_no, v_cnt || ' line(s) for ' || p_days || ' days', '/cases/' || c.id, 'info');
  end if;

  return jsonb_build_object(
    'case_id', p_case,
    'days', p_days,
    'created_ids', v_created,
    'total', v_total
  );
end $function$;

-- reopen_case(uuid,text)
CREATE OR REPLACE FUNCTION public.reopen_case(p_case uuid, p_reason text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare c record; v_to case_stage;
begin
  if not has_role('supervisor','investigator') then raise exception 'Only a supervisor or investigator can reopen'; end if;
  if coalesce(trim(p_reason),'') = '' then raise exception 'Reopen needs a reason'; end if;
  select * into c from cases where id = p_case;
  if c.stage not in ('closed','cancelled') then raise exception 'Case is not closed'; end if;
  select from_stage into v_to from case_stage_history where case_id = p_case order by changed_at desc limit 1;
  perform rpc_on();
  update cases set stage = coalesce(v_to, 'closure'), reopen_reason = p_reason, closed_at = null, closed_by = null where id = p_case;
  insert into case_stage_history(case_id, from_stage, to_stage, changed_by, note) values (p_case, c.stage, coalesce(v_to,'closure'), app_uid(), 'Reopened: ' || p_reason);
  perform log_interaction(p_case, 'system', 'internal', 'Case reopened', p_reason);
end $function$;

-- route_incoming_call(uuid)
CREATE OR REPLACE FUNCTION public.route_incoming_call(p_call uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c calls; k cases; v_name text; v_kind text; v_head text; v_when text; v_link text; v_existing boolean := false; v_n int := 0; r record;
begin
  if not is_service() then raise exception 'System only'; end if;
  select * into c from calls where id = p_call for update;
  if c.id is null or c.direction <> 'inbound' or c.raw ? 'routed_at' or c.started_at < now() - interval '2 hours' then return 0; end if;

  select * into k from cases where id = c.case_id;
  if k.id is null and c.patient_id is not null then
    select * into k from cases where patient_id = c.patient_id and workspace_id = c.workspace_id
      order by (stage in ('closed','cancelled')), created_at desc limit 1;
  end if;
  v_existing := k.id is not null and exists (select 1 from profiles p where p.id in (k.owner_id, k.investigator_id) and p.active);

  select full_name into v_name from patients where id = c.patient_id;
  v_kind := case when c.status in ('missed','abandoned') then 'Missed call' when c.status = 'completed' then 'Answered call' else 'Incoming call' end;
  v_head := v_kind || ' · '
    || coalesce(v_name, case when c.patient_id is null then 'New caller' else 'Patient' end);
  v_when := to_char(c.started_at at time zone 'Asia/Kolkata', 'HH24:MI');
  v_link := case when k.id is not null then '/cases/' || k.id when c.patient_id is not null then '/patients/' || c.patient_id
                 else '/console?call=' || c.id end;

  for r in
    select distinct on (p.id) p.id, p.role::text as role from profiles p
    where p.workspace_id = c.workspace_id and p.active and (
      (v_existing and p.id in (k.owner_id, k.investigator_id))
      or (not v_existing and p.role::text in ('agent','telecaller','investigator')))
  loop
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (c.workspace_id, r.id, 'incoming_call', v_head,
      concat_ws(' · ',
        case when r.role in ('agent','telecaller') then mask_mobile(c.customer_number) else c.customer_number end,
        k.case_no, 'at ' || v_when || ' IST',
        case when c.status = 'completed' and c.agent_name is not null then 'answered by ' || c.agent_name end,
        case when not v_existing then 'new caller: open an enquiry' end),
      v_link);
    v_n := v_n + 1;
  end loop;

  update calls set raw = coalesce(raw, '{}'::jsonb) || jsonb_build_object('routed_at', now(), 'routed_to', v_n,
    'routed_as', case when v_existing then 'existing' else 'new' end) where id = c.id;
  return v_n;
end $function$;

-- save_patient_assessment(uuid,jsonb)
CREATE OR REPLACE FUNCTION public.save_patient_assessment(p_case uuid, p jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c       record;
  v_exam  jsonb;
  v_spo2  numeric;
  v_pulse numeric;
  v_bp_s  numeric;
  v_bp_d  numeric;
  v_temp  numeric;
  v_resp  numeric;
  v_note  text;
begin
  if not has_role('investigator', 'supervisor', 'medical_desk') then
    raise exception 'Only investigators, supervisors, and medical desk can save patient assessments';
  end if;

  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  -- ---- patient basic fields ----
  if p ? 'patient' and jsonb_typeof(p->'patient') = 'object' then
    update patients set
      full_name = coalesce(nullif(trim(p->'patient'->>'full_name'), ''), full_name),
      age       = coalesce(nullif(p->'patient'->>'age','')::int, age),
      gender    = coalesce(nullif(trim(p->'patient'->>'gender'), ''), gender),
      mobile    = coalesce(norm_mobile(nullif(p->'patient'->>'mobile','')), mobile),
      address   = coalesce(nullif(trim(p->'patient'->>'address'), ''), address),
      pincode   = coalesce(nullif(trim(p->'patient'->>'pincode'), ''), pincode),
      city      = coalesce(nullif(trim(p->'patient'->>'city'), ''), city),
      updated_at = now()
    where id = c.patient_id;
  end if;

  -- ---- relation fields on the case ----
  if p ? 'relation' and jsonb_typeof(p->'relation') = 'object' then
    update cases set
      caller_relation          = coalesce(nullif(trim(p->'relation'->>'caller_relation'), ''), caller_relation),
      decision_maker_relation  = coalesce(nullif(trim(p->'relation'->>'decision_maker_relation'), ''), decision_maker_relation)
    where id = p_case;
  end if;

  -- ---- exam vitals (range-checked) ----
  if p ? 'exam' and jsonb_typeof(p->'exam') = 'object' then
    v_exam := p->'exam';

    if v_exam->>'spo2' is not null and v_exam->>'spo2' <> '' then
      v_spo2 := (v_exam->>'spo2')::numeric;
      if v_spo2 < 0 or v_spo2 > 100 then
        raise exception 'SpO2 must be between 0 and 100';
      end if;
    end if;

    if v_exam->>'pulse' is not null and v_exam->>'pulse' <> '' then
      v_pulse := (v_exam->>'pulse')::numeric;
      if v_pulse < 20 or v_pulse > 250 then
        raise exception 'Pulse must be between 20 and 250 bpm';
      end if;
    end if;

    if v_exam->>'bp_sys' is not null and v_exam->>'bp_sys' <> '' then
      v_bp_s := (v_exam->>'bp_sys')::numeric;
      if v_bp_s < 40 or v_bp_s > 300 then
        raise exception 'Systolic BP must be between 40 and 300 mmHg';
      end if;
    end if;

    if v_exam->>'bp_dia' is not null and v_exam->>'bp_dia' <> '' then
      v_bp_d := (v_exam->>'bp_dia')::numeric;
      if v_bp_d < 40 or v_bp_d > 300 then
        raise exception 'Diastolic BP must be between 40 and 300 mmHg';
      end if;
    end if;

    if v_exam->>'temp_f' is not null and v_exam->>'temp_f' <> '' then
      v_temp := (v_exam->>'temp_f')::numeric;
      if v_temp < 90 or v_temp > 110 then
        raise exception 'Temperature must be between 90 and 110 F';
      end if;
    end if;

    if v_exam->>'resp_rate' is not null and v_exam->>'resp_rate' <> '' then
      v_resp := (v_exam->>'resp_rate')::numeric;
      if v_resp < 4 or v_resp > 60 then
        raise exception 'Respiratory rate must be between 4 and 60 breaths/min';
      end if;
    end if;

    insert into patient_assessments(workspace_id, patient_id, case_id, diagnosis, exam, created_by)
    values (c.workspace_id, c.patient_id, p_case,
            coalesce(p->'diagnosis', '{}'::jsonb),
            v_exam,
            app_uid());
  elsif p ? 'diagnosis' and jsonb_typeof(p->'diagnosis') = 'object' then
    -- diagnosis only (no exam block) — backward-compatible path
    insert into patient_assessments(workspace_id, patient_id, case_id, diagnosis, created_by)
    values (c.workspace_id, c.patient_id, p_case, p->'diagnosis', app_uid());
  end if;

  -- ---- append observation note ----
  if p ? 'observation' and jsonb_typeof(p->'observation') = 'object' then
    v_note := nullif(trim(p->'observation'->>'note'), '');
    if v_note is not null then
      if char_length(v_note) > 2000 then
        raise exception 'Observation note cannot exceed 2000 characters';
      end if;
      insert into patient_observations(workspace_id, patient_id, case_id, note, created_by)
      values (c.workspace_id, c.patient_id, p_case, v_note, app_uid());
    end if;
  end if;

  -- ---- audit: IDs only, no PHI ----
  insert into audit_log(workspace_id, table_name, record_id, action, changes, actor_id)
  values (c.workspace_id, 'patient_assessments', p_case, 'save_patient_assessment',
          jsonb_build_object('patient_id', c.patient_id, 'has_exam', p ? 'exam', 'has_relation', p ? 'relation', 'has_observation', p ? 'observation'),
          app_uid());

  return jsonb_build_object('ok', true, 'case_id', p_case, 'patient_id', c.patient_id);
end $function$;

-- schedule_validation(uuid,uuid,timestamp with time zone,text)
CREATE OR REPLACE FUNCTION public.schedule_validation(p_case uuid, p_nurse uuid, p_when timestamp with time zone, p_type text DEFAULT 'hospital_bedside'::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare c record; n record; v uuid; v_type text;
begin
  if not has_role('investigator','supervisor','medical_desk') then raise exception 'Not allowed for your role'; end if;
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then raise exception 'Case not found'; end if;
  if c.care_type <> 'post_discharge' then raise exception 'Mark the case as post-discharge first'; end if;
  if c.stage not in ('enquiry','pricing') then raise exception 'Validation is done before the commercials'; end if;
  v_type := coalesce(nullif(p_type, ''), 'hospital_bedside');
  if v_type not in ('hospital_bedside', 'home_visit') then raise exception 'Invalid assessment type %', v_type; end if;
  select * into n from profiles where id = p_nurse and workspace_id = c.workspace_id and active
    and role in ('investigator','field_staff','medical_desk');
  if not found then raise exception 'Pick an active care investigator (nurse)'; end if;
  if p_when is null then raise exception 'Pick the visit date and time'; end if;
  update discharge_assessments set status = 'cancelled', updated_at = now() where case_id = p_case and status = 'scheduled';
  insert into discharge_assessments (workspace_id, case_id, nurse_id, status, scheduled_at, assessment_type, created_by)
  values (c.workspace_id, p_case, p_nurse, 'scheduled', p_when, v_type, app_uid()) returning id into v;
  perform rpc_on();
  update cases set validation_status = 'scheduled',
    assessment_type = v_type,
    investigator_id = case when n.role = 'investigator' then coalesce(investigator_id, p_nurse) else investigator_id end
  where id = p_case;
  if v_type = 'home_visit' then
    perform log_interaction(p_case, 'system', 'internal', 'Home assessment visit scheduled · ' || n.full_name || ' · '
      || to_char(p_when at time zone 'Asia/Kolkata', 'DD Mon HH24:MI'), null);
    perform notify_user(p_nurse, 'Home assessment ' || c.case_no, coalesce(c.address, 'Patient home'), '/cases/' || c.id, 'info');
  else
    perform log_interaction(p_case, 'system', 'internal', 'Hospital validation visit scheduled · ' || n.full_name || ' · '
      || to_char(p_when at time zone 'Asia/Kolkata', 'DD Mon HH24:MI'), null);
    perform notify_user(p_nurse, 'Hospital validation ' || c.case_no, coalesce(c.hospital_name, 'Hinduja') ||
      coalesce(', ' || c.hospital_ward, ''), '/cases/' || c.id, 'info');
  end if;
  return v;
end $function$;

-- service_end_scan(timestamp with time zone)
CREATE OR REPLACE FUNCTION public.service_end_scan(p_now timestamp with time zone DEFAULT now())
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  g record;
  pg record;
  v_to uuid;
  v_note uuid;
  v_items uuid[];
  v_n int := 0;
  v_count int;
  v_when text;
  v_date text;
  v_due numeric;
  v_cb uuid;
  v_cb_to uuid;
begin
  if not is_service() then raise exception 'System only'; end if;

  -- Part A: existing service-ending reminders (count returned for cron/test continuity)
  for g in
    with t as (
      select i.id as item_id, i.service_name, i.service_end_on as end_on, c.id as case_id, c.workspace_id, c.case_no,
             c.investigator_id, c.owner_id,
             i.service_end_on - (p_now at time zone coalesce(w.timezone, 'Asia/Kolkata'))::date as days_left,
             service_end_leads(c.workspace_id) as leads
      from case_items i
      join cases c on c.id = i.case_id
      join workspaces w on w.id = c.workspace_id
      where i.service_end_on is not null and not i.excluded and not is_product_category(i.category)
        and c.stage not in ('enquiry', 'pricing', 'closed', 'cancelled')
        and i.service_end_on between (p_now at time zone 'UTC')::date - 1 and (p_now at time zone 'UTC')::date + 31
    ), d as (
      select t.*, (select min(l) from unnest(t.leads) l where t.days_left <= l) as lead_days
      from t where t.days_left >= 0
    )
    select d.case_id, d.workspace_id, d.case_no, d.investigator_id, d.owner_id, d.end_on, d.lead_days, d.days_left,
           array_agg(d.item_id order by d.service_name, d.item_id) as items,
           array_agg(d.service_name order by d.service_name, d.item_id) as names
    from d
    where d.lead_days is not null
      and not exists (select 1 from service_end_reminders r
                      where r.case_item_id = d.item_id and r.end_on = d.end_on and r.lead_days = d.lead_days)
    group by d.case_id, d.workspace_id, d.case_no, d.investigator_id, d.owner_id, d.end_on, d.lead_days, d.days_left
    order by d.end_on, d.case_no
  loop
    with ins as (
      insert into service_end_reminders(workspace_id, case_id, case_item_id, end_on, lead_days)
      select g.workspace_id, g.case_id, x, g.end_on, g.lead_days from unnest(g.items) x
      on conflict (case_item_id, end_on, lead_days) do nothing
      returning case_item_id)
    select array_agg(case_item_id) into v_items from ins;
    continue when v_items is null;

    v_count := cardinality(v_items);
    v_when := case g.days_left when 0 then 'today' when 1 then 'tomorrow' else 'in ' || g.days_left || ' days' end;
    v_date := to_char(g.end_on, 'DD Mon YYYY');
    v_to := coalesce(g.investigator_id, g.owner_id);

    insert into notifications(workspace_id, user_id, role, kind, title, body, link)
    values (g.workspace_id, v_to, case when v_to is null then 'investigator'::app_role end, 'service_ending',
            'Service ending · ' || g.case_no,
            v_count || case when v_count = 1 then ' service ends ' else ' services end ' end || v_when || ' (' || v_date
              || '). Plan an extension or closure with the family.',
            '/cases/' || g.case_id)
    returning id into v_note;

    update service_end_reminders set notification_id = v_note
    where case_item_id = any(v_items) and end_on = g.end_on and lead_days = g.lead_days;

    perform log_interaction(g.case_id, 'system', 'internal',
      'Service ending reminder · '
        || (select string_agg(n, ', ' order by o) from unnest(g.names, g.items) with ordinality u(n, i, o) where i = any(v_items))
        || case when v_count = 1 then ' ends ' else ' end ' end || v_when || ' (' || v_date || ')', null);
    v_n := v_n + 1;
  end loop;

  -- Part B: Pending payment alerts before service ends (same cron_minute step, no extra DB round trip)
  for pg in
    with pt as (
      select distinct c.id as case_id, c.workspace_id, c.case_no, c.owner_id, c.investigator_id, c.patient_id,
             i.service_end_on as end_on,
             coalesce(w.timezone, 'Asia/Kolkata') as tz,
             (p_now at time zone coalesce(w.timezone, 'Asia/Kolkata'))::date as today,
             i.service_end_on - (p_now at time zone coalesce(w.timezone, 'Asia/Kolkata'))::date as days_left,
             payment_due_leads(c.workspace_id) as leads,
             coalesce(c.decision_maker_mobile, c.caller_mobile, p.mobile) as number
      from case_items i
      join cases c on c.id = i.case_id
      join workspaces w on w.id = c.workspace_id
      left join patients p on p.id = c.patient_id
      where i.service_end_on is not null and not i.excluded
        and c.stage not in ('enquiry', 'pricing', 'closed', 'cancelled')
        and case_amount_due(c.id) > 0
        and i.service_end_on between (p_now at time zone 'UTC')::date - 1 and (p_now at time zone 'UTC')::date + 31
    ), pd as (
      select pt.*, (select min(l) from unnest(pt.leads) l where pt.days_left <= l) as lead_days
      from pt where pt.days_left >= 0
    )
    select pd.*
    from pd
    where pd.lead_days is not null
      and not exists (
        select 1 from service_payment_alerts a
        where a.case_id = pd.case_id and a.end_on = pd.end_on and a.lead_days = pd.lead_days
      )
    order by pd.end_on, pd.case_no
  loop
    v_due := case_amount_due(pg.case_id);
    continue when v_due <= 0;

    insert into service_payment_alerts(workspace_id, case_id, end_on, lead_days)
    values (pg.workspace_id, pg.case_id, pg.end_on, pg.lead_days)
    on conflict (case_id, end_on, lead_days) do nothing;
    continue when not found;

    v_when := case pg.days_left when 0 then 'today' when 1 then 'tomorrow' else 'in ' || pg.days_left || ' days' end;
    v_date := to_char(pg.end_on, 'DD Mon YYYY');

    if pg.owner_id is not null then
      insert into notifications(workspace_id, user_id, kind, title, body, link)
      values (
        pg.workspace_id,
        pg.owner_id,
        'payment_due',
        'Payment due · ' || pg.case_no,
        'Amount due ₹' || round(v_due, 0) || ' · service ends ' || v_when || ' (' || v_date || '). Collect payment before service end.',
        '/cases/' || pg.case_id
      );
    end if;

    if pg.investigator_id is not null and pg.investigator_id is distinct from pg.owner_id then
      insert into notifications(workspace_id, user_id, kind, title, body, link)
      values (
        pg.workspace_id,
        pg.investigator_id,
        'payment_due',
        'Payment due · ' || pg.case_no,
        'Amount due ₹' || round(v_due, 0) || ' · service ends ' || v_when || ' (' || v_date || '). Coordinate collection or override.',
        '/cases/' || pg.case_id
      );
    end if;

    if pg.owner_id is null and pg.investigator_id is null then
      insert into notifications(workspace_id, role, kind, title, body, link)
      values (
        pg.workspace_id,
        'agent',
        'payment_due',
        'Payment due · ' || pg.case_no,
        'Amount due ₹' || round(v_due, 0) || ' · service ends ' || v_when || ' (' || v_date || '). Collect payment before service end.',
        '/cases/' || pg.case_id
      );
    end if;

    v_cb_to := coalesce(pg.owner_id, pg.investigator_id);
    v_cb := null;
    if pg.number is not null then
      insert into callbacks(workspace_id, number, patient_id, case_id, reason, due_at, assigned_to, notes)
      values (
        pg.workspace_id,
        pg.number,
        pg.patient_id,
        pg.case_id,
        'payment',
        ((pg.today + 1)::timestamp at time zone pg.tz),
        v_cb_to,
        'Payment due · ' || pg.case_no || ' · ₹' || round(v_due, 0) || ' pending · service ends ' || v_when || ' (' || v_date || ').'
      )
      returning id into v_cb;

      update service_payment_alerts set callback_id = v_cb
      where case_id = pg.case_id and end_on = pg.end_on and lead_days = pg.lead_days;
    end if;

    perform log_interaction(
      pg.case_id,
      'payment',
      'internal',
      'Payment due alert · ₹' || round(v_due, 0) || ' · service ends ' || v_when || ' (' || v_date || ')',
      case when v_cb is not null then 'Payment callback scheduled for owning agent' else 'No mobile number for payment callback' end
    );
  end loop;

  return v_n;
end $function$;

-- service_renewal_scan(timestamp with time zone)
CREATE OR REPLACE FUNCTION public.service_renewal_scan(p_now timestamp with time zone DEFAULT now())
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare g record; v_to uuid; v_cb uuid; v_n int := 0; v_date text; v_when text;
begin
  if not is_service() then raise exception 'System only'; end if;
  for g in
    with ends as (
      select c.id as case_id, i.service_end_on as end_on, min(i.service_start_on) as start_on,
             string_agg(distinct i.service_name, ', ') as names, count(distinct i.service_name) as n_names
      from case_items i
      join cases c on c.id = i.case_id
      where i.service_end_on is not null and not i.excluded and not is_product_category(i.category)
        and c.stage in ('booking', 'deployment', 'completion', 'payment', 'closure')
        and i.service_end_on between (p_now at time zone 'UTC')::date - 1 and (p_now at time zone 'UTC')::date + 31
      group by c.id, i.service_end_on
      union all
      select c.id, c.requested_service_end_on, c.requested_service_start_on, null, 0
      from cases c
      where c.requested_service_end_on between (p_now at time zone 'UTC')::date - 1 and (p_now at time zone 'UTC')::date + 31
        and c.stage in ('booking', 'deployment', 'completion', 'payment', 'closure')
        and not exists (select 1 from case_items i where i.case_id = c.id and i.service_end_on is not null
                          and not i.excluded and not is_product_category(i.category))
    ), d as (
      select e.*, c.workspace_id, c.case_no, c.investigator_id, c.owner_id, c.patient_id,
             coalesce(c.decision_maker_mobile, c.caller_mobile, p.mobile) as number,
             coalesce(w.timezone, 'Asia/Kolkata') as tz,
             (p_now at time zone coalesce(w.timezone, 'Asia/Kolkata'))::date as today,
             greatest(e.end_on - renewal_call_days(c.workspace_id), coalesce(e.start_on, e.end_on - renewal_call_days(c.workspace_id))) as call_on
      from ends e
      join cases c on c.id = e.case_id
      join workspaces w on w.id = c.workspace_id
      left join patients p on p.id = c.patient_id
    )
    select * from d
    where d.today between d.call_on and d.end_on
      and not exists (select 1 from service_renewal_calls r where r.case_id = d.case_id and r.end_on = d.end_on)
    order by d.end_on, d.case_no
  loop
    -- claim first, so a parallel run never makes the same call twice
    insert into service_renewal_calls(workspace_id, case_id, end_on, call_on)
    values (g.workspace_id, g.case_id, g.end_on, g.call_on)
    on conflict (case_id, end_on) do nothing;
    continue when not found;

    v_date := to_char(g.end_on, 'DD Mon YYYY');
    v_when := case g.end_on - g.today when 0 then 'today' when 1 then 'tomorrow' else 'in ' || (g.end_on - g.today) || ' days' end;
    -- Owner first (agent after hand-back), then investigator
    v_to := coalesce(g.owner_id, g.investigator_id);

    if g.number is null then
      perform log_interaction(g.case_id, 'system', 'internal',
        'Renewal call not scheduled · no mobile number on the case · service ends ' || v_when || ' (' || v_date || ')', null);
    else
      insert into callbacks(workspace_id, number, patient_id, reason, due_at, assigned_to, notes)
      values (g.workspace_id, g.number, g.patient_id, 'renewal', ((g.today + 1)::timestamp at time zone g.tz), v_to,
              'Service renewal · ' || g.case_no || ' · service ends ' || v_when || ' (' || v_date
                || '). Ask the family whether to continue, then update the service period on the case.')
      returning id into v_cb;
      update service_renewal_calls set callback_id = v_cb where case_id = g.case_id and end_on = g.end_on;
      perform log_interaction(g.case_id, 'system', 'internal',
        'Renewal call scheduled · ' || coalesce(g.names || ' ', 'service ')
          || case when g.n_names > 1 then 'end ' else 'ends ' end || v_when || ' (' || v_date || ')', null);
    end if;
    v_n := v_n + 1;
  end loop;
  return v_n;
end $function$;

-- set_discount(uuid,numeric,text)
CREATE OR REPLACE FUNCTION public.set_discount(p_case uuid, p_pct numeric, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare c record; v_band numeric; v_appr uuid; v_disc numeric; v_taxable numeric; v_tax numeric;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  select * into c from cases where id = p_case for update;
  if c.stage not in ('enquiry','pricing') then raise exception 'Discount can only change before booking'; end if;
  if p_pct < 0 or p_pct > 100 then raise exception 'Invalid discount'; end if;
  select discount_band_pct into v_band from workspaces where id = c.workspace_id;
  perform rpc_on();
  update approvals set status = 'withdrawn' where case_id = p_case and kind = 'discount' and status = 'pending';
  v_disc := round(c.subtotal * p_pct / 100, 2);
  v_taxable := c.subtotal - v_disc;
  v_tax := round(v_taxable * 0.18, 2);
  update cases set discount_pct = p_pct,
    discount_amount = v_disc,
    tax_amount = v_tax,
    total = v_taxable + v_tax,
    quote_status = case when p_pct > v_band then 'pending_approval' else 'approved' end
  where id = p_case;
  if p_pct > v_band then
    insert into approvals(workspace_id, case_id, kind, title, payload, requested_by)
    values (c.workspace_id, p_case, 'discount', 'Discount ' || p_pct || '% on ' || c.case_no,
            jsonb_build_object('requested_pct', p_pct, 'band_pct', v_band, 'subtotal', c.subtotal,
                               'discount_amount', v_disc, 'reason', p_reason), app_uid())
    returning id into v_appr;
    -- Route to investigator if assigned, else fall back to investigator role notification
    if c.investigator_id is not null then
      perform notify_user(c.investigator_id, 'Discount approval needed · ' || c.case_no,
         p_pct || '% requested (band ' || v_band || '%)', '/approvals', 'warn');
    else
      perform notify_role(c.workspace_id, 'investigator', 'Discount approval needed · ' || c.case_no,
         p_pct || '% requested (band ' || v_band || '%)', '/approvals', 'warn');
    end if;
    perform log_interaction(p_case, 'system', 'internal', 'Quote blocked: ' || p_pct || '% exceeds approved band of ' || v_band || '% · approval requested', p_reason);
    return jsonb_build_object('status','pending_approval','approval_id', v_appr);
  end if;
  perform log_interaction(p_case, 'system', 'internal', 'Discount set to ' || p_pct || '% (within band)', p_reason);
  return jsonb_build_object('status','approved');
end $function$;

-- set_item_provider(uuid,uuid,text)
CREATE OR REPLACE FUNCTION public.set_item_provider(p_item uuid, p_provider uuid, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare i case_items; c cases; v_frozen boolean;
begin
  if not has_role('supervisor','investigator') then raise exception 'Not allowed for your role'; end if;
  select * into i from case_items where id = p_item;
  if i.id is null or not can_see_case(i.case_id) then raise exception 'Item not found'; end if;
  select * into c from cases where id = i.case_id;
  if i.excluded then raise exception 'This item is dropped from the plan'; end if;
  if i.priced_at is null then raise exception 'This line was priced before costs were captured: refresh the draft quote, or leave it as cost not captured'; end if;
  if not exists (select 1 from providers where id = p_provider and workspace_id = c.workspace_id and active) then raise exception 'Choose an active provider'; end if;
  v_frozen := c.stage not in ('enquiry','pricing') or c.signoff_at is not null;
  if v_frozen then
    if not has_role('supervisor') then raise exception 'Prices on this booking are agreed: only a supervisor can amend the buying cost'; end if;
    if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason for amending the buying cost'; end if;
  end if;
  perform capture_item_cost(p_item, p_provider, case when v_frozen then 'amendment' else 'selected' end, p_reason);
  return (select to_jsonb(k) - 'captured_by' from case_item_costs k where k.case_item_id = p_item);
end $function$;

-- set_provider_zones(uuid,uuid[])
CREATE OR REPLACE FUNCTION public.set_provider_zones(p_provider uuid, p_zone_ids uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_ws uuid;
  v_prov providers;
  v_zones uuid[];
begin
  if not has_role('admin', 'investigator', 'supervisor') then
    raise exception 'Only administrators, investigators or supervisors can update provider zones';
  end if;

  select * into v_prov from providers where id = p_provider and workspace_id = me_ws();
  if not found then raise exception 'Provider not found'; end if;
  v_ws := v_prov.workspace_id;

  select coalesce(array_agg(distinct z.id), '{}'::uuid[]) into v_zones
  from zones z
  where z.workspace_id = v_ws and z.id = any(coalesce(p_zone_ids, '{}'::uuid[]));

  delete from provider_zones where workspace_id = v_ws and provider_id = p_provider;

  insert into provider_zones(workspace_id, provider_id, zone_id)
  select v_ws, p_provider, zid from unnest(v_zones) zid
  on conflict (provider_id, zone_id) do nothing;

  insert into audit_log(workspace_id, table_name, record_id, action, changes, actor_id)
  values (v_ws, 'provider_zones', p_provider, 'set_provider_zones',
          jsonb_build_object('provider_id', p_provider, 'zone_ids', v_zones), app_uid());

  return jsonb_build_object('provider_id', p_provider, 'zone_ids', v_zones);
end $function$;

-- set_vendor_offer(jsonb)
CREATE OR REPLACE FUNCTION public.set_vendor_offer(p jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_ws uuid := me_ws();
  v_id uuid;
  v_provider uuid := (p->>'provider_id')::uuid;
  v_service uuid := (p->>'service_id')::uuid;
  v_unit text;
  v_price numeric;
  v_tax_basis text := nullif(trim(p->>'tax_basis'), '');
  v_variant text := nullif(trim(p->>'variant'), '');
  v_lead_time int;
  v_zones uuid[];
  v_note text := nullif(trim(p->>'note'), '');
  v_from date;
  v_to date;
  v_status text := coalesce(nullif(trim(p->>'status'), ''), 'active');
  v_action text := coalesce(nullif(trim(p->>'action'), ''), 'set');
  v_existing vendor_offers;
  v_same vendor_offers;
  v_prev vendor_offers;
  v_next date;
  s services;
  pv providers;
begin
  if not has_role('investigator', 'supervisor', 'administrator', 'admin') then
    raise exception 'Not allowed for your role';
  end if;

  if v_action = 'end' or p ? 'end_date' then
    v_id := (p->>'id')::uuid;
    if v_id is null then raise exception 'Offer id is required to end an offer'; end if;
    select * into v_existing from vendor_offers where id = v_id and workspace_id = v_ws for update;
    if v_existing.id is null then raise exception 'Offer not found'; end if;
    v_to := (p->>'end_date')::date;
    if v_to is null then v_to := ws_today(v_ws); end if;
    if v_to <= v_existing.effective_from then
      raise exception 'The end date must be after the start date (%)', v_existing.effective_from;
    end if;
    if v_existing.effective_to is not null and v_to >= v_existing.effective_to then
      raise exception 'The offer already ends on %', v_existing.effective_to;
    end if;
    update vendor_offers set effective_to = v_to, status = case when v_to <= ws_today(v_ws) then 'ended' else status end
    where id = v_id;

    insert into access_log (workspace_id, user_id, action, entity, entity_id, meta)
    values (v_ws, app_uid(), 'update', 'vendor_offer', v_id, jsonb_build_object('action', 'end', 'end_date', v_to));

    return v_id;
  end if;

  if v_service is null then raise exception 'Service is required'; end if;
  if v_provider is null then raise exception 'Provider is required'; end if;

  select * into s from services where id = v_service and workspace_id = v_ws;
  if s.id is null then raise exception 'Service not found'; end if;

  select * into pv from providers where id = v_provider and workspace_id = v_ws and active;
  if pv.id is null then raise exception 'Choose an active provider'; end if;

  v_unit := coalesce(nullif(trim(p->>'unit'), ''), s.unit);
  if v_unit is null then raise exception 'Unit is required'; end if;

  if (p->>'price') is null then raise exception 'Price is required'; end if;
  v_price := (p->>'price')::numeric;
  if v_price < 0 or v_price <> round(v_price, 2) or v_price > 9999999.99 then
    raise exception 'Enter a valid price of 0 or more, at most 2 decimals';
  end if;

  if v_tax_basis is not null and v_tax_basis not in ('incl_gst','excl_gst','no_gst') then
    raise exception 'Invalid GST basis';
  end if;

  if (p->>'effective_from') is null then raise exception 'Effective from date is required'; end if;
  v_from := (p->>'effective_from')::date;
  if v_from > ws_today(v_ws) + 366 then raise exception 'Effective date is more than a year ahead'; end if;

  if (p->>'lead_time_hours') is not null and (p->>'lead_time_hours') <> '' then
    v_lead_time := (p->>'lead_time_hours')::int;
  end if;

  if p ? 'zone_ids' and jsonb_typeof(p->'zone_ids') = 'array' then
    select array_agg(value::text::uuid) into v_zones
    from jsonb_array_elements_text(p->'zone_ids') where value is not null and value <> '';
  end if;

  -- End / replace previous versions
  select * into v_same from vendor_offers
  where provider_id = v_provider and service_id = v_service
    and lower(trim(unit)) = lower(trim(v_unit))
    and coalesce(lower(trim(variant)), '') = coalesce(lower(trim(v_variant)), '')
    and status in ('active', 'paused') and effective_from = v_from
  for update;

  select min(effective_from) into v_next from vendor_offers
  where provider_id = v_provider and service_id = v_service
    and lower(trim(unit)) = lower(trim(v_unit))
    and coalesce(lower(trim(variant)), '') = coalesce(lower(trim(v_variant)), '')
    and status in ('active', 'paused') and effective_from > v_from;

  if v_same.id is not null then
    v_to := v_same.effective_to;
    update vendor_offers set status = 'replaced', replaced_at = now() where id = v_same.id;
  else
    select * into v_prev from vendor_offers
    where provider_id = v_provider and service_id = v_service
      and lower(trim(unit)) = lower(trim(v_unit))
      and coalesce(lower(trim(variant)), '') = coalesce(lower(trim(v_variant)), '')
      and status in ('active', 'paused') and effective_from < v_from
      and (effective_to is null or effective_to > v_from)
    order by effective_from desc limit 1 for update;

    v_to := least(v_next, case when v_prev.id is not null then v_prev.effective_to end);
    if v_prev.id is not null then
      update vendor_offers set effective_to = v_from where id = v_prev.id;
    end if;
  end if;

  insert into vendor_offers (
    workspace_id, provider_id, service_id, unit, price, tax_basis, variant,
    lead_time_hours, zone_ids, note, effective_from, effective_to, status, created_by
  )
  values (
    v_ws, v_provider, v_service, v_unit, v_price, v_tax_basis, v_variant,
    v_lead_time, v_zones, v_note, v_from, v_to, v_status, app_uid()
  )
  returning id into v_id;

  insert into access_log (workspace_id, user_id, action, entity, entity_id, meta)
  values (v_ws, app_uid(), 'create', 'vendor_offer', v_id, jsonb_build_object(
    'provider_id', v_provider, 'service_id', v_service, 'price', v_price, 'unit', v_unit, 'effective_from', v_from
  ));

  return v_id;
end $function$;

-- sla_scan()
CREATE OR REPLACE FUNCTION public.sla_scan()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare t record; n int := 0; v_case text; v_type text; p record; e record; v_coord uuid; v_owner uuid;
begin
  for t in select * from sla_timers where status = 'running' and due_at < now() for update skip locked loop
    update sla_timers set status = 'breached', breached_at = now() where id = t.id;
    select * into p from sla_policies where workspace_id = t.workspace_id and key = t.policy_key;
    select case_no into v_case from cases where id = t.case_id;
    v_type := case when t.policy_key like 'complaint%' then 'complaint'
                   when t.policy_key like 'arrival%' or t.policy_key in ('booking','quote') then 'delay'
                   when t.policy_key = 'critical_finding' then 'clinical'
                   else 'sla' end;
    insert into escalations(workspace_id, case_id, complaint_id, type, level, trigger_text, auto_raised)
    values (t.workspace_id, t.case_id, t.complaint_id, v_type, case when t.policy_key = 'critical_finding' then 2 else 1 end,
            'SLA breached: ' || coalesce(p.label, t.policy_key) || coalesce(' on ' || v_case, ''), true);
    if t.case_id is not null then
      update cases set sla_state = 'breached' where id = t.case_id;
    end if;
    n := n + 1;
  end loop;
  update cases c set sla_state = 'at_risk'
  where c.sla_state = 'ok' and exists (
    select 1 from sla_timers s where s.case_id = c.id and s.status = 'running'
      and now() > s.started_at + (s.due_at - s.started_at) * 0.75);
  for e in
    update escalations es set level = es.level + 1
    where es.status = 'open' and es.level < 3 and exists (
      select 1 from escalation_matrix m where m.workspace_id = es.workspace_id and m.type = es.type
        and m.level = es.level and m.target_minutes is not null
        and es.raised_at + make_interval(mins => m.target_minutes * es.level) < now())
    returning es.*
  loop
    v_case := null; v_coord := null; v_owner := null;
    if e.case_id is not null then
      select case_no, investigator_id, owner_id into v_case, v_coord, v_owner from cases where id = e.case_id;
      if v_coord is not null then
        perform notify_user(v_coord, 'Escalation L' || e.level || ' · ' || e.type || coalesce(' ' || v_case, ''), e.trigger_text, '/escalations', 'danger');
      end if;
      if v_owner is not null and v_owner is distinct from v_coord then
        perform notify_user(v_owner, 'Escalation L' || e.level || ' · ' || e.type || coalesce(' ' || v_case, ''), e.trigger_text, '/escalations', 'danger');
      end if;
      if v_coord is null and v_owner is null then
        perform notify_role(e.workspace_id, 'investigator', 'Escalation L' || e.level || ' · ' || e.type || coalesce(' ' || v_case, ''), e.trigger_text, '/escalations', 'danger');
      end if;
    else
      perform notify_role(e.workspace_id, 'investigator', 'Escalation L' || e.level || ' · ' || e.type, e.trigger_text, '/escalations', 'danger');
    end if;
  end loop;
  return jsonb_build_object('breached', n, 'at', now());
end $function$;

-- transition_metrics(timestamp with time zone,timestamp with time zone)
CREATE OR REPLACE FUNCTION public.transition_metrics(p_from timestamp with time zone, p_to timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_ws uuid := me_ws(); v_deploy_min int; v jsonb;
begin
  if not has_role('supervisor','investigator','client_manager','client_clinical') then raise exception 'Not allowed for your role'; end if;
  select target_minutes into v_deploy_min from sla_policies where workspace_id = v_ws and key = 'provider_deploy';
  with pc as (
    select c.*,
      (select min(d.visited_at) from discharge_assessments d where d.case_id = c.id and d.status = 'done') as validated_at,
      (select min(r.started_at) from case_referrals r where r.case_id = c.id and r.status <> 'cancelled') as first_deployed_at,
      (select count(*) from case_items i where i.case_id = c.id and i.recommended) as n_rec,
      (select count(*) from case_items i where i.case_id = c.id and i.recommended and not i.excluded) as n_kept
    from cases c
    where c.workspace_id = v_ws and c.care_type = 'post_discharge' and c.created_at >= p_from and c.created_at < p_to
  ), refs as (
    select pv.code, pv.name, r.*, c.signoff_at, c.expected_discharge_on
    from case_referrals r join providers pv on pv.id = r.provider_id join pc c on c.id = r.case_id
    where r.status <> 'cancelled'
  )
  select jsonb_build_object(
    'intake',        (select count(*) from pc),
    'validated',     (select count(*) from pc where validation_status = 'done'),
    'not_ready',     (select count(*) from pc where validation_status = 'not_ready'),
    'signed_off',    (select count(*) from pc where signoff_at is not null),
    'deployed',      (select count(*) from pc where first_deployed_at is not null),
    'cancelled',     (select count(*) from pc where stage = 'cancelled'),
    'conversion_pct', (select case when count(*) = 0 then null
                         else round(100.0 * count(*) filter (where signoff_at is not null) / count(*), 1) end from pc),
    'validation_to_signoff_pct', (select case when count(*) filter (where validation_status = 'done') = 0 then null
                         else round(100.0 * count(*) filter (where signoff_at is not null)
                                    / count(*) filter (where validation_status = 'done'), 1) end from pc),
    'tat_hours', jsonb_build_object(
      'intake_to_validation', (select round((percentile_cont(0.5) within group (order by extract(epoch from validated_at - created_at)) / 3600)::numeric, 1) from pc where validated_at is not null),
      'validation_to_signoff', (select round((percentile_cont(0.5) within group (order by extract(epoch from signoff_at - validated_at)) / 3600)::numeric, 1) from pc where signoff_at is not null and validated_at is not null),
      'signoff_to_deployment', (select round((percentile_cont(0.5) within group (order by extract(epoch from first_deployed_at - signoff_at)) / 3600)::numeric, 1) from pc where first_deployed_at is not null and signoff_at is not null),
      'intake_to_deployment', (select round((percentile_cont(0.5) within group (order by extract(epoch from first_deployed_at - created_at)) / 3600)::numeric, 1) from pc where first_deployed_at is not null)),
    'items', jsonb_build_object(
      'recommended', (select coalesce(sum(n_rec), 0) from pc),
      'agreed',      (select coalesce(sum(n_kept), 0) from pc where n_rec > 0),
      'retention_pct', (select case when coalesce(sum(n_rec), 0) = 0 then null else round(100.0 * sum(n_kept) / sum(n_rec), 1) end from pc)),
    'providers', coalesce((select jsonb_agg(x order by x->>'code' desc) from (
      select jsonb_build_object('code', code, 'name', name,
        'leads', count(*),
        'accepted', count(*) filter (where accepted_at is not null),
        'declined', count(*) filter (where status = 'declined'),
        'deployed', count(*) filter (where started_at is not null),
        'completed', count(*) filter (where status = 'completed'),
        'deploy_sla_pct', case when count(*) filter (where started_at is not null and signoff_at is not null) = 0 then null
          else round(100.0 * count(*) filter (where started_at is not null and signoff_at is not null
                                                and started_at <= signoff_at + make_interval(mins => coalesce(v_deploy_min, 1440)))
                     / count(*) filter (where started_at is not null and signoff_at is not null), 1) end,
        'before_discharge_pct', case when count(*) filter (where started_at is not null and expected_discharge_on is not null) = 0 then null
          else round(100.0 * count(*) filter (where started_at is not null and expected_discharge_on is not null
                                                and (started_at at time zone 'Asia/Kolkata')::date <= expected_discharge_on)
                     / count(*) filter (where started_at is not null and expected_discharge_on is not null), 1) end) x
      from refs group by code, name) t), '[]'::jsonb),
    'dispositions', coalesce((select jsonb_object_agg(intake_disposition, n) from (
      select intake_disposition, count(*) n from cases
      where workspace_id = v_ws and intake_disposition is not null and created_at >= p_from and created_at < p_to
      group by intake_disposition) d), '{}'::jsonb),
    'journey', coalesce((select jsonb_object_agg(journey_state, n) from (
      select journey_state, count(*) n from pc group by journey_state) j), '{}'::jsonb),
    'drop_categories', coalesce((select jsonb_object_agg(cat, n) from (
      select coalesce(i.exclude_category, 'other') cat, count(*) n from case_items i join pc on pc.id = i.case_id
      where i.excluded group by 1) k), '{}'::jsonb),
    'drop_reasons', coalesce((select jsonb_agg(jsonb_build_object('service', i.service_name, 'category', i.exclude_category, 'reason', i.exclude_reason))
      from case_items i join pc on pc.id = i.case_id where i.excluded), '[]'::jsonb)
  ) into v;
  return v;
end $function$;

-- trg_case_assignment_notify()
CREATE OR REPLACE FUNCTION public.trg_case_assignment_notify()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if new.investigator_id is not null and new.investigator_id is distinct from coalesce(app_uid(), '00000000-0000-0000-0000-000000000000'::uuid)
     and (tg_op = 'INSERT' or new.investigator_id is distinct from old.investigator_id) then
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (new.workspace_id, new.investigator_id, 'case_assignment', 'Case assigned to you · ' || new.case_no,
            'You are the Homecare Patient Investigator SPOC for ' || new.case_no, '/cases/' || new.id);
  end if;
  if new.owner_id is not null and new.owner_id is distinct from coalesce(app_uid(), '00000000-0000-0000-0000-000000000000'::uuid)
     and new.owner_id is distinct from new.investigator_id
     and (tg_op = 'INSERT' or new.owner_id is distinct from old.owner_id) then
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (new.workspace_id, new.owner_id, 'case_assignment', 'Case assigned to you · ' || new.case_no,
            'You are the owner of ' || new.case_no, '/cases/' || new.id);
  end if;
  return null;
end $function$;

-- trg_complaint()
CREATE OR REPLACE FUNCTION public.trg_complaint()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_coord uuid;
begin
  if tg_op = 'INSERT' then
    perform sla_start(new.workspace_id, 'complaint_ack', new.case_id, new.id, null, new.opened_at);
    perform sla_start(new.workspace_id, 'complaint_resolve', new.case_id, new.id, null, new.opened_at);
    -- Route to investigator: case investigator if case_id set, else notify all investigators
    if new.case_id is not null then
      select investigator_id into v_coord from cases where id = new.case_id;
    end if;
    if v_coord is not null then
      perform notify_user(v_coord, 'New complaint ' || coalesce(new.ref_no,''), new.description, '/complaints', 'warn');
    else
      perform notify_role(new.workspace_id, 'investigator', 'New complaint ' || coalesce(new.ref_no,''), new.description, '/complaints', 'warn');
    end if;
    if new.severity in ('high','critical') then
      if v_coord is null then
        perform notify_role(new.workspace_id, 'investigator', 'High-severity complaint ' || coalesce(new.ref_no,''), new.description, '/complaints', 'danger');
      end if;
    end if;
  else
    if new.acknowledged_at is not null and old.acknowledged_at is null then perform sla_meet('complaint_ack', null, new.id); end if;
    if new.resolved_at is not null and old.resolved_at is null then perform sla_meet('complaint_resolve', null, new.id); end if;
  end if;
  return new;
end $function$;

-- trg_escalation()
CREATE OR REPLACE FUNCTION public.trg_escalation()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_case text;
  v_coord uuid;
  v_owner uuid;
begin
  select case_no, investigator_id, owner_id into v_case, v_coord, v_owner from cases where id = new.case_id;
  if tg_op = 'INSERT' then
    if new.type in ('clinical','emergency') then
      perform sla_start(new.workspace_id, 'critical_finding', new.case_id, null, null, new.raised_at);
    end if;
    -- Notify investigator (and owner if different)
    if new.case_id is not null then
      if v_coord is not null then
        perform notify_user(v_coord, upper(new.type) || ' escalation · ' || coalesce(v_case,''), new.trigger_text, '/escalations', 'danger');
      end if;
      if v_owner is not null and v_owner is distinct from v_coord then
        perform notify_user(v_owner, upper(new.type) || ' escalation · ' || coalesce(v_case,''), new.trigger_text, '/escalations', 'danger');
      end if;
      if v_coord is null and v_owner is null then
        perform notify_role(new.workspace_id, 'investigator', 'Escalation L' || new.level || ' · ' || new.type || ' ' || coalesce(v_case,''), new.trigger_text, '/escalations', 'danger');
      end if;
    else
      perform notify_role(new.workspace_id, 'investigator', 'Escalation L' || new.level || ' · ' || new.type || ' ' || coalesce(new.trigger_text,''), new.trigger_text, '/escalations', 'danger');
    end if;
    if new.case_id is not null then
      insert into interactions(workspace_id, case_id, patient_id, channel, direction, actor_id, actor_label, summary, body)
      select new.workspace_id, c.id, c.patient_id, 'system', 'internal', new.raised_by, 'Escalation',
             'Escalation raised · ' || new.type || ' · L' || new.level, new.trigger_text
      from cases c where c.id = new.case_id;
    end if;
  elsif new.status <> old.status and new.status in ('acknowledged','resolved') and new.type in ('clinical','emergency') then
    perform sla_meet('critical_finding', new.case_id);
  end if;
  return new;
end $function$;

-- trg_staff_reporting_validate()
CREATE OR REPLACE FUNCTION public.trg_staff_reporting_validate()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_staff record;
  v_mgr record;
  v_cycle boolean := false;
begin
  if new.staff_id = new.manager_id then
    raise exception 'A staff member cannot report to themselves';
  end if;

  select workspace_id, role, active into v_staff
  from profiles where id = new.staff_id;

  select workspace_id, role, active into v_mgr
  from profiles where id = new.manager_id;

  if v_staff.workspace_id is null or not coalesce(v_staff.active, false) then
    raise exception 'Staff profile not found or inactive';
  end if;

  if v_mgr.workspace_id is null or not coalesce(v_mgr.active, false) then
    raise exception 'Manager profile not found or inactive';
  end if;

  if v_staff.workspace_id <> new.workspace_id or v_mgr.workspace_id <> new.workspace_id then
    raise exception 'Cross-workspace reporting is not allowed';
  end if;

  if v_staff.role = 'provider' or v_mgr.role = 'provider' then
    raise exception 'Partner logins are not part of the staff hierarchy';
  end if;

  -- Role rules, for everyone but admins
  if not has_role('admin', 'administrator') then
    if is_field_role(v_mgr.role) then
      raise exception 'Field staff cannot manage other staff';
    end if;
    if v_staff.role = 'investigator' and v_mgr.role not in ('supervisor', 'administrator') then
      raise exception 'A investigator must report to a supervisor or administrator';
    end if;
    if is_field_role(v_staff.role) and v_mgr.role not in ('investigator', 'supervisor', 'administrator') then
      raise exception 'Field staff must report to a investigator';
    end if;
  end if;

  -- Cycle prevention (only for active reporting records)
  if new.effective_to is null then
    with recursive managers as (
      select r.manager_id, 1 as depth
      from staff_reporting r
      where r.staff_id = new.manager_id
        and r.effective_to is null
        and (tg_op = 'INSERT' or r.id <> new.id)
      union all
      select r.manager_id, m.depth + 1
      from staff_reporting r
      join managers m on m.manager_id = r.staff_id
      where r.effective_to is null
        and (tg_op = 'INSERT' or r.id <> new.id)
        and m.depth < 50
    )
    select exists(select 1 from managers where manager_id = new.staff_id) into v_cycle;

    if v_cycle then
      raise exception 'Hierarchy cycle detected: staff member cannot report to their own direct or indirect report';
    end if;
  end if;

  return new;
end $function$;

-- update_callback_status(uuid,text,text)
CREATE OR REPLACE FUNCTION public.update_callback_status(p_id uuid, p_status text, p_note text DEFAULT NULL::text)
 RETURNS callbacks
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare cb callbacks; v_old text;
begin
  if not has_role('agent','investigator','supervisor') then raise exception 'Access denied'; end if;
  if p_status not in ('pending','in_progress','unreachable','agent_unavailable') then raise exception 'Unknown callback status'; end if;
  select status into v_old from callbacks where id = p_id and workspace_id = me_ws() for update;
  if v_old is null then raise exception 'Callback not found'; end if;
  if v_old in ('reached','done') then raise exception 'Callback already reached; close it through callback_close'; end if;
  update callbacks set status = p_status, notes = coalesce(nullif(p_note,''), notes),
    attempts = attempts + case when p_status in ('in_progress','unreachable') then 1 else 0 end,
    last_attempt_at = case when p_status = 'in_progress' then now() else last_attempt_at end,
    completed_at = case when p_status in ('unreachable','agent_unavailable') then now() end,
    completed_by = case when p_status in ('unreachable','agent_unavailable') then app_uid() end
  where id = p_id and workspace_id = me_ws() returning * into cb;
  insert into audit_log (workspace_id, actor_id, actor_role, action, entity, entity_id, diff)
  values (me_ws(), app_uid(), (select role from profiles where id = app_uid()), 'callback_status_updated', 'callbacks', p_id,
    jsonb_build_object('from', v_old, 'to', p_status, 'note', p_note));
  return cb;
end $function$;

-- update_provider_job(uuid,uuid,integer,text,jsonb)
CREATE OR REPLACE FUNCTION public.update_provider_job(p_id uuid, p_event uuid, p_version integer, p_action text, p jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  d partner_deployments; r case_referrals; c cases; i case_items; ev provider_fulfilment_events; pr profiles;
  v_manage boolean; v_to text; v_when timestamptz; v_end timestamptz;
  v_hash text := md5(jsonb_build_object('version', p_version, 'action', p_action, 'p', p)::text);
  v_aggregate text; v_result jsonb;
  v_pname text; v_pphone text; v_prole text; v_pstart date; v_has_person boolean;
begin
  if jsonb_typeof(p) is distinct from 'object' or p_event is null or p_version is null then
    raise exception 'Event ID and current job version are required';
  end if;
  select * into d from partner_deployments where id = p_id and workspace_id = me_ws() and portal_managed;
  if d.id is null or not provider_portal_visible(d.referral_id) or (has_role('field_staff') and d.assigned_staff_id is distinct from app_uid()) then
    raise exception 'Job not found';
  end if;
  select * into c from cases where id = d.case_id for update;
  select * into r from case_referrals where id = d.referral_id for update;
  select * into d from partner_deployments where id = p_id for update;
  v_manage := provider_portal_manage(r.id);
  if not (v_manage or (has_role('field_staff') and d.assigned_staff_id = app_uid()
     and exists(select 1 from profiles actor_profile where actor_profile.id = app_uid() and actor_profile.active and actor_profile.provider_id = r.provider_id and actor_profile.workspace_id = r.workspace_id))) then
    raise exception 'Only assigned field staff or the provider manager can update this job';
  end if;
  select * into ev from provider_fulfilment_events where deployment_id = p_id and event_id = p_event;
  if ev.id is not null then
    if ev.payload_hash <> v_hash then raise exception 'Event ID already used with different data' using errcode = '23505'; end if;
    return jsonb_build_object('id', d.id, 'version', d.version, 'status', d.status, 'duplicate', true);
  end if;
  if d.version <> p_version then raise exception 'Job changed; reload before updating' using errcode = '23505'; end if;
  if length(coalesce(p->>'note','')) > 2000 or length(coalesce(p->>'confirmed_by','')) > 200 or length(coalesce(p->>'equipment_serial','')) > 200 then
    raise exception 'Note or confirmation is too long';
  end if;
  select * into i from case_items where id = d.case_item_id;
  if p_action not in ('returned','cancelled','report_issue','resolve_issue') and
    (not exists(select 1 from providers where id = r.provider_id and active) or c.stage in ('closed','cancelled') or r.status in ('cancelled','declined','completed') or i.excluded or (c.care_type = 'post_discharge' and c.signoff_at is null)) then
    raise exception 'This job is on hold or the case is closed';
  end if;

  v_pname  := coalesce(nullif(trim(p->>'assigned_person_name'),''), d.assigned_person_name, d.staff_name);
  v_pphone := coalesce(nullif(trim(p->>'assigned_person_phone'),''), d.assigned_person_phone);
  v_prole  := coalesce(nullif(trim(p->>'assigned_person_role'),''), d.assigned_person_role);
  v_pstart := coalesce(nullif(p->>'assigned_person_start','')::date, d.assigned_person_start);
  v_has_person := (coalesce(v_pname, '') <> '' and coalesce(v_pphone, '') <> '');

  v_to := d.status;
  if p_action = 'assign' then
    if not v_manage or d.status <> 'scheduled' then raise exception 'Only a manager can assign a scheduled job'; end if;
    if nullif(p->>'assigned_staff_id','') is not null then
      select * into pr from profiles where id = (p->>'assigned_staff_id')::uuid and workspace_id = r.workspace_id and provider_id = r.provider_id and role = 'field_staff' and active for update;
      if pr.id is null then raise exception 'Choose active field staff from this provider'; end if;
      v_pname := coalesce(nullif(trim(p->>'assigned_person_name'),''), pr.full_name);
      v_pphone := coalesce(nullif(trim(p->>'assigned_person_phone'),''), pr.phone);
      v_has_person := true;
      if d.resource_type = 'staff' and exists(select 1 from partner_deployments x where x.id <> d.id and x.assigned_staff_id = pr.id and x.portal_managed
        and x.resource_type = 'staff' and x.status not in ('completed','returned','cancelled')
        and tstzrange(x.scheduled_at, x.scheduled_end, '[)') && tstzrange(d.scheduled_at, d.scheduled_end, '[)')) then
        raise exception 'This staff member already has an overlapping shift';
      end if;
    elsif not v_has_person then
      raise exception 'Enter the assigned person name and phone (or choose field staff)';
    end if;
  elsif p_action = 'reschedule' then
    if not v_manage or d.status <> 'scheduled' then raise exception 'Only a manager can reschedule a planned job'; end if;
    v_when := (p->>'scheduled_at')::timestamptz; v_end := nullif(p->>'scheduled_end','')::timestamptz;
    if v_when is null or (v_end is not null and v_end <= v_when) or (d.resource_type = 'staff' and v_end is null) then raise exception 'Choose a valid scheduled window'; end if;
    if d.assigned_staff_id is not null then perform 1 from profiles where id = d.assigned_staff_id for update; end if;
    if d.resource_type = 'staff' and exists(select 1 from partner_deployments x where x.id <> d.id and x.portal_managed and x.assigned_staff_id = d.assigned_staff_id
      and x.resource_type = 'staff' and x.status not in ('completed','returned','cancelled')
      and tstzrange(x.scheduled_at, x.scheduled_end, '[)') && tstzrange(v_when, v_end, '[)')) then
      raise exception 'This staff member already has an overlapping shift';
    end if;
  elsif p_action in ('report_issue','resolve_issue') then
    if p_action = 'resolve_issue' and not v_manage then raise exception 'A manager must resolve the issue'; end if;
    if nullif(trim(p->>'note'),'') is null then raise exception 'Record the problem or its resolution'; end if;
  elsif p_action = 'cancelled' then
    if not v_manage or nullif(trim(p->>'note'),'') is null or d.status in ('completed','returned','cancelled') then raise exception 'Manager cancellation needs a reason and an open work order'; end if;
    if d.resource_type = 'equipment' and d.status not in ('scheduled','dispatched') then raise exception 'Confirm physical equipment return instead of cancelling delivered equipment'; end if;
    if d.status not in ('scheduled','dispatched') and (nullif(trim(p->>'confirmed_by'),'') is null or not coalesce((p->>'handover_confirmed')::boolean, false)) then
      raise exception 'Confirm safe handover before stopping active care';
    end if;
    v_to := 'cancelled';
  else
    if not (
      exists(select 1 from profiles worker where worker.id = d.assigned_staff_id and worker.active and worker.role = 'field_staff' and worker.provider_id = r.provider_id and worker.workspace_id = r.workspace_id)
      or v_has_person
      or (p_action = 'returned' and v_manage)
    ) then
      raise exception 'Assign field staff from this provider with an active login (or type person name and phone) before dispatch';
    end if;
    if d.issue_open then raise exception 'Resolve the reported issue before continuing'; end if;
    if not ((p_action = 'returned' and d.resource_type = 'equipment' and d.return_required
        and (c.stage = 'cancelled' or r.status = 'cancelled' or i.excluded or d.pickup_requested_at is not null)
        and d.status in ('delivered','installed','active','completed'))
      or case d.status when 'scheduled' then p_action = 'dispatched'
         when 'dispatched' then p_action = case when d.resource_type = 'staff' then 'arrived' else 'delivered' end
         when 'arrived' then p_action = 'active' when 'delivered' then p_action = case when d.setup_required then 'installed' when d.return_required then 'active' else 'completed' end
         when 'installed' then p_action = 'active' when 'active' then p_action = 'completed'
         when 'completed' then d.return_required and p_action = 'returned' else false end) then
      raise exception 'That work-order transition is not allowed';
    end if;
    if d.resource_type = 'equipment' and p_action = 'delivered' and nullif(trim(coalesce(p->>'equipment_serial', d.equipment_serial)),'') is null then
      raise exception 'Record the equipment serial number at delivery';
    end if;
    if p_action in ('completed','returned') and (nullif(trim(p->>'confirmed_by'),'') is null or not coalesce((p->>'handover_confirmed')::boolean, false)) then
      raise exception 'Record recipient confirmation and completed handover';
    end if;
    if p_action = 'completed' and d.scheduled_end > now() then raise exception 'The scheduled service period has not ended'; end if;
    v_to := p_action;
  end if;

  perform set_config('app.provider_job', d.id::text, true);
  update partner_deployments set status = v_to, version = version + 1, updated_at = now(),
    scheduled_at = case when p_action = 'reschedule' then v_when else scheduled_at end,
    scheduled_end = case when p_action = 'reschedule' then v_end else scheduled_end end,
    assigned_staff_id = case when p_action = 'assign' and pr.id is not null then pr.id else assigned_staff_id end,
    staff_name = case when p_action = 'assign' and resource_type = 'staff' then v_pname else coalesce(v_pname, staff_name) end,
    staff_ref = case when p_action = 'assign' and resource_type = 'staff' then coalesce(pr.id::text, v_pphone) else staff_ref end,
    assigned_person_name = v_pname,
    assigned_person_phone = v_pphone,
    assigned_person_role = v_prole,
    assigned_person_start = v_pstart,
    issue_open = case p_action when 'report_issue' then true when 'resolve_issue' then false else issue_open end,
    issue_note = case when p_action in ('report_issue','resolve_issue') then trim(p->>'note') else issue_note end,
    note = coalesce(nullif(trim(p->>'note'),''), note),
    equipment_serial = case when p_action = 'delivered' then coalesce(nullif(trim(p->>'equipment_serial'),''), equipment_serial) else equipment_serial end,
    confirmed_by = case when p_action = 'completed' or (p_action = 'cancelled' and d.status not in ('scheduled','dispatched')) then trim(p->>'confirmed_by') else confirmed_by end,
    return_confirmed_by = case when p_action = 'returned' then trim(p->>'confirmed_by') else return_confirmed_by end,
    dispatched_at = case when p_action = 'dispatched' then now() else dispatched_at end,
    arrived_at = case when p_action in ('arrived','delivered') then now() else arrived_at end,
    reached_patient_at = case when p_action in ('arrived','delivered') then coalesce(reached_patient_at, now()) else reached_patient_at end,
    delivered_at = case when p_action = 'delivered' then now() else delivered_at end,
    installed_at = case when p_action = 'installed' then now() else installed_at end,
    active_from = case when p_action = 'active' then now() else active_from end,
    completed_at = case when p_action = 'completed' then now() else completed_at end,
    ended_at = case when p_action in ('returned','cancelled') or (p_action = 'completed' and not return_required) then now() else ended_at end
  where id = d.id;

  insert into provider_fulfilment_events(workspace_id, deployment_id, event_id, action, from_status, to_status, actor_id, payload_hash, note)
  values (r.workspace_id, d.id, p_event, p_action, d.status, v_to, app_uid(), v_hash, nullif(trim(p->>'note'),''));
  perform log_interaction(r.case_id, 'system', 'internal', 'Provider fulfilment: ' || p_action, nullif(trim(p->>'note'),''), null,
    jsonb_build_object('referral_id', r.id, 'deployment_id', d.id, 'status', v_to));

  if p_action = 'report_issue' then
    if c.investigator_id is not null then
      perform notify_user(c.investigator_id, 'Fulfilment issue ' || c.case_no, coalesce(nullif(trim(p->>'note'),''), 'Review provider job'), '/cases/' || c.id, 'warn');
    elsif c.owner_id is not null then
      perform notify_user(c.owner_id, 'Fulfilment issue ' || c.case_no, coalesce(nullif(trim(p->>'note'),''), 'Review provider job'), '/cases/' || c.id, 'warn');
    else
      perform notify_role(r.workspace_id, 'investigator', 'Fulfilment issue ' || c.case_no, 'Review provider job', '/fulfilment', 'warn');
    end if;
  end if;
  if p_action = 'assign' then
    if pr.id is not null then
      perform notify_user(pr.id, 'Fulfilment job assigned ' || c.case_no, i.service_name, '/fulfilment', 'info');
    end if;
    if c.owner_id is not null then
      perform notify_user(c.owner_id, 'Person assigned · ' || c.case_no, coalesce(v_pname, i.service_name), '/cases/' || c.id, 'info');
    end if;
    if c.investigator_id is not null and c.investigator_id is distinct from c.owner_id then
      perform notify_user(c.investigator_id, 'Person assigned · ' || c.case_no, coalesce(v_pname, i.service_name), '/cases/' || c.id, 'info');
    end if;
  end if;
  if c.investigator_id is not null and p_action not in ('report_issue','assign') then
    perform notify_user(c.investigator_id, 'Provider progress ' || c.case_no, p_action, '/fulfilment', 'info');
  end if;

  if c.stage not in ('closed','cancelled') and r.status not in ('completed','declined','cancelled') and p_action not in ('assign','reschedule','report_issue','cancelled') then
    v_aggregate := case when provider_fulfilment_ready(r.id, true) then 'completed'
      when exists(select 1 from partner_deployments x where x.referral_id = r.id and x.portal_managed and x.status in ('active','completed','returned')) then 'in_progress'
      when exists(select 1 from partner_deployments x where x.referral_id = r.id and x.portal_managed and x.status in ('dispatched','arrived','delivered','installed')) then 'dispatched'
      else 'scheduled' end;
    if v_aggregate <> r.status or (v_aggregate = 'in_progress' and provider_fulfilment_ready(r.id, false)) then
      perform update_referral(r.id, v_aggregate, null, null);
    end if;
  end if;
  select jsonb_build_object('id', id, 'version', version, 'status', status, 'duplicate', false) into v_result from partner_deployments where id = d.id;
  return v_result;
end $function$;

-- update_referral(uuid,text,text,timestamp with time zone)
CREATE OR REPLACE FUNCTION public.update_referral(p_id uuid, p_status text, p_note text DEFAULT NULL::text, p_when timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare r record; pv record; c record; v_label text; v_open int; v_done int; v_sm int;
begin
  select * into r from case_referrals where id = p_id for update;
  if not found then raise exception 'Lead not found'; end if;
  select * into pv from providers where id = r.provider_id;
  select * into c from cases where id = r.case_id;
  if c.workspace_id is distinct from me_ws() and not is_service() then raise exception 'Lead not found'; end if;
  if not (is_service() or has_role('supervisor','client_manager')
          or (has_role('provider') and r.provider_id = me_provider())
          or (has_role('investigator') and (pv.code = 'SM' or (r.fulfilment_managed and can_see_case(r.case_id))))
          or (has_role('field_staff') and r.fulfilment_managed and p_status in ('dispatched','in_progress','completed')
              and exists(select 1 from partner_deployments d join profiles pr on pr.id=app_uid()
                where d.referral_id=r.id and d.id::text=current_setting('app.provider_job',true)
                  and d.portal_managed and d.assigned_staff_id=app_uid() and pr.active and pr.provider_id=r.provider_id))) then
    raise exception 'Not allowed for your role';
  end if;
  if p_status not in ('accepted','scheduled','dispatched','in_progress','completed','declined','cancelled','new') then
    raise exception 'Unknown status %', p_status;
  end if;
  if p_status = 'new' and not has_role('supervisor','client_manager') then raise exception 'Only a supervisor can reopen a lead'; end if;
  if p_status = 'cancelled' and has_role('provider') then raise exception 'Use Decline, with a reason'; end if;
  if p_status = 'declined' and coalesce(trim(p_note), '') = '' then raise exception 'Give a reason for declining'; end if;
  if p_status = 'scheduled' and p_when is null and r.scheduled_at is null then raise exception 'Pick the visit date and time'; end if;
  if r.status in ('completed','declined','cancelled') and p_status <> 'new' and not has_role('supervisor','client_manager') then
    raise exception 'This lead is already %', r.status;
  end if;
  update case_referrals set
    status = p_status,
    accepted_at  = case when p_status in ('accepted','scheduled','dispatched','in_progress','completed') then coalesce(accepted_at, now()) else accepted_at end,
    scheduled_at = case when p_when is not null then p_when else scheduled_at end,
    dispatched_at = case when p_status in ('dispatched','in_progress','completed') then coalesce(dispatched_at, now()) else dispatched_at end,
    started_at   = case when p_status in ('in_progress','completed') then coalesce(started_at, now()) else started_at end,
    completed_at = case when p_status = 'completed' then now() else completed_at end,
    decline_reason = case when p_status = 'declined' then p_note else decline_reason end,
    assigned_to  = case when has_role('provider') then coalesce(assigned_to, app_uid()) else assigned_to end,
    last_note    = coalesce(nullif(trim(p_note), ''), last_note),
    updated_at   = now()
  where id = p_id;
  v_label := pv.name || ': ' || case p_status when 'accepted' then 'lead accepted' when 'scheduled' then 'visit scheduled ' ||
      to_char(coalesce(p_when, r.scheduled_at) at time zone 'Asia/Kolkata', 'DD Mon HH24:MI')
    when 'dispatched' then 'staff / equipment dispatched'
    when 'in_progress' then 'deployed, service started' when 'completed' then 'service completed' when 'declined' then 'lead declined'
    when 'cancelled' then 'lead cancelled' else 'lead reopened' end;
  perform log_interaction(r.case_id, case when nullif(trim(p_note), '') is null then 'system' else 'note' end, 'internal', v_label, nullif(trim(p_note), ''),
    null, jsonb_build_object('referral_id', p_id, 'provider', pv.code, 'status', p_status));
  if p_status in ('accepted','scheduled','dispatched','in_progress','completed') then
    perform sla_meet('provider_accept', r.case_id);
  end if;
  if p_status in ('in_progress','completed') and not exists (
       select 1 from case_referrals x where x.case_id = r.case_id and (x.status not in ('in_progress','completed','declined','cancelled') or (x.fulfilment_managed and not provider_fulfilment_ready(x.id,false)))) then
    perform sla_meet('provider_deploy', r.case_id);
  end if;
  if p_status = 'declined' then
    if c.investigator_id is not null then
      perform notify_user(c.investigator_id, pv.name || ' declined ' || c.case_no, p_note, '/cases/' || c.id, 'warn');
    else
      perform notify_role(c.workspace_id, 'investigator', pv.name || ' declined ' || c.case_no, p_note, '/cases/' || c.id, 'warn');
    end if;
    if c.owner_id is not null and c.owner_id is distinct from c.investigator_id then
      perform notify_user(c.owner_id, pv.name || ' declined ' || c.case_no, p_note, '/cases/' || c.id, 'warn');
    end if;
  elsif p_status = 'completed' and c.owner_id is not null then
    perform notify_user(c.owner_id, pv.name || ' completed ' || c.case_no, p_note, '/cases/' || c.id, 'ok');
  end if;
  select count(*) filter (where status not in ('completed','declined','cancelled')),
         count(*) filter (where status = 'completed')
    into v_open, v_done from case_referrals where case_id = r.case_id;
  select count(*) into v_sm from case_referrals x join providers y on y.id = x.provider_id
   where x.case_id = r.case_id and y.code = 'SM' and x.status <> 'cancelled';
  if v_open = 0 and v_done > 0 and v_sm = 0 and c.stage not in ('closed','cancelled') and not exists(select 1 from case_referrals x where x.case_id=r.case_id and x.fulfilment_managed and x.status='declined') then
    perform rpc_on();
    update cases set stage = 'closed', closed_at = now(), closed_by = app_uid(), service_completed_at = coalesce(service_completed_at, now()),
      sla_state = 'ok' where id = r.case_id;
    insert into case_stage_history(case_id, from_stage, to_stage, changed_by, note)
    values (r.case_id, c.stage, 'closed', app_uid(), 'All provider services completed');
    perform log_interaction(r.case_id, 'system', 'internal', 'Case closed: all provider services completed', null);
  end if;
  return (select to_jsonb(x) from case_referrals x where id = p_id);
end $function$;

-- ward_request_note(uuid,text)
CREATE OR REPLACE FUNCTION public.ward_request_note(p_case uuid, p_note text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c record;
  v_note text := trim(coalesce(p_note, ''));
  v_doc_name text;
begin
  if not has_role('ward_doctor') then
    raise exception 'Only hospital doctors can add notes to ward requests';
  end if;

  if length(v_note) < 1 or length(v_note) > 1000 then
    raise exception 'Note must be between 1 and 1000 characters';
  end if;

  select * into c from cases
  where id = p_case and workspace_id = me_ws() and referring_doctor_id = app_uid();
  if not found then
    raise exception 'Case not found or not your request';
  end if;

  if c.stage in ('closed', 'cancelled') then
    raise exception 'Cannot add note to a closed or cancelled request';
  end if;

  select full_name into v_doc_name from profiles where id = app_uid();

  perform log_interaction(p_case, 'note', 'internal', 'Doctor note from Dr ' || coalesce(v_doc_name, 'Doctor'), v_note);

  if c.investigator_id is not null then
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (c.workspace_id, c.investigator_id, 'doctor_request', 'Doctor added a note · ' || c.case_no, 'New follow-up note from doctor', '/cases/' || c.id);
  elsif c.owner_id is not null then
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (c.workspace_id, c.owner_id, 'doctor_request', 'Doctor added a note · ' || c.case_no, 'New follow-up note from doctor', '/cases/' || c.id);
  else
    insert into notifications(workspace_id, user_id, role, kind, title, body, link)
    values (c.workspace_id, null, 'agent', 'doctor_request', 'Doctor added a note · ' || c.case_no, 'New follow-up note from doctor', '/cases/' || c.id);
  end if;
end $function$;

-- 5. policies that compare role as text
alter policy "patients_read" on public.patients using (((workspace_id = me_ws()) AND (has_role(VARIADIC ARRAY['agent'::text, 'investigator'::text, 'supervisor'::text, 'medical_desk'::text, 'client_manager'::text, 'client_clinical'::text, 'telecaller'::text]) OR (has_role(VARIADIC ARRAY['field_staff'::text, 'phlebotomist'::text, 'nurse'::text, 'physiotherapist'::text, 'icu_nurse'::text, 'eldercare_attendant'::text, 'delivery_executive'::text, 'doctor'::text, 'provider'::text]) AND (EXISTS ( SELECT 1
   FROM cases c
  WHERE ((c.patient_id = patients.id) AND can_see_case(c.id))))) OR (has_role(VARIADIC ARRAY['accounts'::text]) AND (EXISTS ( SELECT 1
   FROM cases c
  WHERE ((c.patient_id = patients.id) AND can_see_case(c.id))))) OR (has_role(VARIADIC ARRAY['lab_staff'::text]) AND (EXISTS ( SELECT 1
   FROM cases c
  WHERE ((c.patient_id = patients.id) AND can_see_case(c.id))))))));
alter policy "service_end_reminders_read" on public.service_end_reminders using (((workspace_id = me_ws()) AND has_role(VARIADIC ARRAY['supervisor'::text, 'investigator'::text]) AND can_see_case(case_id)));
alter policy "hospital_locations_read" on public.hospital_locations using (((workspace_id = me_ws()) AND has_role(VARIADIC ARRAY['ward_doctor'::text, 'agent'::text, 'telecaller'::text, 'investigator'::text, 'supervisor'::text, 'medical_desk'::text, 'client_manager'::text, 'client_clinical'::text, 'admin'::text])));
alter policy "service_renewal_calls_read" on public.service_renewal_calls using (((workspace_id = me_ws()) AND has_role(VARIADIC ARRAY['supervisor'::text, 'investigator'::text]) AND can_see_case(case_id)));
alter policy "vendor_offers_read" on public.vendor_offers using (((workspace_id = me_ws()) AND (has_role(VARIADIC ARRAY['agent'::text, 'telecaller'::text, 'investigator'::text, 'supervisor'::text, 'administrator'::text, 'admin'::text]) OR (has_role(VARIADIC ARRAY['provider'::text]) AND (provider_id = me_provider())))));
alter policy "vendor_offers_write" on public.vendor_offers using (((workspace_id = me_ws()) AND has_role(VARIADIC ARRAY['investigator'::text, 'supervisor'::text, 'administrator'::text, 'admin'::text]))) with check (((workspace_id = me_ws()) AND has_role(VARIADIC ARRAY['investigator'::text, 'supervisor'::text, 'administrator'::text, 'admin'::text])));
alter policy "pz_insert" on public.provider_zones with check (((workspace_id = me_ws()) AND has_role(VARIADIC ARRAY['admin'::text, 'investigator'::text, 'supervisor'::text])));
alter policy "pz_update" on public.provider_zones using (((workspace_id = me_ws()) AND has_role(VARIADIC ARRAY['admin'::text, 'investigator'::text, 'supervisor'::text]))) with check (((workspace_id = me_ws()) AND has_role(VARIADIC ARRAY['admin'::text, 'investigator'::text, 'supervisor'::text])));
alter policy "pz_delete" on public.provider_zones using (((workspace_id = me_ws()) AND has_role(VARIADIC ARRAY['admin'::text, 'investigator'::text, 'supervisor'::text])));
alter policy "service_payment_alerts_read" on public.service_payment_alerts using (((workspace_id = me_ws()) AND has_role(VARIADIC ARRAY['agent'::text, 'investigator'::text, 'supervisor'::text]) AND can_see_case(case_id)));
alter policy "patient_assessments_read" on public.patient_assessments using (((workspace_id = me_ws()) AND has_role(VARIADIC ARRAY['admin'::text, 'administrator'::text, 'supervisor'::text, 'investigator'::text, 'medical_desk'::text, 'agent'::text]) AND can_see_case(case_id)));
alter policy "patient_assessments_write" on public.patient_assessments with check (((workspace_id = me_ws()) AND has_role(VARIADIC ARRAY['investigator'::text, 'supervisor'::text, 'medical_desk'::text]) AND can_see_case(case_id)));
alter policy "patient_observations_read" on public.patient_observations using (((workspace_id = me_ws()) AND has_role(VARIADIC ARRAY['admin'::text, 'supervisor'::text, 'investigator'::text, 'medical_desk'::text, 'agent'::text]) AND can_see_case(case_id)));
alter policy "patient_observations_write" on public.patient_observations with check (((workspace_id = me_ws()) AND has_role(VARIADIC ARRAY['investigator'::text, 'supervisor'::text, 'medical_desk'::text]) AND can_see_case(case_id)));

-- 6. views that compare role as text (same columns, so CREATE OR REPLACE keeps grants)
create or replace view public.v_whatsapp_chats with (security_invoker=true) as
WITH wa AS (
         SELECT i.id,
            i.workspace_id,
            COALESCE(i.patient_id, cs.patient_id) AS patient_id,
            i.case_id,
            i.direction,
            i.actor_id,
            i.actor_label,
            i.summary,
            i.body,
            i.template_id,
            i.occurred_at,
            i.meta
           FROM (interactions i
             LEFT JOIN cases cs ON ((cs.id = i.case_id)))
          WHERE ((i.channel = 'whatsapp'::text) AND (COALESCE(i.patient_id, cs.patient_id) IS NOT NULL))
        ), ranked AS (
         SELECT w.id,
            w.workspace_id,
            w.patient_id,
            w.case_id,
            w.direction,
            w.actor_id,
            w.actor_label,
            w.summary,
            w.body,
            w.template_id,
            w.occurred_at,
            w.meta,
            row_number() OVER (PARTITION BY w.workspace_id, w.patient_id ORDER BY w.occurred_at DESC, w.id DESC) AS rn,
            count(*) OVER t AS message_count,
            count(*) FILTER (WHERE (w.direction = 'inbound'::text)) OVER t AS inbound_count,
            count(*) FILTER (WHERE (w.direction = 'outbound'::text)) OVER t AS outbound_count,
            max(w.occurred_at) OVER t AS last_message_at,
            max(w.occurred_at) FILTER (WHERE (w.direction = 'inbound'::text)) OVER t AS last_inbound_at,
            max(w.occurred_at) FILTER (WHERE (w.direction = 'outbound'::text)) OVER t AS last_outbound_at
           FROM wa w
          WINDOW t AS (PARTITION BY w.workspace_id, w.patient_id)
        )
 SELECT p.id,
    p.id AS patient_id,
    p.workspace_id,
    p.full_name AS patient_name,
    p.mrn AS patient_mrn,
        CASE
            WHEN has_role(VARIADIC ARRAY['agent'::text]) THEN mask_mobile(p.mobile)
            ELSE p.mobile
        END AS patient_mobile,
    p.locality AS patient_locality,
    p.pincode AS patient_pincode,
    p.address AS patient_address,
    c.id AS case_id,
    c.case_no,
    c.stage AS case_stage,
    c.priority,
    c.branch,
    c.services_requested,
    c.sla_state,
    c.owner_id,
    o.full_name AS owner_name,
    ( SELECT min(t.due_at) AS min
           FROM sla_timers t
          WHERE ((t.case_id = c.id) AND (t.status = 'running'::text))) AS next_sla_due,
    ( SELECT t.policy_key
           FROM sla_timers t
          WHERE ((t.case_id = c.id) AND (t.status = 'running'::text))
          ORDER BY t.due_at
         LIMIT 1) AS next_sla_key,
    r.id AS last_message_id,
    r.last_message_at,
    r.direction AS last_direction,
    r.summary AS last_summary,
    COALESCE(NULLIF(r.body, ''::text), r.summary) AS last_body,
    r.actor_label AS last_actor,
    COALESCE((r.meta ->> 'delivery_status'::text),
        CASE
            WHEN (r.direction = 'outbound'::text) THEN 'sent'::text
            ELSE 'received'::text
        END) AS last_status,
    r.last_inbound_at,
    r.last_outbound_at,
    ((r.last_inbound_at IS NOT NULL) AND (r.last_inbound_at > (now() - '24:00:00'::interval))) AS window_open,
    (r.direction = 'inbound'::text) AS needs_reply,
    (r.inbound_count)::integer AS inbound_count,
    (r.outbound_count)::integer AS outbound_count,
    (r.message_count)::integer AS message_count
   FROM (((ranked r
     JOIN patients p ON (((p.id = r.patient_id) AND (p.workspace_id = r.workspace_id))))
     LEFT JOIN LATERAL ( SELECT cs.id,
            cs.workspace_id,
            cs.case_no,
            cs.patient_id,
            cs.caller_name,
            cs.caller_relation,
            cs.caller_mobile,
            cs.source_channel,
            cs.stage,
            cs.priority,
            cs.services_requested,
            cs.clinical_notes,
            cs.preferred_slot,
            cs.booked_slot,
            cs.address,
            cs.pincode,
            cs.zone_id,
            cs.owner_id,
            cs.investigator_id AS investigator_id,
            cs.subtotal,
            cs.discount_pct,
            cs.discount_amount,
            cs.total,
            cs.quote_status,
            cs.quote_template_id,
            cs.quote_sent_at,
            cs.booking_confirmed_at,
            cs.service_completed_at,
            cs.amount_collected,
            cs.payment_status,
            cs.report_status,
            cs.report_delivered_at,
            cs.feedback_rating,
            cs.feedback_text,
            cs.cancel_reason,
            cs.reopen_reason,
            cs.closed_at,
            cs.closed_by,
            cs.sla_state,
            cs.ai_brief,
            cs.created_by,
            cs.created_at,
            cs.updated_at,
            cs.branch,
            cs.additional_info,
            cs.external_ref,
            cs.care_type,
            cs.hospital_name,
            cs.hospital_ward,
            cs.treating_doctor,
            cs.expected_discharge_on,
            cs.spoke_with,
            cs.decision_maker_name,
            cs.decision_maker_relation,
            cs.intake_disposition,
            cs.validation_status,
            cs.plan_days,
            cs.signoff_at,
            cs.signoff_by_name,
            cs.signoff_mode,
            cs.signoff_note,
            cs.decision_maker_mobile,
            cs.hospital_room,
            cs.journey_state,
            cs.journey_at,
            cs.assessment_type,
            cs.requested_service_start_on,
            cs.referral_subtype,
            cs.action_taken,
            cs.order_status,
            cs.patient_followup_due_at,
            cs.patient_followup_sent_at,
            cs.patient_followup_status,
            cs.patient_followup_callback_id,
            cs.requested_service_end_on,
            cs.billing_type,
            cs.payment_override_at,
            cs.payment_override_by,
            cs.payment_override_reason,
            cs.hospital_building,
            cs.hospital_floor,
            cs.hospital_bed,
            cs.hospital_location_id,
            cs.referring_doctor_id,
            cs.hospital_block,
            cs.tax_amount,
            cs.caller_relation_other,
            cs.decision_maker_relation_other,
            cs.service_location
           FROM cases cs
          WHERE (cs.patient_id = p.id)
          ORDER BY ((cs.id = r.case_id) AND (cs.stage <> ALL (ARRAY['closed'::case_stage, 'cancelled'::case_stage]))) DESC, (cs.stage <> ALL (ARRAY['closed'::case_stage, 'cancelled'::case_stage])) DESC, cs.created_at DESC
         LIMIT 1) c ON (true))
     LEFT JOIN profiles o ON ((o.id = c.owner_id)))
  WHERE ((r.rn = 1) AND has_role(VARIADIC ARRAY['agent'::text, 'investigator'::text, 'supervisor'::text, 'medical_desk'::text, 'client_manager'::text, 'client_clinical'::text]));
