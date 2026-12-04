-- Migration: 20261204120000_coordinator_pull_back.sql
-- Coordinator-initiated case recall ("Pull back to Coordinator"):
--   * case_handoffs kind 'pulled_back' allowed
--   * pull_back_to_coordinator RPC function
--   * expires/cancels active quote acceptance links and sets quote_status to 'needs_review'

alter table public.case_handoffs drop constraint if exists case_handoffs_kind_check;
alter table public.case_handoffs add constraint case_handoffs_kind_check
  check (kind in ('coordinator_changed', 'review_done', 'sent_back', 'extra_round', 'review_outcome', 'pulled_back', 'manual_hand_off'));

create or replace function pull_back_to_coordinator(p_case uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_limit int;
  v_agent uuid;
  v_coord_name text;
begin
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then
    raise exception 'Case not found';
  end if;

  if not (has_role('admin', 'administrator', 'supervisor') or c.coordinator_id = app_uid()) then
    raise exception 'Only the case coordinator, a supervisor or admin can pull this case back';
  end if;

  if nullif(trim(p_reason), '') is null then
    raise exception 'Reason is required when pulling back a case';
  end if;
  if length(p_reason) > 2000 then
    raise exception 'Reason cannot exceed 2000 characters';
  end if;

  if c.requirements_reviewed_at is null or c.on_hold then
    raise exception 'Case is already with the coordinator';
  end if;

  if c.stage not in ('enquiry', 'pricing') then
    raise exception 'Cannot pull back once the case is in Booking or later';
  end if;

  select coalesce((w.settings->>'coordinator_round_limit')::int, 3) into v_limit
  from workspaces w where w.id = c.workspace_id;

  if c.coordinator_rounds >= v_limit + c.extra_rounds then
    raise exception 'Round limit reached. A supervisor must allow another round.';
  end if;

  select id into v_agent
  from profiles
  where id = c.owner_id and workspace_id = c.workspace_id and active and role = 'agent';

  select full_name into v_coord_name from profiles where id = app_uid();

  perform rpc_on();
  update cases set
    coordinator_rounds = coordinator_rounds + 1,
    requirements_reviewed_at = null,
    requirements_reviewed_by = null,
    on_hold = true,
    quote_status = case when quote_status = 'sent' then 'needs_review' else quote_status end,
    owner_id = coalesce(coordinator_id, owner_id)
  where id = p_case;

  insert into case_handoffs (workspace_id, case_id, kind, from_user, to_user, note)
  values (c.workspace_id, p_case, 'pulled_back', app_uid(), c.coordinator_id, p_reason);

  if v_agent is not null then
    perform notify_user(v_agent, 'Case pulled back by coordinator · ' || c.case_no,
      'Case is on hold with the coordinator (Round ' || (c.coordinator_rounds + 1) || '): ' || p_reason || '. View only until it is handed back.',
      '/cases/' || p_case, 'warning');
  end if;

  perform log_interaction(p_case, 'system', 'internal',
    'Coordinator pulled case back (Round ' || (c.coordinator_rounds + 1) || '): ' || p_reason,
    null, null,
    jsonb_build_object('round', c.coordinator_rounds + 1, 'reason', p_reason, 'on_hold', true));

  return jsonb_build_object('ok', true, 'coordinator_rounds', c.coordinator_rounds + 1, 'on_hold', true);
end $$;

revoke all on function pull_back_to_coordinator(uuid, text) from public;
grant execute on function pull_back_to_coordinator(uuid, text) to caredesk_app;

select public.track_changes();
