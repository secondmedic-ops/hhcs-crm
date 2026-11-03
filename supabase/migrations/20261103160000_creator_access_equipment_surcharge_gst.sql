-- Migration: 20261103130000_creator_access_equipment_surcharge_gst.sql
-- 1. Fix enquiry ownership & access (creator enforcement, can_see_case creator access)
-- 2. Scope live dashboard & activated cases to creator for coordinator/staff roles
-- 3. Medical equipment rental surcharge (15% for duration < 30 days)
-- 4. Apply GST (18%) at final quotation / bill stage across all items
-- 5. Mandatory caller relationship validation with explicit text when 'other' is chosen

-- ---------- Schema additions ----------
alter table cases add column if not exists tax_amount numeric(10,2) not null default 0;
alter table case_items add column if not exists surcharge numeric(10,2) not null default 0;

-- ---------- Visibility (can_see_case) ----------
create or replace function can_see_case(p_case uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from profiles me join cases c on c.id = p_case and c.workspace_id = me.workspace_id
    where me.id = app_uid() and me.active and (
      me.role::text in ('supervisor','medical_desk','client_manager','client_clinical','administrator')
      or (me.role::text in ('coordinator','agent','telecaller') and c.created_by = me.id)
      or (me.role::text = 'coordinator' and (
            not exists (select 1 from case_referrals r where r.case_id = c.id and r.status <> 'cancelled')
            or exists (select 1 from case_referrals r join providers pv on pv.id = r.provider_id
                        where r.case_id = c.id and pv.code = 'SM' and r.status <> 'cancelled')))
      or (me.role::text in ('coordinator','field_staff','nurse','doctor','physiotherapist') and (
            c.coordinator_id = me.id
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
    ))
$$;
grant execute on function can_see_case(uuid) to caredesk_app;

-- ---------- create_enquiry ----------
create or replace function create_enquiry(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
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
  v_dm_mobile text;
  v_spoke_with text;
  v_val_status text;
  v_rel text;
  v_days jsonb := coalesce(p->'service_days', '{}'::jsonb);
  v_it jsonb;
begin
  if not (is_ops() or is_service() or (current_setting('app.doctor_intake', true) = 'on' and has_role('ward_doctor')) or current_setting('app.email_intake', true) = 'on') then
    raise exception 'Not allowed for your role';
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

  -- Caller relation: if provided, 'other' requires explicit specification
  v_rel := nullif(trim(p->>'caller_relation'), '');
  if lower(v_rel) = 'other' then
    raise exception 'Please specify the relationship when Other is selected';
  end if;

  v_source := coalesce(nullif(p->>'source_channel',''), 'phone');
  v_subtype := case when v_source = 'referral' then nullif(trim(p->>'referral_subtype'), '') else null end;
  v_care_type := coalesce(nullif(trim(p->>'care_type'), ''), 'standard');
  v_disp := coalesce(nullif(trim(p->>'intake_disposition'), ''), case when v_care_type = 'post_discharge' then 'requirement_captured' else null end);
  v_act := coalesce(nullif(trim(p->>'action_taken'), ''), 'Case created');
  v_dm_name := coalesce(nullif(trim(p->>'decision_maker_name'), ''), nullif(trim(p->>'caller_name'), ''));
  v_dm_rel := coalesce(nullif(trim(p->>'decision_maker_relation'), ''), v_rel);
  v_dm_mobile := coalesce(norm_mobile(nullif(p->>'decision_maker_mobile', '')), norm_mobile(nullif(p->>'caller_mobile', '')));
  v_spoke_with := nullif(trim(p->>'spoke_with'), '');
  v_val_status := case when v_care_type = 'post_discharge' then 'pending' else 'not_required' end;

  -- Only link patient from call if agent did not supply explicit patient name/details
  if nullif(p->'patient'->>'patient_id','') is null
     and nullif(p->'patient'->>'mobile','') is null
     and nullif(trim(p->'patient'->>'full_name'),'') is null
     and nullif(p->>'call_id','') is not null then
    p := jsonb_set(p, '{patient,patient_id}', coalesce(to_jsonb((select patient_id from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws)), 'null'::jsonb));
  end if;

  -- new caller on a linked call: take the number from the call record when no mobile is typed.
  if nullif(p->'patient'->>'patient_id','') is null
     and nullif(p->'patient'->>'mobile','') is null
     and nullif(p->>'call_id','') is not null
     and (nullif(trim(p->'patient'->>'full_name'),'') is null
          or (select patient_id from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws) is null) then
    p := jsonb_set(p, '{patient,mobile}', coalesce(to_jsonb((select customer_number from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws)), 'null'::jsonb));
  end if;

  if nullif(p->>'caller_mobile','') is null and nullif(p->>'call_id','') is not null then
    p := p || jsonb_build_object('caller_mobile', (select customer_number from calls where id = (p->>'call_id')::uuid and workspace_id = v_ws));
  end if;

  -- branch: as chosen, else the IVR department of the call when it names a branch
  v_branch := nullif(trim(p->>'branch'), '');
  if v_branch is null and nullif(p->>'call_id','') is not null then
    select b into v_branch from calls cl, workspaces w, jsonb_array_elements_text(coalesce(w.settings->'branches', '[]'::jsonb)) b
     where cl.id = (p->>'call_id')::uuid and w.id = cl.workspace_id and cl.department ilike '%' || b || '%' limit 1;
  end if;

  v_pat := upsert_patient(p->'patient' || jsonb_build_object('workspace_id', v_ws));
  if (p->>'consent')::boolean then
    update patients set consent_verbal_at = coalesce(consent_verbal_at, now()),
                        consent_verbal_call_id = coalesce(nullif(p->>'call_id','')::uuid, consent_verbal_call_id)
    where id = v_pat;
  end if;

  perform set_config('app.routing', 'off', true);
  -- Insert case with explicit created_by = app_uid() (server-side authenticated identity)
  insert into cases(workspace_id, patient_id, caller_name, caller_relation, caller_mobile, source_channel, referral_subtype, priority,
                    services_requested, clinical_notes, additional_info, branch, preferred_slot, address, pincode, owner_id,
                    expected_discharge_on, requested_service_start_on, requested_service_end_on, intake_disposition, action_taken,
                    care_type, decision_maker_name, decision_maker_relation, decision_maker_mobile, spoke_with,
                    hospital_name, hospital_building, hospital_floor, hospital_block, hospital_ward, hospital_room, hospital_bed,
                    treating_doctor, validation_status, created_by)
  values (v_ws, v_pat, nullif(p->>'caller_name',''), v_rel, norm_mobile(nullif(p->>'caller_mobile','')),
          v_source, v_subtype, coalesce(nullif(p->>'priority',''),'routine'),
          nullif(p->>'services_requested',''), nullif(p->>'clinical_notes',''), nullif(p->>'additional_info',''), v_branch,
          nullif(p->>'preferred_slot','')::timestamptz,
          nullif(p->'patient'->>'address',''), nullif(p->'patient'->>'pincode',''),
          case when current_setting('app.doctor_intake', true) = 'on' then null else coalesce(nullif(p->>'owner_id','')::uuid, app_uid()) end,
          v_discharge, v_start, v_end, v_disp, v_act,
          v_care_type, v_dm_name, v_dm_rel, v_dm_mobile, v_spoke_with,
          nullif(trim(p->>'hospital_name'),''), nullif(trim(p->>'hospital_building'),''), nullif(trim(p->>'hospital_floor'),''),
          nullif(trim(p->>'hospital_block'),''), nullif(trim(p->>'hospital_ward'),''), nullif(trim(p->>'hospital_room'),''),
          nullif(trim(p->>'hospital_bed'),''), nullif(trim(p->>'treating_doctor'),''), v_val_status, app_uid())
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
          greatest(1, coalesce((v_it->>'staff_count')::int, 1)),
          nullif(v_it->>'period_days', '')::int,
          greatest(1, coalesce((v_it->>'qty')::int, 1))
        );
      end if;
    end loop;
  -- Fallback: legacy p->'service_ids' array
  elsif p ? 'service_ids' and jsonb_typeof(p->'service_ids') = 'array' then
    insert into case_items(case_id, service_id, period_days)
    select v_case, ids.sid,
           case when period_qty(sv.unit, sv.category, (v_days->>ids.sid::text)::int, 1) is not null then (v_days->>ids.sid::text)::int end
    from (select distinct (x.value #>> '{}')::uuid as sid from jsonb_array_elements(p->'service_ids') x where nullif(x.value #>> '{}', '') is not null) ids
    left join services sv on sv.id = ids.sid;
  end if;

  perform set_config('app.routing', 'on', true);
  perform route_case(v_case);
  perform recalc_case(v_case);

  return jsonb_build_object('case_id', v_case, 'case_no', v_no, 'patient_id', v_pat);
end $$;
grant execute on function create_enquiry(jsonb) to caredesk_app;

-- ---------- trg_item_price() ----------
create or replace function trg_item_price() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  s record;
  c record;
  v_base_rental numeric;
  v_surcharge numeric;
begin
  select * into c from cases where id = new.case_id;
  if c.stage not in ('enquiry','pricing') and not is_service() then
    raise exception 'Services can only be changed during Enquiry or Pricing';
  end if;
  if tg_op = 'INSERT' or new.service_id is distinct from old.service_id or current_setting('app.price_refresh', true) = 'on' then
    select * into s from services where id = new.service_id and workspace_id = c.workspace_id and active;
    if not found then raise exception 'Service is not on the approved rate card'; end if;
    new.unit_price := s.price;          -- any client-supplied price is ignored
    new.service_code := s.code; new.service_name := s.name; new.category := s.category;
    new.unit := s.unit; new.price_version := s.version; new.price_tax_basis := s.tax_basis; new.priced_at := now();
  else
    new.unit_price := old.unit_price; new.service_code := old.service_code; new.service_name := old.service_name;
    new.category := old.category; new.unit := old.unit; new.price_version := old.price_version;
    new.price_tax_basis := old.price_tax_basis; new.priced_at := old.priced_at;
  end if;

  new.staff_count := greatest(1, coalesce(new.staff_count, 1));

  if new.category = 'equipment' and new.period_days is not null then
    if new.service_start_on is null then
      new.service_start_on := coalesce(c.requested_service_start_on, c.expected_discharge_on, ws_today(c.workspace_id));
    end if;
    new.qty := greatest(1, coalesce(new.staff_count * period_qty(new.unit, new.category, new.period_days, new.cover_per_day), 1));
    -- Medical equipment rental: base price is for 30 days (unless quoted by day)
    if unit_key(new.unit) = 'day' then
      v_base_rental := new.unit_price * new.qty;
    else
      v_base_rental := round((new.unit_price / 30.0) * new.period_days, 2) * new.staff_count;
    end if;
    if new.period_days < 30 then
      v_surcharge := round(v_base_rental * 0.15, 2);
    else
      v_surcharge := 0;
    end if;
    new.surcharge := v_surcharge;
    new.line_total := v_base_rental + v_surcharge;
  else
    new.surcharge := 0;
    if new.period_days is not null then
      if new.service_start_on is null then
        new.service_start_on := coalesce(c.requested_service_start_on, c.expected_discharge_on, ws_today(c.workspace_id));
      end if;
      new.qty := new.staff_count * period_qty(new.unit, new.category, new.period_days, new.cover_per_day);
      if new.qty is null then
        raise exception '% is not charged by time: enter a quantity instead of a service period', new.service_name;
      end if;
    else
      new.service_start_on := null;
      new.qty := coalesce(new.qty, new.staff_count, 1);
    end if;
    new.line_total := new.unit_price * new.qty;
  end if;
  return new;
end $$;

-- ---------- recalc_case ----------
create or replace function recalc_case(p_case uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_sub numeric;
  v_disc numeric;
  v_taxable numeric;
  v_tax numeric;
  v_total numeric;
  v_band numeric;
  c record;
begin
  select * into c from cases where id = p_case;
  select coalesce(sum(line_total) filter (where not excluded), 0) into v_sub from case_items where case_id = p_case;
  select discount_band_pct into v_band from workspaces where id = c.workspace_id;
  v_disc := round(v_sub * c.discount_pct / 100, 2);
  v_taxable := v_sub - v_disc;
  v_tax := round(v_taxable * 0.18, 2);
  v_total := v_taxable + v_tax;
  perform rpc_on();
  update cases set
    subtotal = v_sub,
    discount_amount = v_disc,
    tax_amount = v_tax,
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

-- ---------- dashboard_kpis ----------
create or replace function dashboard_kpis(p_from timestamptz, p_to timestamptz) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  r jsonb;
  v_is_senior boolean := has_role('supervisor','medical_desk','client_manager','client_clinical','administrator','admin');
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
      from cases where workspace_id = v_ws and created_at between p_from and p_to
        and (v_is_senior or created_by = app_uid())),
    'bookings', (select count(*) from cases where workspace_id = v_ws and booking_confirmed_at between p_from and p_to
      and (v_is_senior or created_by = app_uid())),
    'stages', (select coalesce(jsonb_object_agg(stage, n), '{}'::jsonb) from (
        select stage, count(*) as n from cases where workspace_id = v_ws and stage not in ('closed','cancelled')
          and (v_is_senior or created_by = app_uid()) group by stage) s),
    'in_progress', (select count(*) from cases where workspace_id = v_ws and stage in ('deployment','completion')
      and (v_is_senior or created_by = app_uid())),
    'delayed', (select count(*) from cases where workspace_id = v_ws and stage not in ('closed','cancelled') and sla_state = 'breached'
      and (v_is_senior or created_by = app_uid())),
    'at_risk', (select count(*) from cases where workspace_id = v_ws and stage not in ('closed','cancelled') and sla_state = 'at_risk'
      and (v_is_senior or created_by = app_uid())),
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
      from cases where workspace_id = v_ws and (v_is_senior or created_by = app_uid())),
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
        where c.workspace_id = v_ws and c.created_at between p_from and p_to
          and (v_is_senior or c.created_by = app_uid()) group by 1 order by 2 desc) x),
    'by_service', (select coalesce(jsonb_agg(x), '[]'::jsonb) from (
        select i.category, count(*) as items, coalesce(sum(i.line_total),0) as value
        from case_items i join cases c on c.id = i.case_id
        where c.workspace_id = v_ws and c.created_at between p_from and p_to
          and (v_is_senior or c.created_by = app_uid()) group by 1 order by 3 desc) x),
    'by_channel', (select coalesce(jsonb_object_agg(source_channel, n), '{}'::jsonb) from (
        select source_channel, count(*) as n from cases where workspace_id = v_ws and created_at between p_from and p_to
          and (v_is_senior or created_by = app_uid()) group by 1) x),
    'hourly', (select coalesce(jsonb_agg(x order by x.h), '[]'::jsonb) from (
        select extract(hour from started_at at time zone 'Asia/Kolkata')::int as h, count(*) as calls,
               count(*) filter (where status in ('missed','abandoned')) as missed
        from calls where workspace_id = v_ws and started_at between p_from and p_to group by 1) x),
    'generated_at', now()
  ) into r;
  return r;
