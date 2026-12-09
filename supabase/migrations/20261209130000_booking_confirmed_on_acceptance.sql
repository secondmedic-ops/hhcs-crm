-- Booking is confirmed by the customer's acceptance (9 Dec 2026).
-- The coordinator has already met the patient at the review (Confirm service) and the customer accepts the quote and
-- Terms (public link or recorded by the agent), which moves the case to Booking. A separate "Confirm booking" step on
-- the case screen (slot, coordinator, confirmation message) was left "Not confirmed" and held the Booking -> Deployment
-- gate ("Confirmation sent to patient" = booking_confirmed_at). Now entering Booking confirms it: booking_confirmed_at
-- = the moment of acceptance, booked_slot = the slot already set, else the preferred slot, else 09:00 IST on the
-- requested start date, else the time of acceptance (the field visit's own time is set when staff are assigned);
-- the Booking panel is removed.
-- confirm_booking() stays for older screens and imports.

create or replace function trg_case_booking_confirm() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.stage = 'booking' and old.stage is distinct from 'booking' and new.booking_confirmed_at is null then
    new.booking_confirmed_at := now();
    new.booked_slot := coalesce(new.booked_slot, new.preferred_slot,
      (new.requested_service_start_on + time '09:00') at time zone 'Asia/Kolkata', now());
  end if;
  return new;
end $$;

-- runs before case_guard (name order), on the same RPC update that changes the stage
drop trigger if exists case_booking_confirm on cases;
create trigger case_booking_confirm before update of stage on cases
  for each row execute function trg_case_booking_confirm();

-- cases already in Booking after the customer accepted
select rpc_on();
update cases set booking_confirmed_at = coalesce(quote_response_at, now()), booked_slot = coalesce(booked_slot, preferred_slot,
       (requested_service_start_on + time '09:00') at time zone 'Asia/Kolkata', quote_response_at, now())
 where stage = 'booking' and booking_confirmed_at is null and quote_response = 'accepted';
