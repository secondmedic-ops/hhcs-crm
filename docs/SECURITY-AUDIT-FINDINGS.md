# CareDesk CRM — Security audit findings

Scope: source review of `cloudflare/src` (Worker API + webhooks + security), `supabase/migrations` (RLS), and `src` (frontend bundle). Reviewed: RLS on every table, patient-data queries outside `asUser`/`readAsUser`/`asSystem`, API auth + role checks on every route, webhook key checks, secrets in code/bundle, PII in URLs/logs, CORS, rate limits, XSS in rendered text.

## Method

Static source review only. No live/production endpoints were probed and no secrets were extracted. Each finding below names the issue, risk, fix, and file.

## Findings

| # | Issue | Risk | Fix | File |
|---|-------|------|-----|------|
| 1 | Authenticated API requests (`/api/v1/*` after login) had no rate limit. Only unauthenticated / public traffic was rate-limited (`publicRateLimit`). | A compromised or abusive login could hammer `batch`/`data`/`rpc` for enumeration, brute force, or denial of service. | Added a per-user in-memory bucket (`checkUserRateLimit`, 600 req/min/user) applied in the Worker after the session is resolved; public/unauthenticated traffic keeps `publicRateLimit`. Buckets reset each minute and are cleared by `resetRateLimitsForTesting` for tests. | `cloudflare/src/security.ts`, `cloudflare/src/index.ts`, `cloudflare/test/security.test.ts` |
| 2 | Row-level security on tables. | Cross-tenant / cross-case patient data exposure if a table lacked RLS or a policy. | Verified: every table created in `supabase/migrations` enables RLS (`alter table ... enable row level security`) with policies built on `me_ws()` / `has_role()` / `app_uid()` / `can_see_case()`; `anon`/`authenticated` receive no grants and `caredesk_app` is the only user role. No change needed. | `supabase/migrations` (latest `..._investigator_rename.sql` re-runs the enable block); `cloudflare/src/services/data.ts` (`READ`/`WRITE`/`RPC` maps) |
| 3 | API auth and role checks on every route. | Unauthenticated or out-of-role access to patient data. | Verified: `index.ts` rejects unknown paths without a token, verifies the Supabase ES256 JWT (`verifyToken`), then enforces `route.access` via `allows()` before any handler runs; `/api` is the only entry point for data and `src/api.ts` is the only frontend caller. No change needed. | `cloudflare/src/index.ts`, `cloudflare/src/api/routes.ts`, `cloudflare/src/api/auth.ts` |
| 4 | Webhook key checks. | Unverified webhook events could inject call/message data. | Verified: MyOperator webhook (`/webhooks/myoperator`) and AuthKey webhook (`/webhooks/authkey`) are checked with the shared webhook key (`x-webhook-key`, `?key=`, or Basic auth) in `services/myoperator.ts` / `services/authkey.ts`. No change needed. | `cloudflare/src/services/myoperator.ts`, `cloudflare/src/services/authkey.ts` |
| 5 | Secrets or keys in code / frontend bundle. | Key extraction from the bundle. | Verified: no hardcoded `sk_`/`gsk_`/`AIza`/`AKIA`/password values in `src`; keys enter through Supabase Auth, `integration_settings` (app-saved) or Worker secrets (`GEMINI_API_KEY`, `MYOPERATOR_*`, `SMTP_PASSWORD`). The Gemini key is never sent to the browser (`liveCallToken`/`saveLiveTranscript` use one-use REST AuthTokens). No change needed. | `cloudflare/src/services/ai.ts`, `cloudflare/src/services/ai-config.ts`, `src/lib/auth.jsx` |
| 6 | PII in URLs or logs. | Patient identifiers leaking via referrer/logs. | Verified: feedback capability tokens are sent in the JSON body, never the URL (public-feedback reads the token from `window.location.hash` client-side only); API error logs record the route path only, never request bodies or patient data; desktop notification text contains no patient details. No change needed. | `cloudflare/src/index.ts`, `src/pages/PublicFeedback.jsx`, AGENTS.md rules |
| 7 | CORS. | Cross-site reading of API responses by a malicious site. | Verified: `corsOrigin` allows only the Worker's own origin, `APP_URL`, localhost and the Capacitor app origins; `secure()` sets `Access-Control-Allow-Origin` only for allowed origins with `Vary: Origin`. No change needed. | `cloudflare/src/security.ts` |
| 8 | Rate limits. | Brute force / scraping of public endpoints. | Verified: `publicRateLimit` (120 req/min per IP, plus the `PUBLIC_LIMITER` Workers binding) covers unauthenticated traffic and public/feedback endpoints; finding #1 extends this to authenticated users. No further change needed. | `cloudflare/src/security.ts`, `cloudflare/src/index.ts` |
| 9 | XSS in rendered text. | Stored script execution affecting other users. | Verified: no `dangerouslySetInnerHTML`, `eval`, or `new Function` in `cloudflare/src` or `src`; React escapes interpolated text by default; CSP has no `unsafe-inline`/`data:` in `script-src` and `frame-ancestors 'none'`. No change needed. | `cloudflare/src/security.ts` (CSP), `src` (React rendering) |

## Verification

- `cd cloudflare && npx tsc --noEmit` passes.
- `cloudflare/test/security.test.ts` passes (existing CSP/redirect/headers/scanner/rate-limit/CORS tests plus the new per-user rate-limit test).
- `npm test` and `npm run rehearse` run before shipping.
