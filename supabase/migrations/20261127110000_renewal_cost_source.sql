-- renew_service already records a distinct cost snapshot for renewed service lines.
-- Expand the cost-source list for renewal snapshots.
alter table public.case_item_costs
  drop constraint if exists case_item_costs_source_check;

alter table public.case_item_costs
  add constraint case_item_costs_source_check
  check (source in ('auto', 'selected', 'refresh', 'amendment', 'renewal'));
