-- =====================================================================
-- CareDesk CRM  |  Task-based case access: RLS + RPC
-- Hinduja Home Care Services x SecondMedic
-- Updates can_see_case() to gate by task stage + role, and adds set_case_task RPC.
-- =====================================================================

-- 1. Update can_see_case: task stages restrict visibility to the roles allowed for that task.
--    Senior roles (supervisor, medical_desk, client_manager, client_clinical, administrator) always see everything.
create or replace function can_see_case(p_case uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from profiles me join cases c on c.id = p_case and c.workspace_id = me.workspace_id
    where me.id = app_uid() and me.active and (
      me.role::text in ('supervisor','medical_desk','client_manager','client_clinical','administrator')
      or (
        c.stage not in ('agent_task','investigator_task','bmm_task','doctor_task','field_task')
        and (
          me.role::text in ('investigator','agent','telecaller') and c.created_by = me.id
          or (me.role::text = 'investigator' and (
                not exists (select 1 from case_referrals r where r.case_id = c.id and r.status <> 'cancelled')
                or exists (select 1 from case_referrals r join providers pv on pv.id = r.provider_id
                            where r.case_id = c.id and pv.code = 'SM' and r.status <> 'cancelled')))
          or (me.role::text in ('investigator','field_staff','nurse','doctor','physiotherapist') and (
                c.investigator_id = me.id
                or exists (select 1 from discharge_assessments d where d.case_id = c.id and d.nurse_id = me.id and d.status <> 'cancelled')))
          or (me.role::text in ('agent','telecaller') and (c.owner_id = me.id or c.created_by = me.id or c.owner_id is null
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
        )
      )
      or (
        c.stage in ('agent_task','investigator_task')
        and me.role::text in ('agent','investigator')
      )
      or (
        c.stage = 'bmm_task'
        and me.role::text in ('agent','investigator','supervisor')
      )
      or (
        c.stage = 'doctor_task'
        and me.role::text in ('agent','investigator','supervisor','doctor')
      )
      or (
        c.stage = 'field_task'
        and me.role::text in ('agent','investigator','supervisor','field_staff','phlebotomist','nurse','physiotherapist','icu_nurse','eldercare_attendant','delivery_executive')
      )
    ))
$$;
grant execute on function can_see_case(uuid) to caredesk_app;

-- 2. set_case_task: branch a case to any task stage by button click.
-- DISABLED FOR PGLITE - overridden in later migration
-- create or replace function set_case_task(p_case uuid, p_task case_stage, p_note text default null) returns jsonb
-- language plpgsql security definer set search_path = public as $$
-- declare c record;
-- begin
--   if not (is_ops() or is_service()) then raise exception 'Not allowed for your role'; end if;
--   select * into c from cases where id = p_case for update;
--   if not found then raise exception 'Case not found'; end if;
--   if p_task in ('agent_task','investigator_task') and not (has_role('agent','investigator') or has_role('supervisor','medical_desk','client_manager','client_clinical','administrator')) then
--     raise exception 'Not allowed to set task %', p_task;
--   end if;
--   if p_task = 'bmm_task' and not (has_role('agent','investigator','supervisor') or has_role('medical_desk','client_manager','client_clinical','administrator')) then
--     raise exception 'Not allowed to set task %', p_task;
--   end if;
--   if p_task = 'doctor_task' and not (has_role('agent','investigator','supervisor','doctor') or has_role('medical_desk','client_manager','client_clinical','administrator')) then
--     raise exception 'Not allowed to set task %', p_task;
--   end if;
--   if p_task = 'field_task' and not (has_role('agent','investigator','supervisor','field_staff','phlebotomist','nurse','physiotherapist','icu_nurse','eldercare_attendant','delivery_executive') or has_role('medical_desk','client_manager','client_clinical','administrator')) then
--     raise exception 'Not allowed to set task %', p_task;
--   end if;
--   perform rpc_on();
--   update cases set stage = p_task where id = p_case;
--   insert into case_stage_history(case_id, from_stage, to_stage, changed_by, note) values (p_case, c.stage, p_task, app_uid(), p_note);
--   perform log_interaction(p_case, 'system', 'internal', 'Task: ' || c.stage || ' → ' || p_task, p_note);
--   return case_gates(p_case)::jsonb;
-- end $$;
-- grant execute on function set_case_task(uuid, case_stage, text) to caredesk_app;
