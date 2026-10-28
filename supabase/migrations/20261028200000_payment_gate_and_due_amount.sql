-- Migration: 20261028200000_payment_gate_and_due_amount.sql
-- Change A: No service completion without payment; amount due always current

-- 1. Add billing_type and payment override tracking columns to cases
alter table public.cases add column if not exists billing_type text not null default 'standard';
do $$ begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.cases'::regclass and conname = 'cases_billing_type_check') then
    alter table public.cases add constraint cases_billing_type_check
      check (billing_type in ('standard', 'prepaid', 'credit', 'corporate'));
  end if;
end $$;

alter table public.cases add column if not exists payment_override_at timestamptz;
alter table public.cases add column if not exists payment_override_by uuid references public.profiles(id);
alter table public.cases add column if not exists payment_override_reason text;

-- 2. Single SQL source of truth for case amount due
create or replace function case_amount_due(p_case uuid) returns numeric
language plpgsql stable security definer set search_path = public as $$
declare
  c record;
begin
  select total, amount_collected, payment_status, billing_type, payment_override_at
  into c
  from cases where id = p_case;
  if not found then return 0; end if;

  -- Settled or waived cases have 0 due
  if c.payment_status in ('paid', 'reconciled', 'waived') then
    return 0;
  end if;

  -- Exceptions: prepaid, credit, and corporate billing
  if c.billing_type in ('prepaid', 'credit', 'corporate') then
    return 0;
  end if;

  -- Exception: supervisor override active
  if c.payment_override_at is not null then
    return 0;
  end if;

  -- Total after approved discounts, less confirmed payments
  return greatest(0, round(coalesce(c.total, 0) - coalesce(c.amount_collected, 0), 2));
end $$;

grant execute on function case_amount_due(uuid) to caredesk_app;

-- 3. Extend v_cases view with billing_type, payment_override fields, and amount_due
do $$
declare v_def text;
begin
  if not exists (select 1 from pg_attribute where attrelid = 'v_cases'::regclass and attname = 'amount_due' and not attisdropped) then
    v_def := rtrim(trim(pg_get_viewdef('v_cases'::regclass, true)), ';');
    execute 'create or replace view v_cases with (security_invoker = true) as select previous.*, x.billing_type, x.payment_override_at, x.payment_override_reason, x.amount_due from ('
      || v_def || ') previous left join lateral (select c.billing_type, c.payment_override_at, c.payment_override_reason, case_amount_due(c.id) as amount_due from cases c where c.id = previous.id) x on true';
  end if;
end $$;

grant select on v_cases to caredesk_app;

-- 4. Supervisor override RPC (requires reason, writes to audit log and timeline)
create or replace function override_payment_guard(p_case uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_user uuid := app_uid();
begin
  if not has_role('supervisor') then
    raise exception 'Only supervisors can override payment requirements';
  end if;

  if p_reason is null or trim(p_reason) = '' then
    raise exception 'Override reason is required';
  end if;

  select * into c from cases where id = p_case for update;
  if not found then
    raise exception 'Case not found';
  end if;

  perform rpc_on();
  update cases
  set payment_override_at = now(),
      payment_override_by = v_user,
      payment_override_reason = trim(p_reason)
  where id = p_case;

  perform log_interaction(p_case, 'payment', 'internal',
    'Payment requirement overridden by supervisor: ' || trim(p_reason), null);

  return jsonb_build_object('ok', true, 'case_id', p_case, 'overridden_at', now());
end $$;

grant execute on function override_payment_guard(uuid, text) to caredesk_app;

-- 5. Redefine field_update to enforce payment gate on complete
create or replace function field_update(p_assignment uuid, p_action text, p jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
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
  if not (a.staff_id = app_uid() or has_role('coordinator','supervisor','admin')) then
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
end $$;

grant execute on function field_update(uuid, text, jsonb) to caredesk_app;

-- 6. Keep recalc_case synchronized with payment status
create or replace function recalc_case(p_case uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_sub numeric; c record; v_band numeric; v_total numeric;
begin
  select * into c from cases where id = p_case;
  select coalesce(sum(line_total) filter (where not excluded), 0) into v_sub from case_items where case_id = p_case;
  select discount_band_pct into v_band from workspaces where id = c.workspace_id;
  v_total := v_sub - round(v_sub * c.discount_pct / 100, 2);
  perform rpc_on();
  update cases set subtotal = v_sub,
    discount_amount = round(v_sub * discount_pct / 100, 2),
    total = v_total,
    quote_status = case when quote_status in ('sent') then 'sent'
                        when discount_pct > v_band then quote_status
                        else 'approved' end,
    signoff_at = case when signoff_at is not null and total is distinct from v_total then null else signoff_at end
  where id = p_case;
  if c.signoff_at is not null and c.total is distinct from v_total then
    perform log_interaction(p_case, 'system', 'internal', 'Scope changed after sign-off · new sign-off needed', null);
  end if;
  perform refresh_payment_status(p_case);
end $$;

grant execute on function recalc_case(uuid) to caredesk_app;

-- 7. Refresh change-tracking triggers for all tables
select public.track_changes();
