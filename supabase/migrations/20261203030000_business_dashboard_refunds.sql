-- =====================================================================
-- 20261203030000_business_dashboard_refunds.sql
-- Business dashboard: adds a Refund card (completed / pending refunds) and
-- the record_refund() RPC so ops can pay money back to a patient.
--
-- Refunds:
--   * completed = refund payments (mode = 'refund', amount stored negative)
--     recorded in the selected period, same branch filter as the other tiles.
--     Count of cases + total refunded (shown as a positive amount).
--   * pending = money still owed back to patients as of today, ignoring the
--     date range (like Outstanding): cancelled cases with net collected > 0,
--     plus any case where net collected > total (overpaid).
--     Owed = net collected (cancelled) or net collected - total (overpaid).
--     Listed largest first: case no, branch, collected, refund due, days waiting.
--
-- Collection is unchanged except refunds are left out of "payments received"
-- (a refund is money given back, not money collected).
-- Expand only, idempotent. Keeps everything business_dashboard() returns today.
-- =====================================================================

create or replace function record_refund(p_case uuid, p_amount numeric, p_reason text, p_txn text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  c record;
  v uuid;
  v_rcpt text;
begin
  if not is_ops() then raise exception 'Not allowed'; end if;
  select * into c from cases where id = p_case;
  if not found then raise exception 'Case not found'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Refund amount must be greater than zero'; end if;
  if coalesce(c.amount_collected, 0) < p_amount then
    raise exception 'Refund of ₹% exceeds net collected ₹% on this case', p_amount, coalesce(c.amount_collected, 0);
  end if;
  v_rcpt := 'RFND-' || replace(c.case_no, '-', '') || '-' || (select count(*) + 1 from payments where case_id = p_case and mode = 'refund');
  insert into payments(workspace_id, case_id, amount, mode, txn_ref, receipt_no, collected_by)
  values (c.workspace_id, p_case, -p_amount, 'refund', p_txn, v_rcpt, app_uid()) returning id into v;
  perform refresh_payment_status(p_case);
  perform log_interaction(p_case, 'payment', 'internal', 'Refund ₹' || p_amount || ' · ' || coalesce(nullif(trim(p_reason), ''), 'No reason given'), null, coalesce('Txn ' || p_txn, 'Refund receipt ' || v_rcpt));
  return v;
end $$;
revoke all on function record_refund(uuid, numeric, text, text) from public;
grant execute on function record_refund(uuid, numeric, text, text) to caredesk_app;

create or replace function business_dashboard(p_from date default null, p_to date default null, p_branch text default null)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_ws uuid := me_ws();
  v_tz text;
  v_today date;
  v_from date;
  v_to date;
  v_branch text := nullif(trim(p_branch), '');
  v_share numeric;
  v_res jsonb;
begin
  if not can_view_business_dashboard() then
    raise exception 'The Business dashboard is not enabled for your login' using errcode = 'P0001';
  end if;

  select coalesce(timezone, 'Asia/Kolkata'), nullif(settings ->> 'hinduja_margin_share_pct', '')::numeric
    into v_tz, v_share from workspaces where id = v_ws;
  v_today := (now() at time zone v_tz)::date;
  v_from := coalesce(p_from, date_trunc('month', v_today)::date);
  v_to := least(coalesce(p_to, v_today), v_today);
  if v_from > v_to then v_from := v_to; end if;
  if v_to - v_from > 366 then v_from := v_to - 366; end if;

  with
  -- cases opened in the period
  cs as (
    select c.id, c.stage, c.quote_response, c.created_at,
           (c.created_at at time zone v_tz)::date d,
           coalesce(nullif(trim(c.quote_decline_reason), ''), nullif(trim(c.cancel_reason), ''), 'No reason given') reason,
           (c.stage = 'cancelled' or coalesce(c.quote_response, '') = 'declined') stopped
      from cases c
     where c.workspace_id = v_ws
       and (c.created_at at time zone v_tz)::date between v_from and v_to
       and (v_branch is null or c.branch = v_branch)),
  case_tot as (
    select count(*) total,
           count(*) filter (where not stopped and stage <> 'closed') ongoing,
           count(*) filter (where stage = 'closed' and not stopped) closed,
           count(*) filter (where stopped) stopped,
           count(*) filter (where stage = 'cancelled') cancelled,
           count(*) filter (where coalesce(quote_response, '') = 'declined' and stage <> 'cancelled') declined
      from cs),
  ongoing_stage as (
    select stage::text stage, count(*) n from cs where not stopped and stage <> 'closed' group by stage),
  stop_reason as (
    select reason, count(*) n from cs where stopped group by reason order by count(*) desc, reason limit 6),
  daily as (
    select g::date d, (select count(*) from cs where cs.d = g::date) n
      from generate_series(v_from, v_to, interval '1 day') g),
  -- bookings confirmed in the period (margin and top services)
  bk as (
    select c.id from cases c
     where c.workspace_id = v_ws and c.booking_confirmed_at is not null and c.stage <> 'cancelled'
       and (c.booking_confirmed_at at time zone v_tz)::date between v_from and v_to
       and (v_branch is null or c.branch = v_branch)),
  ml as (
    select bk.id case_id, l.*, coalesce(l.provider_id, ci.vendor_id) vendor
      from bk cross join lateral margin_lines(bk.id) l
      left join case_items ci on ci.id = l.item_id
     where l.included),
  b2c as (
    select count(distinct case_id) bookings, coalesce(sum(net_selling), 0) net_selling,
           count(*) filter (where cost_status <> 'ok') incomplete_lines,
           count(*) filter (where cost_basis = 'default_share') assumed_lines,
           coalesce(sum(net_selling) filter (where cost_status = 'ok'), 0) costed_net,
           coalesce(sum(buying_total) filter (where cost_status = 'ok'), 0) buying,
           coalesce(sum(margin) filter (where cost_status = 'ok'), 0) margin
      from ml),
  vend as (
    select ml.vendor, coalesce(pv.name, 'Vendor not chosen') vendor_name, pv.code vendor_code,
           count(distinct ml.case_id) bookings,
           coalesce(sum(ml.net_selling) filter (where ml.cost_status = 'ok'), 0) net_selling,
           coalesce(sum(ml.buying_total) filter (where ml.cost_status = 'ok'), 0) buying,
           coalesce(sum(ml.margin) filter (where ml.cost_status = 'ok'), 0) margin,
           count(*) filter (where ml.cost_basis = 'default_share') assumed_lines
      from ml left join providers pv on pv.id = ml.vendor
     group by ml.vendor, pv.name, pv.code),
  vend_split as (
    select v.*,
           case when v.net_selling <> 0 then round(v.margin * 100 / v.net_selling, 2) end margin_pct,
           case when v_share is not null then round(v.margin * v_share / 100, 2) end hinduja_margin,
           v.margin - coalesce(round(v.margin * v_share / 100, 2), 0) sm_margin
      from vend v),
  top_services as (
    select coalesce(service_name, 'Unnamed service') service, count(distinct case_id) bookings, sum(qty) qty,
           coalesce(sum(net_selling), 0) revenue
      from ml group by coalesce(service_name, 'Unnamed service')
     order by sum(net_selling) desc nulls last, count(distinct case_id) desc limit 8),
  -- money collected in the period (refunds are money given back, not received: they stay out of Collection)
  pay as (
    select p.amount, p.mode, p.destination_account, (p.collected_at at time zone v_tz)::date d
      from payments p join cases c on c.id = p.case_id
     where p.workspace_id = v_ws
       and p.mode <> 'refund'
       and (p.collected_at at time zone v_tz)::date between v_from and v_to
       and (v_branch is null or c.branch = v_branch)),
  pay_mode as (select coalesce(mode, 'other') mode, sum(amount) amount, count(*) n from pay group by coalesce(mode, 'other') order by sum(amount) desc),
  pay_daily as (select g::date d, coalesce((select sum(amount) from pay where pay.d = g::date), 0) amount
                  from generate_series(v_from, v_to, interval '1 day') g),
  -- refunds completed in the period
  rf_pay as (
    select p.id, p.case_id, p.amount, p.txn_ref, (p.collected_at at time zone v_tz)::date d, p.collected_at
      from payments p join cases c on c.id = p.case_id
     where p.workspace_id = v_ws
       and p.mode = 'refund'
       and (p.collected_at at time zone v_tz)::date between v_from and v_to
       and (v_branch is null or c.branch = v_branch)),
  rf_completed as (
    select count(distinct case_id) cases, coalesce(sum(-amount), 0) amount from rf_pay),
  rf_completed_list as (
    select p.case_id id, c.case_no, c.branch, -p.amount amount, p.txn_ref, to_char((p.collected_at at time zone v_tz), 'DD Mon') d
      from rf_pay p join cases c on c.id = p.case_id
     order by p.collected_at desc limit 8),
  -- pending refunds: money still owed back to patients as of today (ignores the date range)
  pend as (
    select c.id, c.case_no, c.branch, c.amount_collected collected, c.total,
           case when c.stage = 'cancelled' then c.amount_collected else c.amount_collected - c.total end due,
           greatest(v_today - (c.updated_at at time zone v_tz)::date, 0) age_days
      from cases c
     where c.workspace_id = v_ws and c.amount_collected > 0
       and (c.stage = 'cancelled' or c.amount_collected > c.total)
       and (v_branch is null or c.branch = v_branch)),
  rf_pending as (select count(*) cases, coalesce(sum(due), 0) amount from pend),
  rf_pending_list as (
    select id, case_no, branch, collected, due, age_days from pend order by due desc, case_no limit 8),
  -- what patients still owe today, on every confirmed booking (not limited to the period)
  owe as (
    select c.id, c.case_no, c.branch, c.total, c.amount_collected,
           greatest(c.total - c.amount_collected, 0) due,
           v_today - (c.booking_confirmed_at at time zone v_tz)::date age_days
      from cases c
     where c.workspace_id = v_ws and c.booking_confirmed_at is not null and c.stage <> 'cancelled'
       and c.total - c.amount_collected > 0.004
       and (v_branch is null or c.branch = v_branch)),
  owe_age as (
    select b.label, b.ord, coalesce(sum(o.due), 0) amount, count(o.id) n
      from (values ('0-30 days', 1, 0, 30), ('31-60 days', 2, 31, 60), ('61-90 days', 3, 61, 90), ('Over 90 days', 4, 91, 100000))
             b(label, ord, lo, hi)
      left join owe o on o.age_days between b.lo and b.hi
     group by b.label, b.ord order by b.ord),
  owe_top as (select id, case_no, branch, total, amount_collected collected, due, age_days from owe order by due desc limit 8)
  select jsonb_build_object(
    'from', v_from, 'to', v_to, 'today', v_today, 'branch', v_branch, 'timezone', v_tz,
    'branches', coalesce((select jsonb_agg(b order by b) from (
        select distinct branch b from cases where workspace_id = v_ws and nullif(trim(branch), '') is not null) x), '[]'::jsonb),
    'cases', (select to_jsonb(t) from case_tot t),
    'cases_daily', coalesce((select jsonb_agg(jsonb_build_object('d', to_char(d, 'DD Mon'), 'n', n) order by d) from daily), '[]'::jsonb),
    'ongoing_by_stage', coalesce((select jsonb_agg(jsonb_build_object('stage', stage, 'n', n) order by array_position(
        array['enquiry','pricing','booking','deployment','completion','payment','closure'], stage)) from ongoing_stage), '[]'::jsonb),
    'stop_reasons', coalesce((select jsonb_agg(jsonb_build_object('reason', reason, 'n', n)) from stop_reason), '[]'::jsonb),
    'margin', (select jsonb_build_object(
        'bookings', bookings, 'b2c_net_selling', net_selling, 'costed_net', costed_net, 'b2b_buying', buying,
        'margin', margin, 'margin_pct', case when costed_net <> 0 then round(margin * 100 / costed_net, 2) end,
        'incomplete_lines', incomplete_lines, 'assumed_lines', assumed_lines,
        'hinduja_share_pct', v_share,
        'hinduja_margin', case when v_share is not null then (select coalesce(sum(hinduja_margin), 0) from vend_split) end,
        'sm_margin', (select coalesce(sum(sm_margin), 0) from vend_split)) from b2c),
    'vendors', coalesce((select jsonb_agg(jsonb_build_object('vendor_id', vendor, 'vendor', vendor_name, 'code', vendor_code,
        'bookings', bookings, 'net_selling', net_selling, 'buying', buying, 'margin', margin, 'margin_pct', margin_pct,
        'hinduja_margin', hinduja_margin, 'sm_margin', sm_margin, 'assumed_lines', assumed_lines) order by margin desc) from vend_split), '[]'::jsonb),
    'top_services', coalesce((select jsonb_agg(to_jsonb(t)) from top_services t), '[]'::jsonb),
    'collection', jsonb_build_object(
        'amount', (select coalesce(sum(amount), 0) from pay),
        'payments', (select count(*) from pay),
        'to_hinduja', (select coalesce(sum(amount), 0) from pay where destination_account = 'HHC_HINDUJA'),
        'to_secondmedic', (select coalesce(sum(amount), 0) from pay where destination_account = 'HHC_SECONDMEDIC'),
        'by_mode', coalesce((select jsonb_agg(to_jsonb(m)) from pay_mode m), '[]'::jsonb),
        'daily', coalesce((select jsonb_agg(jsonb_build_object('d', to_char(d, 'DD Mon'), 'amount', amount) order by d) from pay_daily), '[]'::jsonb)),
    'outstanding', jsonb_build_object(
        'amount', (select coalesce(sum(due), 0) from owe),
        'cases', (select count(*) from owe),
        'ageing', coalesce((select jsonb_agg(jsonb_build_object('label', label, 'amount', amount, 'n', n) order by ord) from owe_age), '[]'::jsonb),
        'top', coalesce((select jsonb_agg(to_jsonb(t) order by t.due desc) from owe_top t), '[]'::jsonb)),
    'refunds', jsonb_build_object(
        'completed', jsonb_build_object(
          'cases', (select cases from rf_completed),
          'amount', (select amount from rf_completed),
          'list', coalesce((select jsonb_agg(to_jsonb(t) order by t.d desc nulls last) from rf_completed_list t), '[]'::jsonb)),
        'pending', jsonb_build_object(
          'cases', (select cases from rf_pending),
          'amount', (select amount from rf_pending),
          'list', coalesce((select jsonb_agg(to_jsonb(t) order by t.due desc) from rf_pending_list t), '[]'::jsonb)))
  ) into v_res;

  return v_res;
end $$;

revoke all on function business_dashboard(date, date, text) from public;
grant execute on function business_dashboard(date, date, text) to caredesk_app;
