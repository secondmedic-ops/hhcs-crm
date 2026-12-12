-- A collected payment waiting for reconciliation is the case coordinator's (user, 12 Dec 2026: HHC-261209-00003 sat in
-- Payment with "Reconciled against gateway / bank" unmet while it showed "pending with agent" (Y1_done), and an agent
-- cannot reconcile: reconcile_payment() is coordinator / supervisor only, so nobody was told).
-- New Payment sub-step Y3 "Reconcile payment": nothing left to collect, no payment override, total above zero, the
-- payment status not yet reconciled / waived (the gate's own rule) and a payment still unreconciled (a corporate / credit
-- case with no payment is not sent) -> pending with the case coordinator. Becoming
-- pending_with = 'coordinator' fires the hand-off notice and push (case_pending_coordinator_notify; all coordinators when
-- the case has none). Reconciling (or waiving) moves it to Y1_done with the agent, who moves the case to Closure.
-- Patched in place in case_step_of() (production) or case_step_fields() (database built from the migrations), one line;
-- running it again changes nothing.

do $patch$
declare
  v_fn regprocedure := case
    when to_regprocedure('public.case_step_fields(uuid)') is not null
     and pg_get_functiondef('public.case_step_of(uuid)'::regprocedure) like '%case_step_fields%'
    then to_regprocedure('public.case_step_fields(uuid)')
    else to_regprocedure('public.case_step_of(uuid)') end;
  d text;
  v_old text := $o$elsif c.payment_override_at is not null then$o$;
  v_new text := $n$elsif c.payment_override_at is null and c.total > 0 and c.payment_status not in ('reconciled', 'waived')
      and exists (select 1 from payments py where py.case_id = p_case and not py.reconciled) then
      -- Y3: Reconcile payment - pending with Coordinator (20261212100000_payment_reconcile_to_coordinator)
      v_step := 'Y3';
      v_holder := 'coordinator';
      v_holder_user := c.coordinator_id;
    $n$;
begin
  d := replace(pg_get_functiondef(v_fn), chr(13) || chr(10), chr(10));
  if position('20261212100000_payment_reconcile_to_coordinator' in d) > 0 then
    return; -- already applied
  end if;
  if (length(d) - length(replace(d, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'payment_reconcile_to_coordinator: payment override line not found exactly once in %', v_fn;
  end if;
  execute replace(d, v_old, v_new || v_old);
end $patch$;

-- Open Payment cases: steps recomputed (manual hand-offs are kept).
do $$
declare r record;
begin
  for r in select id from cases where stage = 'payment' and not coalesce(pending_manual, false) loop
    perform refresh_case_step(r.id);
  end loop;
end $$;
