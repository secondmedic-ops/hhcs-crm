-- Outgoing calls ring one phone: Settings > Telephony > "Outgoing calls ring this phone" (integration_settings row
-- 'myoperator', key outbound_number). Every click-to-call and auto-dial then rings the MyOperator user with that mobile
-- first, instead of the caller's own linked agent. HHCS starts on 8169877166; change or clear it in Settings > Telephony.
-- Idempotent: a number already saved (or cleared later in the app, which removes the key) is set only when absent.

insert into integration_settings (provider, settings, updated_at)
values ('myoperator', '{"outbound_number": "8169877166"}'::jsonb, now())
on conflict (provider) do nothing;

update integration_settings
   set settings = coalesce(settings, '{}'::jsonb) || '{"outbound_number": "8169877166"}'::jsonb, updated_at = now()
 where provider = 'myoperator'
   and not coalesce(settings, '{}'::jsonb) ? 'outbound_number'
   and not exists (select 1 from integration_settings where provider = 'myoperator_outbound_seeded');

-- Marker so a number cleared in the app is not put back when migrations run again.
insert into integration_settings (provider, settings, updated_at)
values ('myoperator_outbound_seeded', '{}'::jsonb, now())
on conflict (provider) do nothing;
