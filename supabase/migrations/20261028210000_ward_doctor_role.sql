-- =====================================================================
-- CareDesk CRM  |  New role: ward_doctor (Hospital doctor)
--   A hospital doctor examines an admitted patient on the hospital ward and raises
--   home-care requirements for post-discharge care directly in CareDesk.
--   Postgres enum values cannot be added and referenced in the same transaction,
--   so the enum value is added here and used in subsequent migrations.
-- =====================================================================

alter type app_role add value if not exists 'ward_doctor';

