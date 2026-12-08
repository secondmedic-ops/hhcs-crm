-- BMM work moves to Dispatcher: BMM is now only a vendor.
-- Idempotent forward migration.

-- Update all rows
update cases set pending_with = 'dispatcher' where pending_with = 'bmm';

select public.track_changes();
