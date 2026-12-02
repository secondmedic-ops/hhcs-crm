-- Fix "invalid input syntax for type json" on any cases update.
-- The leftover zx_case_step trigger calls the old trg_case_step() -> refresh_case_step(),
-- which does `s := case_step_of(p_case)` with s jsonb while case_step_of returns a TABLE row
-- -> Postgres tries to cast the row text "(...)" to jsonb -> 22P02.
-- The newer trg_case_step trigger already uses trg_case_step_recompute()/case_step_fields().
-- Drop the broken leftover trigger and make refresh_case_step use case_step_fields() too.

drop trigger if exists zx_case_step on cases;

create or replace function refresh_case_step(p_case uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  c record; v_step text; v_holder text; v_user uuid; v_prev text;
begin
  select id, current_step, pending_with, pending_with_user, pending_manual into c from cases where id = p_case;
  if not found then return; end if;
  select step, holder, holder_user into v_step, v_holder, v_user from case_step_fields(p_case);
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