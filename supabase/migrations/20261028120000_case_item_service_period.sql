-- CareDesk CRM: service period on case items (7, 15, 30 days or custom 1-365 days)
-- Time-based home care products calculate quantity and line total in SQL from the period.
-- End date is inclusive: service_start_on + (period_days - 1).

-- =====================================================================
-- 1a. Columns on case_items
-- =====================================================================
alter table case_items add column if not exists period_days integer;
alter table case_items add column if not exists service_start_on date;
alter table case_items add column if not exists cover_per_day smallint not null default 1;
alter table case_items add column if not exists service_end_on date generated always as (service_start_on + (period_days - 1)) stored;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'case_items_period_days_check') then
    alter table case_items add constraint case_items_period_days_check
      check (period_days is null or period_days between 1 and 365);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'case_items_cover_per_day_check') then
    alter table case_items add constraint case_items_cover_per_day_check
      check (cover_per_day in (1, 2));
  end if;
end $$;

comment on column case_items.period_days is 'Service period in days (1-365) for time-based items; null for per-visit/session items';
comment on column case_items.service_start_on is 'Start date of the service period; defaults to case requested start, expected discharge, or workspace today';
comment on column case_items.cover_per_day is 'Shifts per day for shift-based services: 1 (12-hour cover) or 2 (24-hour cover)';
comment on column case_items.service_end_on is 'Inclusive end date of the service period, generated as service_start_on + period_days - 1';

-- =====================================================================
-- 1b. Helper: period_qty()
-- =====================================================================
create or replace function period_qty(p_unit text, p_category text, p_days int, p_per_day int default 1) returns int
language sql immutable as $$
  select case
    when p_days is null then null
    when unit_key(p_unit) = 'shift' then greatest(1, coalesce(p_per_day, 1)) * p_days
    when unit_key(p_unit) = 'day' then p_days
    when unit_key(p_unit) in ('12 hours', '24 hours') and p_category in ('nursing', 'eldercare', 'caretaker_attendant') then p_days
    when unit_key(p_unit) = 'month' then ceil(p_days / 30.0)::int
  end
$$;

grant execute on function period_qty(text, text, int, int) to caredesk_app;

-- =====================================================================
-- 1c. Replace trg_item_price()
-- =====================================================================
create or replace function trg_item_price() returns trigger
language plpgsql security definer set search_path = public as $$
declare s record; c record;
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
  if new.period_days is not null then
    if new.service_start_on is null then
      new.service_start_on := coalesce(c.requested_service_start_on, c.expected_discharge_on, ws_today(c.workspace_id));
    end if;
    new.qty := period_qty(new.unit, new.category, new.period_days, new.cover_per_day);
    if new.qty is null then
      raise exception '% is not charged by time: enter a quantity instead of a service period', new.service_name;
    end if;
  else
    new.service_start_on := null;
  end if;
  new.line_total := new.unit_price * new.qty;
  return new;
end $$;

-- =====================================================================
-- 1d. New RPC: set_item_period()
-- =====================================================================
create or replace function set_item_period(p_item uuid, p_days int, p_start date default null, p_cover int default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare i record; c record;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  select * into i from case_items where id = p_item;
  if not found or not can_see_case(i.case_id) then raise exception 'Item not found'; end if;
  select * into c from cases where id = i.case_id;
  if c.stage not in ('enquiry','pricing') then raise exception 'Services can only be changed during Enquiry or Pricing'; end if;
  if p_days is not null and (p_days < 1 or p_days > 365) then
    raise exception 'Service period must be 1 to 365 days';
  end if;
  if p_cover is not null and p_cover not in (1, 2) then
    raise exception 'Cover must be 1 or 2 shifts a day';
  end if;

  update case_items
  set period_days = p_days,
      service_start_on = case when p_days is null then null else coalesce(p_start, service_start_on) end,
      cover_per_day = coalesce(p_cover, cover_per_day)
  where id = p_item;

  select * into i from case_items where id = p_item;
  select * into c from cases where id = i.case_id;

  perform log_interaction(i.case_id, 'system', 'internal',
    'Service period: ' || i.service_name || case
      when p_days is null then ' cleared'
      else ' ' || i.period_days || ' days, ' || to_char(i.service_start_on, 'DD Mon YYYY') || ' to ' || to_char(i.service_end_on, 'DD Mon YYYY')
    end, null);

  return jsonb_build_object(
    'item_id', i.id,
    'qty', i.qty,
    'line_total', i.line_total,
    'period_days', i.period_days,
    'service_start_on', i.service_start_on,
    'service_end_on', i.service_end_on,
    'cover_per_day', i.cover_per_day,
    'subtotal', c.subtotal,
    'total', c.total
  );
end $$;

grant execute on function set_item_period(uuid, int, date, int) to caredesk_app;
