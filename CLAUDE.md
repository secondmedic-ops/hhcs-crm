# CareDesk CRM: notes for Claude

Read `PROJECT.md` first (values, roles, how this project differs from the sb-spring-cf-stack template), then only what the change needs: `docs/schema.md`, `docs/openapi.json` (both generated), the service in `cloudflare/src/services/`, the screen in `src/pages/`.

## Map
- `supabase/migrations/` the only migrator (pipeline step 4). `..._agent_reassign_coordinator`: `case_handoffs`, `v_case_handoffs`, `coordinator_directory()`, `agent_reassign_coordinator(p_case, p_coordinator, p_reason)` (intake agent, case owner, supervisor or admin; enquiry or pricing stage only; hand-off audit log), tests in `cloudflare/test/agent-reassign.test.mjs`.

## Rules
- Every request as a user runs in `asUser` / `readAsUser` (role `caredesk_app`, `app_uid()` set). System work (webhooks, cron, email) uses `asSystem`. Never query patient data outside these.
- New table: migration (table, RLS on, policies using `me_ws()` / `has_role()` / `app_uid()`, then `select public.track_changes();`) -> `READ` / `WRITE` in `services/data.ts` -> `SCHEMA` if Worker SQL uses it -> screen. New business action: SQL function in migration -> `RPC` map -> `READ_RPC` if read-only.
- Before shipping: `cd cloudflare && npx tsc --noEmit && npm test && npm run rehearse`, then at the root `npx tsc --noEmit`, `npm run build`, `node scripts/check-api.mjs`, `node scripts/lint.mjs`. Then `SHIP.bat` (or `node scripts/ship.mjs "what changed"`).
