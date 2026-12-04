-- Fix: Case "Pending with" showing coordinator after review.
-- Cause: trg_case_step was a BEFORE UPDATE trigger calling trg_case_step_recompute(),
-- which read cases table while it still held old values.
-- Fix: Recreate trg_case_step as AFTER UPDATE calling refresh_case_step(new.id),
-- and repair stuck cases.

create or replace function refresh_case_step(p_case uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  c record; v_step text; v_holder text; v_user uuid; v_prev text;
begin
  select id, current_step, pending_with, pending_with_user, pending_manual into c from cases where id = p_case;
  if not found then return; end if;

  select j->>'step', j->>'holder', coalesce(j->>'holder_user', j->>'user')::uuid
    into v_step, v_holder, v_user
  from (select to_jsonb(s) as j from case_step_of(p_case) s limit 1) x;

  if c.pending_manual and v_step is not distinct from c.current_step then return; end if;
  if v_step is not distinct from c.current_step and v_holder is not distinct from c.pending_with
     and v_user is not distinct from c.pending_with_user and not c.pending_manual then return; end if;
  v_prev := current_setting('app.rpc', true);
  perform rpc_on();
  update cases set current_step = v_step, pending_with = v_holder, pending_with_user = v_user, pending_manual = false,
    pending_since = case when v_holder is null then null
                         when v_step is distinct from c.current_step or v_holder is distinct from c.pending_with
                              or v_user is distinct from c.pending_with_user then now()
                         else pending_since end
   where id = p_case;
  perform set_config('app.rpc', coalesce(v_prev, ''), true);
end $$;

drop trigger if exists trg_case_step on cases;

create or replace function trg_case_step_after() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if pg_trigger_depth() > 1 then return null; end if;
  perform refresh_case_step(new.id);
  return null;
end $$;

create trigger trg_case_step
  after update on cases
  for each row
  execute function trg_case_step_after();

-- Repair stored values once
select refresh_case_step(id) from cases where stage not in ('closed','cancelled');
