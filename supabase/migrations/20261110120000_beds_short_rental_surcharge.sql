-- Short rental rule for rented products: equipment AND beds.
-- 30 days or more: pro-rated rate-card price (monthly / 30 x days), no extra.
-- Under 30 days: pro-rated price + 15%. 18% GST is added on the case total by recalc_case.
-- Only change from 20261103160000: the category test now includes 'beds' (beds were billed a full month with no 15%).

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

  if new.category in ('equipment','beds') and new.period_days is not null then
    if new.service_start_on is null then
      new.service_start_on := coalesce(c.requested_service_start_on, c.expected_discharge_on, ws_today(c.workspace_id));
    end if;
    new.qty := greatest(1, coalesce(new.staff_count * period_qty(new.unit, new.category, new.period_days, new.cover_per_day), 1));
    -- Rental: a monthly price covers 30 days (unless quoted by day)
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

-- Re-price bed lines on quotes still being built (not sent, not signed off); the item trigger recalculates the case.
update case_items ci set period_days = ci.period_days
from cases c
where c.id = ci.case_id and ci.category = 'beds' and ci.period_days is not null
  and c.stage in ('enquiry','pricing') and c.quote_status is distinct from 'sent' and c.signoff_at is null;
