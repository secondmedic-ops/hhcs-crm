-- Outgoing calls ring each user's own phone (user decision, 11 Dec 2026): the one number every outgoing call rang first
-- (Settings > Telephony, set to 8169877166 by ..._outgoing_calls_one_phone) is cleared, so click-to-call and the
-- auto-dialer ring the MyOperator user linked to the login that calls. The setting stays, empty and optional.
update integration_settings set settings = settings - 'outbound_number', updated_at = now()
where provider = 'myoperator' and settings ? 'outbound_number';
