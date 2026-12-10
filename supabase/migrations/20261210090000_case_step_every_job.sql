-- A case moves on only when EVERY job is done, not just the first one (user, 10 Dec 2026).
-- A Manpower + Equipment case has one job (partner_deployments row) per service line: a nurse, an attendant, a bed, a
-- concentrator. The step rules looked at one job only, so:
--   B2 (vendor accepts & assigns) ended as soon as ANY job had a person, with the equipment still not dispatched;
--   B3 (confirm assigned person) ended as soon as ANY job was confirmed;
--   Deployment followed only the first job created, and waited for confirmed_arrival_at, which nothing ever writes:
--   once that job was reached the case sat at D2 with the Dispatcher for good and never showed D3 to the agent.
-- Now:
--   B2 until every manpower / equipment line has a named job (Dispatcher for a vendor other than SecondMedic);
--   B3 until every named job is confirmed (agent);
--   D2 while any vendor job is not at the patient yet (Dispatcher marks Reached patient);
--   D1 while any SecondMedic job is not at the patient yet (field / doctor, as before);
--   D3 until every reached job is confirmed with the family (agent; confirm_reached_patient sets reached_confirmed_at);
--   D3_done when all are confirmed.
-- The rules live in case_step_of() in production; in a database built from the migrations alone case_step_of() only
-- wraps case_step_fields(), which holds them (as in 20261208180000_dispatcher_replaces_bmm). The Booking and Deployment
-- blocks are replaced in place, between their marker comments; line endings are normalised first (CRLF in some
-- databases). Running it again changes nothing.

do $patch$
declare
  v_fn regprocedure := case
    when to_regprocedure('public.case_step_fields(uuid)') is not null
     and pg_get_functiondef('public.case_step_of(uuid)'::regprocedure) like '%case_step_fields%'
    then to_regprocedure('public.case_step_fields(uuid)')  -- not a ::regprocedure cast: that fails where it is missing
    else to_regprocedure('public.case_step_of(uuid)') end;
  d text;
  a int;
  b int;
  v_new text := $new$  -- Booking stage sub-steps (every job counts: 20261210090000_case_step_every_job)
  elsif c.stage = 'booking' then
    declare
      v_open_lines int;  -- manpower / equipment lines without a named job yet
      v_vendor boolean;  -- a vendor other than SecondMedic serves the case: that work is the Dispatcher's
    begin
      select exists (
        select 1 from case_referrals r join providers pv on pv.id = r.provider_id
        where r.case_id = p_case and r.status not in ('cancelled', 'declined') and pv.code <> 'SM'
      ) into v_vendor;
      select count(*) into v_open_lines
      from case_items i
      where i.case_id = p_case and not i.excluded
        and (is_manpower_category(i.category) or i.category in ('equipment', 'beds'))
        and not exists (
          select 1 from partner_deployments d
          where d.case_item_id = i.id and d.status <> 'cancelled' and d.staff_name is not null);

      -- B1: Leads routed - pending with Agent until a lead exists
      if not exists (select 1 from case_referrals r where r.case_id = p_case and r.status <> 'cancelled') then
        v_step := 'B1';
        v_holder := 'agent';
        v_holder_user := c.owner_id;
      -- B2: Vendor accepts and assigns - until every manpower and equipment line has a named job
      elsif v_open_lines > 0 or (
        exists (select 1 from case_referrals r where r.case_id = p_case and r.status in ('new', 'accepted'))
        and not exists (
          select 1 from partner_deployments d
          where d.case_id = p_case and d.status <> 'cancelled' and d.staff_name is not null)
      ) then
        v_step := 'B2';
        v_holder := case when v_vendor then 'dispatcher' else 'field' end;
        v_holder_user := null;
      -- B3: Confirm assigned person + caregiver_assigned WhatsApp - until every named job is confirmed
      elsif exists (
        select 1 from partner_deployments d
        where d.case_id = p_case and d.status <> 'cancelled'
          and d.staff_name is not null and d.assigned_confirmed_at is null
      ) then
        v_step := 'B3';
        v_holder := 'agent';
        v_holder_user := c.owner_id;
      else
        v_step := 'B3_done';
        v_holder := 'agent';
        v_holder_user := c.owner_id;
      end if;
    end;

  -- Deployment stage sub-steps (every job counts: 20261210090000_case_step_every_job)
  elsif c.stage = 'deployment' then
    declare
      v_code text;  -- provider of the first job not at the patient yet ('' = no provider), vendor jobs first
    begin
      select coalesce(pv.code, '') into v_code
      from partner_deployments d
      left join case_referrals r on r.id = d.referral_id
      left join providers pv on pv.id = r.provider_id
      where d.case_id = p_case and d.status not in ('cancelled', 'returned', 'completed')
        and d.reached_patient_at is null
      order by (coalesce(pv.code, 'SM') in ('', 'SM')), d.created_at
      limit 1;

      -- D1: nothing dispatched yet - pending with Field
      if not exists (select 1 from partner_deployments d where d.case_id = p_case and d.status <> 'cancelled') then
        v_step := 'D1';
        v_holder := 'field';
        v_holder_user := null;
      -- D2: a vendor's person or equipment not at the patient yet - the Dispatcher marks Reached patient
      elsif v_code is not null and v_code not in ('', 'SM') then
        v_step := 'D2';
        v_holder := 'dispatcher';
        v_holder_user := null;
      -- D1: SecondMedic's own visit or delivery not done yet - Field (Doctor for a doctor visit)
      elsif v_code is not null then
        v_step := 'D1';
        v_holder := case when exists (
          select 1 from case_items ci where ci.case_id = p_case and ci.category = 'visit') then 'doctor' else 'field' end;
        v_holder_user := (
          select a.staff_id from assignments a
          where a.case_id = p_case and a.status in ('assigned', 'en_route', 'started', 'checked_in')
          limit 1);
      -- D3: Agent confirms arrival with the family - until every reached job is confirmed
      elsif exists (
        select 1 from partner_deployments d
        where d.case_id = p_case and d.status <> 'cancelled'
          and d.reached_patient_at is not null and d.reached_confirmed_at is null
      ) then
        v_step := 'D3';
        v_holder := 'agent';
        v_holder_user := c.owner_id;
      else
        v_step := 'D3_done';
        v_holder := 'agent';
        v_holder_user := c.owner_id;
      end if;
    end;

$new$;
begin
  d := replace(pg_get_functiondef(v_fn), chr(13) || chr(10), chr(10));
  if position('20261210090000_case_step_every_job' in d) > 0 then
    return; -- already applied
  end if;
  a := position('  -- Booking stage sub-steps' in d);
  b := position('  -- Completion stage sub-steps' in d);
  if a = 0 or b = 0 or b < a then
    raise exception 'case_step_every_job: Booking / Completion markers not found in %', v_fn;
  end if;
  execute left(d, a - 1) || v_new || substr(d, b);
end $patch$;

-- Open cases: steps recomputed with the new rule (manual hand-offs are kept).
do $$
declare r record;
begin
  for r in select id from cases where stage in ('booking', 'deployment') and not coalesce(pending_manual, false) loop
    perform refresh_case_step(r.id);
  end loop;
end $$;
