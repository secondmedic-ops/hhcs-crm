-- The Dispatcher sees and is told about every vendor-served case (decision of 9 Dec 2026).
-- A case the customer accepts goes to Booking and is pending with the Dispatcher at B2 (vendor accepts and assigns a
-- person), but nothing reached the Dispatcher:
--   1. can_see_case() let a Dispatcher see only cases with no lead, a SecondMedic lead, or ones they created or
--      coordinate, so a case served by Book My Medicare or any other vendor (its lead too: referrals_read uses
--      can_see_case) was invisible in the Dispatcher workspace and on the case screen. Now a Dispatcher also sees every
--      case with a vendor (non-SecondMedic) lead and every case pending with the Dispatcher, and the patients of the
--      cases they see (patients_read never listed the Dispatcher, which emptied every lead list for them).
--   2. Nobody was told. A case that becomes pending with the Dispatcher in Booking or later (B2 / D2 / Z1) now notifies
--      the Dispatcher it was handed to (pending_with_user, when an active Dispatcher), else every Dispatcher of the
--      workspace (role notice), like the coordinator hand-off notice (20261209100000). Not repeated when a notice for
--      the same case was written within 2 minutes; not sent to a Dispatcher who moved the case themself.

-- ---------- 1. visibility ----------
-- Patched in place on one line, which reads the same with CRLF (production) and LF (test database) line breaks.
do $$
declare d text := pg_get_functiondef('public.can_see_case(uuid)'::regprocedure);
begin
  if position('Dispatcher: every vendor-served case' in d) > 0 then return; end if;
  if d !~ 'or \(c\.pending_manual and c\.pending_with_user = me\.id\)' then
    raise exception 'dispatcher_sees_vendor_cases: manual hand-off line not found in can_see_case';
  end if;
  execute regexp_replace(d, 'or \(c\.pending_manual and c\.pending_with_user = me\.id\)',
    'or (me.role::text = ''dispatcher'' /* Dispatcher: every vendor-served case */ and (c.pending_with = ''dispatcher'' '
    || 'or exists (select 1 from case_referrals r join providers pv on pv.id = r.provider_id where r.case_id = c.id and pv.code <> ''SM''))) '
    || 'or (c.pending_manual and c.pending_with_user = me.id)');
end $$;

-- patients_read had no Dispatcher at all, so v_referrals (security invoker, joins patients) returned no lead for the
-- Dispatcher, SecondMedic's included, and the case screen had no patient. Now: patients of cases the Dispatcher can see.
drop policy if exists patients_read on patients;
create policy patients_read on patients for select using (
  workspace_id = me_ws() and (
    has_role('agent','coordinator','supervisor','medical_desk','client_manager','client_clinical','telecaller')
    or (has_role('field_staff','phlebotomist','nurse','physiotherapist','icu_nurse','eldercare_attendant','delivery_executive','doctor','provider','dispatcher')
        and exists (select 1 from cases c where c.patient_id = patients.id and can_see_case(c.id)))
    or (has_role('accounts') and exists (select 1 from cases c where c.patient_id = patients.id and can_see_case(c.id)))
    or (has_role('lab_staff') and exists (select 1 from cases c where c.patient_id = patients.id and can_see_case(c.id)))
  )
);

-- ---------- 2. hand-off notice ----------
create or replace function trg_case_pending_dispatcher_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_to uuid;
  v_me uuid := coalesce(app_uid(), '00000000-0000-0000-0000-000000000000'::uuid);
  v_link text := '/cases/' || new.id;
begin
  if new.pending_with is distinct from 'dispatcher' then return null; end if;
  if old.pending_with is not distinct from 'dispatcher' and new.pending_with_user is not distinct from old.pending_with_user then
    return null;
  end if;
  -- vendor steps only: before Booking the Dispatcher is asked to find a vendor (ask_dispatcher_for_vendor's own notice)
  if new.stage::text not in ('booking', 'deployment', 'completion', 'payment', 'closure') then return null; end if;
  -- set_case_task() keeps the previous holder's id (often the agent's): it counts only when it is an active Dispatcher
  select p.id into v_to from profiles p where p.id = new.pending_with_user and p.active and p.role = 'dispatcher';
  if v_to is not null then
    if v_to = v_me then return null; end if;
    if exists (select 1 from notifications n where n.user_id = v_to and n.link = v_link and n.created_at >= now() - interval '2 minutes') then
      return null;
    end if;
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (new.workspace_id, v_to, 'case_handoff', 'Vendor work for you · ' || new.case_no,
            'The case is with you, the Dispatcher. Accept the vendor lead and arrange the service.', v_link);
  else
    if exists (select 1 from profiles p where p.id = v_me and p.role = 'dispatcher') then return null; end if;
    if exists (select 1 from notifications n where n.workspace_id = new.workspace_id and n.user_id is null
                 and n.role = 'dispatcher' and n.link = v_link and n.created_at >= now() - interval '2 minutes') then
      return null;
    end if;
    insert into notifications(workspace_id, role, kind, title, body, link)
    values (new.workspace_id, 'dispatcher', 'case_handoff', 'Vendor work waiting · ' || new.case_no,
            'The case is with the Dispatcher. Accept the vendor lead and arrange the service.', v_link);
  end if;
  return null;
end $$;

drop trigger if exists case_pending_dispatcher_notify on cases;
create trigger case_pending_dispatcher_notify after update of pending_with, pending_with_user on cases
  for each row execute function trg_case_pending_dispatcher_notify();
