-- =====================================================================
-- 20261128190001_branch_addresses_seed.sql
-- Properly seed non-empty branch addresses & pincodes for Mahim and Khar
-- =====================================================================

do $$
begin
  perform rpc_on();

  update workspaces
  set settings = jsonb_set(
    settings,
    '{branch_addresses,Mahim}',
    jsonb_build_object(
      'address', coalesce(nullif(settings->'branch_addresses'->'Mahim'->>'address', ''), 'P. D. Hinduja Hospital, Veer Savarkar Marg, Mahim, Mumbai'),
      'pincode', coalesce(nullif(settings->'branch_addresses'->'Mahim'->>'pincode', ''), '400016')
    ),
    true
  );

  update workspaces
  set settings = jsonb_set(
    settings,
    '{branch_addresses,Khar}',
    jsonb_build_object(
      'address', coalesce(nullif(settings->'branch_addresses'->'Khar'->>'address', ''), 'P. D. Hinduja Hospital, Khar West, Mumbai'),
      'pincode', coalesce(nullif(settings->'branch_addresses'->'Khar'->>'pincode', ''), '400052')
    ),
    true
  );

  -- Backfill open cases where service_location = 'hospital' and pincode is null
  update cases c
  set
    pincode = coalesce(c.pincode, w.settings->'branch_addresses'->c.branch->>'pincode'),
    address = case when c.address is null or c.address = 'P. D. Hinduja Hospital, ' || c.branch then coalesce(w.settings->'branch_addresses'->c.branch->>'address', c.address) else c.address end,
    zone_id = coalesce(c.zone_id, zone_for_pincode(c.workspace_id, coalesce(c.pincode, w.settings->'branch_addresses'->c.branch->>'pincode')))
  from workspaces w
  where c.workspace_id = w.id
    and c.service_location = 'hospital'
    and c.branch is not NULL
    and c.pincode is null;

  perform track_changes();
end $$;