end $$;
grant execute on function dashboard_kpis(timestamptz, timestamptz) to caredesk_app;

-- ---------- activated_cases_dashboard ----------
create or replace function activated_cases_dashboard(
  p_from timestamptz default null,
  p_to timestamptz default null,
  p_range text default null,
  p_period_label text default null
) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  v_tz text;
  v_from timestamptz;
  v_to timestamptz;
  v_can_margin boolean;
  v_is_senior boolean := has_role('supervisor','medical_desk','client_manager','client_clinical','administrator','admin');
  v_res jsonb;
begin
  if not (has_role('coordinator','supervisor','administrator','client_manager','client_clinical','admin','agent','telecaller','field_staff','nurse','doctor','physiotherapist')) then
    raise exception 'Not allowed for your role';
  end if;

  select coalesce(timezone, 'Asia/Kolkata') into v_tz from workspaces where id = v_ws;
  v_can_margin := has_role('coordinator','supervisor','administrator','admin')
               or exists (
                 select 1 from cases c
                 where c.workspace_id = v_ws and can_see_case_margin(c.id, app_uid())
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
      and (v_is_senior or c.created_by = app_uid())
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
      can_see_case_margin(f.id, app_uid()) as allowed,
      case when can_see_case_margin(f.id, app_uid()) then
        coalesce((select sum(ml.margin) filter (where ml.cost_status = 'ok') from margin_lines(f.id) ml where ml.included), 0)
      else null end as case_margin,
      case when can_see_case_margin(f.id, app_uid()) then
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
end $$;
grant execute on function activated_cases_dashboard(timestamptz, timestamptz, text, text) to caredesk_app;

-- ---------- v_cases view update ----------
drop view if exists v_cases;
create view v_cases with (security_invoker = true) as
select c.*,
  p.full_name   as patient_name,
  p.age         as patient_age,
  p.gender      as patient_gender,
  case when has_role('agent') then mask_mobile(p.mobile) else p.mobile end as patient_mobile,
  case when has_role('agent') then mask_mobile(c.caller_mobile) else c.caller_mobile end as caller_mobile_display,
  p.locality    as patient_locality,
  p.landmark    as patient_landmark,
  p.lat         as patient_lat,
  p.lng         as patient_lng,
  p.consent_verbal_at, p.consent_digital_at,
  z.name        as zone_name,
  o.full_name   as owner_name,
  o.agent_code  as owner_code,
  co.full_name  as coordinator_name,
  (select string_agg(i.service_name, ', ' order by i.created_at) from case_items i where i.case_id = c.id and not i.excluded) as service_names,
  (select string_agg(distinct i.category, ',') from case_items i where i.case_id = c.id and not i.excluded) as service_categories,
  (select min(t.due_at) from sla_timers t where t.case_id = c.id and t.status = 'running') as next_sla_due,
  (select t.policy_key from sla_timers t where t.case_id = c.id and t.status = 'running' order by t.due_at limit 1) as next_sla_key,
  (select count(*) from escalations e where e.case_id = c.id and e.status <> 'resolved') as open_escalations,
  (select count(*) from complaints k where k.case_id = c.id and k.status in ('open','acknowledged')) as open_complaints,
  (select string_agg(pv.name, ', ' order by pv.code desc) from case_referrals r join providers pv on pv.id = r.provider_id
    where r.case_id = c.id and r.status <> 'cancelled') as provider_names,
  (select jsonb_agg(jsonb_build_object('provider', pv.name, 'code', pv.code, 'status', r.status) order by pv.code desc)
     from case_referrals r join providers pv on pv.id = r.provider_id where r.case_id = c.id and r.status <> 'cancelled') as providers_status,
  (select count(*) from case_items i where i.case_id = c.id and i.recommended) as items_recommended,
  (select count(*) from case_items i where i.case_id = c.id and not i.excluded) as items_agreed,
  case when has_role('agent') then mask_mobile(c.decision_maker_mobile) else c.decision_maker_mobile end as decision_maker_mobile_display
from cases c
join patients p on p.id = c.patient_id
left join zones z on z.id = c.zone_id
left join profiles o on o.id = c.owner_id
left join profiles co on co.id = c.coordinator_id;

grant select on v_cases to caredesk_app;

-- Reinstall change tracking trigger
select public.track_changes();


-- Update set_discount to compute tax_amount and total with 18% GST
create or replace function set_discount(p_case uuid, p_pct numeric, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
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
    perform notify_role(c.workspace_id, 'client_manager', 'Discount approval needed · ' || c.case_no,
       p_pct || '% requested (band ' || v_band || '%)', '/approvals', 'warn');
    perform log_interaction(p_case, 'system', 'internal', 'Quote blocked: ' || p_pct || '% exceeds approved band of ' || v_band || '% · approval requested', p_reason);
    return jsonb_build_object('status','pending_approval','approval_id', v_appr);
  end if;
  perform log_interaction(p_case, 'system', 'internal', 'Discount set to ' || p_pct || '% (within band)', p_reason);
  return jsonb_build_object('status','approved');
end $$;

grant execute on function set_discount(uuid, numeric, text) to caredesk_app;


-- Update case_margins to reconcile pre-tax net selling against (c.total - c.tax_amount)
create or replace function case_margins(p_case uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c cases; v_lines jsonb; v_tot jsonb; v_hist jsonb; v_today date;
begin
  if not has_role('supervisor','coordinator') then raise exception 'Not allowed for your role'; end if;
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
end $$;
grant execute on function case_margins(uuid) to caredesk_app;


-- Update dashboard_kpis with creator scoping for non-senior roles
create or replace function dashboard_kpis(p_from timestamptz, p_to timestamptz) returns jsonb
language plpgsql stable security definer set search_path = public as $$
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
      from cases where workspace_id = v_ws and (is_senior or created_by = v_uid) and created_at between p_from and p_to),
    'bookings', (select count(*) from cases where workspace_id = v_ws and (is_senior or created_by = v_uid) and booking_confirmed_at between p_from and p_to),
    'stages', (select coalesce(jsonb_object_agg(stage, n), '{}'::jsonb) from (
        select stage, count(*) as n from cases where workspace_id = v_ws and (is_senior or created_by = v_uid) and stage not in ('closed','cancelled') group by stage) s),
    'in_progress', (select count(*) from cases where workspace_id = v_ws and (is_senior or created_by = v_uid) and stage in ('deployment','completion')),
    'delayed', (select count(*) from cases where workspace_id = v_ws and (is_senior or created_by = v_uid) and stage not in ('closed','cancelled') and sla_state = 'breached'),
    'at_risk', (select count(*) from cases where workspace_id = v_ws and (is_senior or created_by = v_uid) and stage not in ('closed','cancelled') and sla_state = 'at_risk'),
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
      from cases where workspace_id = v_ws and (is_senior or created_by = v_uid)),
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
        where c.workspace_id = v_ws and (is_senior or c.created_by = v_uid) and c.created_at between p_from and p_to group by 1 order by 2 desc) x),
    'by_service', (select coalesce(jsonb_agg(x), '[]'::jsonb) from (
        select i.category, count(*) as items, coalesce(sum(i.line_total),0) as value
        from case_items i join cases c on c.id = i.case_id
        where c.workspace_id = v_ws and (is_senior or c.created_by = v_uid) and c.created_at between p_from and p_to group by 1 order by 3 desc) x),
    'by_channel', (select coalesce(jsonb_object_agg(source_channel, n), '{}'::jsonb) from (
        select source_channel, count(*) as n from cases where workspace_id = v_ws and (is_senior or created_by = v_uid) and created_at between p_from and p_to group by 1) x),
    'hourly', (select coalesce(jsonb_agg(x order by x.h), '[]'::jsonb) from (
        select extract(hour from started_at at time zone 'Asia/Kolkata')::int as h, count(*) as calls,
               count(*) filter (where status in ('missed','abandoned')) as missed
        from calls where workspace_id = v_ws and started_at between p_from and p_to group by 1) x),
    'generated_at', now()
  ) into r;
  return r;
end $$;

grant execute on function dashboard_kpis(timestamptz, timestamptz) to caredesk_app;
