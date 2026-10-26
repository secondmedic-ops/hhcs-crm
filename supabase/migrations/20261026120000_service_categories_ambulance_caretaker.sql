-- Rate card: Ambulance, Caretaker / Attendant and Elder care each have their own service category
-- (the Agent console "Service category" list groups products by services.category).
--   * AMBULANCE leaves "other" for "ambulance".
--   * CARETAKER-* and ATTEND-* leave "eldercare" for "caretaker_attendant"; ELDER-CARE stays "eldercare".
-- Existing case lines keep the category they were priced with; Book My Medicare already serves both new categories.

update services set category = 'ambulance'
 where code = 'AMBULANCE' and category <> 'ambulance';

update services set category = 'caretaker_attendant'
 where (code like 'CARETAKER%' or code like 'ATTEND%') and category = 'eldercare';
