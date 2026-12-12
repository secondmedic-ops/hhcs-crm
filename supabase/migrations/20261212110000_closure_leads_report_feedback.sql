-- Closure of a vendor-served case (user, 12 Dec 2026: HHC-261209-00003 in Closure with "Report delivered" and "Zero
-- pending referrals" unmet, and no feedback e-mail to the patient).
-- 1. A lead could never count as delivered: provider_fulfilment_ready() wanted one finished job per unit of quantity, but
--    a nursing line priced in shifts has qty = days (7) while one nurse covers them all (one job per line, as the case
--    steps count since 20261210090000_case_step_every_job). So the Dispatcher's "Complete" was refused ("Complete every
--    included service unit ...") and the deployment SLA was never met. Now a manpower line needs staff_count finished
--    jobs (an equipment / bed line still qty units), and, to complete, no job of the lead may still be running; one work
--    order per shift (the portal still allows up to qty) works too.
-- 2. Nobody was told to close the leads: once the service is completed (cases.service_completed_at), a vendor lead whose
--    every job is finished is completed, and a lead that never had a job is cancelled as not used. The same runs when a
--    job ends after that. Closing them starts the service feedback request (request_service_feedback waits for every
--    lead), which the minute cron e-mails to the patient. A lead that still needs work (equipment not returned, an open
--    issue) stays open, and the Closure step Z1 now gives the case to the Dispatcher until it is closed.
-- 3. "Report delivered" was unmet on a case with no lab / ECG / X-ray line (no report exists): it is met there now.
-- In-place patches use single-line patterns (CRLF in some databases). Running it again changes nothing.

create or replace function public.provider_fulfilment_ready(p_referral uuid, p_complete boolean default false)
returns boolean
language sql stable security definer set search_path = public as $$
  select not exists (
   select 1 from case_referrals r join case_items i on i.case_id = r.case_id
   where r.id = p_referral and not i.excluded and (i.vendor_id = r.provider_id or (i.vendor_id is null and i.category = any(r.categories)))
    and (select count(*) from partner_deployments d where d.referral_id = r.id and d.case_item_id = i.id
       and d.portal_managed and not d.issue_open
       and case when p_complete then d.status = 'returned' or (d.status = 'completed' and not d.return_required)
                else d.status in ('installed', 'active', 'completed', 'returned') end)
      -- people for a nurse / attendant line (its qty counts shifts or days), units for equipment and beds
      < case when is_manpower_category(i.category) then greatest(i.staff_count, 1) else i.qty end
  ) and not exists (
   select 1 from partner_deployments d join case_items i on i.id = d.case_item_id
   where d.referral_id = p_referral and d.portal_managed and d.status <> 'cancelled'
     and (d.issue_open or (i.excluded and not (d.status = 'returned' or (d.status = 'completed' and not d.return_required))))
  ) and (not p_complete or not exists (
   -- to complete: no job of the lead still running (or equipment still to come back)
   select 1 from partner_deployments d
   where d.referral_id = p_referral and d.portal_managed and d.status not in ('cancelled', 'returned')
     and not (d.status = 'completed' and not d.return_required)))
$$;

create or replace function public.close_finished_leads(p_case uuid)
returns int
language plpgsql security definer set search_path = public as $$
declare
  r record;
  n int := 0;
begin
  if not exists (select 1 from cases where id = p_case and service_completed_at is not null and stage not in ('closed', 'cancelled')) then
    return 0;
  end if;
  for r in
    select x.id, pv.name from case_referrals x join providers pv on pv.id = x.provider_id
    where x.case_id = p_case and x.fulfilment_managed and x.status not in ('completed', 'declined', 'cancelled')
    order by x.created_at
    for update of x
  loop
    if not exists (select 1 from partner_deployments d where d.referral_id = r.id and d.status <> 'cancelled') then
      update case_referrals set status = 'cancelled', last_note = 'Not used: closed when the service was completed', updated_at = now()
      where id = r.id;
      perform log_interaction(p_case, 'system', 'internal', r.name || ': lead closed, not used (service completed)', null, null,
        jsonb_build_object('referral_id', r.id, 'status', 'cancelled'));
      n := n + 1;
    elsif provider_fulfilment_ready(r.id, true) then
      update case_referrals set status = 'completed', completed_at = now(), accepted_at = coalesce(accepted_at, now()),
        dispatched_at = coalesce(dispatched_at, now()), started_at = coalesce(started_at, now()), updated_at = now()
      where id = r.id;
      perform log_interaction(p_case, 'system', 'internal', r.name || ': service completed (every job finished)', null, null,
        jsonb_build_object('referral_id', r.id, 'status', 'completed'));
      n := n + 1;
    end if;
  end loop;
  return n;
end $$;
revoke all on function public.close_finished_leads(uuid) from public;

create or replace function public.trg_close_finished_leads()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_table_name = 'cases' then
    perform close_finished_leads(new.id);
  elsif new.status is distinct from old.status then
    perform close_finished_leads(new.case_id);
  end if;
  return null;
end $$;
revoke all on function public.trg_close_finished_leads() from public;

drop trigger if exists zw_close_finished_leads on cases;
create trigger zw_close_finished_leads after update of service_completed_at on cases
  for each row when (new.service_completed_at is not null and old.service_completed_at is null)
  execute function trg_close_finished_leads();
drop trigger if exists zw_close_finished_leads on partner_deployments;
create trigger zw_close_finished_leads after update of status on partner_deployments
  for each row execute function trg_close_finished_leads();

-- case_gates(): no lab / ECG / X-ray line means no report to deliver
do $patch$
declare
  d text;
  v_old text := $o$jsonb_build_object('label','Report delivered', 'ok', c.report_status in ('delivered','na')),$o$;
  v_new text := $n$jsonb_build_object('label','Report delivered', 'ok', c.report_status in ('delivered','na') or v_lab = 0),  -- 20261212110000_closure_leads_report_feedback$n$;
begin
  d := replace(pg_get_functiondef('public.case_gates(uuid)'::regprocedure), chr(13) || chr(10), chr(10));
  if position('20261212110000_closure_leads_report_feedback' in d) > 0 then
    return; -- already applied
  end if;
  if (length(d) - length(replace(d, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'closure_leads_report_feedback: Report delivered check not found exactly once in case_gates()';
  end if;
  execute replace(d, v_old, v_new);
end $patch$;

-- Closure step Z1 (Dispatcher): equipment pickup, and now also a vendor lead still open
do $patch$
declare
  v_fn regprocedure := case
    when to_regprocedure('public.case_step_fields(uuid)') is not null
     and pg_get_functiondef('public.case_step_of(uuid)'::regprocedure) like '%case_step_fields%'
    then to_regprocedure('public.case_step_fields(uuid)')
    else to_regprocedure('public.case_step_of(uuid)') end;
  d text;
  v_old text := $o$if exists (select 1 from partner_deployments pd where pd.case_id = p_case and pd.pickup_requested_at is not null and pd.status <> 'returned') then$o$;
  v_new text := $n$if exists (select 1 from partner_deployments pd where pd.case_id = p_case and pd.pickup_requested_at is not null and pd.status <> 'returned')
      or exists (select 1 from case_referrals rr join providers rp on rp.id = rr.provider_id  -- 20261212110000_closure_leads_report_feedback
        where rr.case_id = p_case and rp.code <> 'SM' and rr.status not in ('completed', 'declined', 'cancelled')) then$n$;
begin
  d := replace(pg_get_functiondef(v_fn), chr(13) || chr(10), chr(10));
  if position('20261212110000_closure_leads_report_feedback' in d) > 0 then
    return; -- already applied
  end if;
  if (length(d) - length(replace(d, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'closure_leads_report_feedback: Z1 rule not found exactly once in %', v_fn;
  end if;
  execute replace(d, v_old, v_new);
end $patch$;

-- Open cases whose service is already completed: close their finished leads (this starts the feedback request), then
-- recompute the Closure steps (manual hand-offs are kept).
do $$
declare r record;
begin
  for r in select id from cases where service_completed_at is not null and stage not in ('closed', 'cancelled') loop
    perform close_finished_leads(r.id);
    perform request_service_feedback(r.id);
  end loop;
  for r in select id from cases where stage = 'closure' and not coalesce(pending_manual, false) loop
    perform refresh_case_step(r.id);
  end loop;
end $$;
