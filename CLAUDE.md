# CareDesk CRM: notes for Claude

Read `PROJECT.md` first (values, roles, how this project differs from the sb-spring-cf-stack template), then only what the change needs: `docs/schema.md`, `docs/openapi.json` (both generated), the service in `cloudflare/src/services/`, the screen in `src/pages/`.

## Map
- `supabase/migrations/` the only migrator (pipeline step 4). `..._agent_reassign_investigator`: `case_handoffs`, `v_case_handoffs`, `investigator_directory()`, `agent_reassign_investigator(p_case, p_investigator, p_reason)`. `..._investigator_rounds`: `investigator_rounds`, `extra_rounds`, `send_back_to_investigator(p_case, p_note)`, `allow_extra_investigator_round(p_case, p_reason)`, workspace setting `investigator_round_limit`, tests in `cloudflare/test/investigator-rounds.test.mjs`. `..._business_dashboard`: `profiles.business_dashboard` (admin switch), `can_view_business_dashboard()`, `business_dashboard(p_from, p_to, p_branch)`, `set_business_dashboard_share(p_pct)`, screen `/business`, see `docs/BUSINESS-DASHBOARD.md`.

## Rules
- Every request as a user runs in `asUser` / `readAsUser` (role `caredesk_app`, `app_uid()` set). System work (webhooks, cron, email) uses `asSystem`. Never query patient data outside these.
- New table: migration (table, RLS on, policies using `me_ws()` / `has_role()` / `app_uid()`, then `select public.track_changes();`) -> `READ` / `WRITE` in `services/data.ts` -> `SCHEMA` if Worker SQL uses it -> screen. New business action: SQL function in migration -> `RPC` map -> `READ_RPC` if read-only.
- Before shipping: `cd cloudflare && npx tsc --noEmit && npm test && npm run rehearse`, then at the root `npx tsc --noEmit`, `npm run build`, `node scripts/check-api.mjs`, `node scripts/lint.mjs`. Then `SHIP.bat` (or `node scripts/ship.mjs "what changed"`).
