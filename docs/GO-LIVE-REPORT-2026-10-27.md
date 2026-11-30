# CareDesk go-live readiness report (27 Oct 2026)

Checked on the evening of 26 Oct 2026 (IST) against `main` at `27a151f`, plus the fixes on branch `claude/nice-galileo-mr667q`. Production was inspected read-only; nothing in production was changed.

## Verdict

**Ready to go live tomorrow**, once this branch is shipped and the actions under "Before go-live" are done. Nothing found blocks the core workflow: in a real browser a case goes from enquiry to closed through every stage gate, and every automated check passes. Seven problems were found and fixed in code (one security, three that would reach patients, two visible to staff, and the background query load that could take the whole app offline).

## What was checked

| Check | Result |
|---|---|
| Typecheck, Worker and frontend (`tsc --noEmit`) | Pass |
| Worker unit and SQL workflow tests (`npm test`) | 45 files, 146 tests pass (4 files new) |
| API rehearsal: the real Worker against a database built from all 81 migrations (`npm run rehearse`) | 517 checks pass |
| Production build, API contract (47 frontend calls), lint | Pass |
| Browser tests (Playwright): case lifecycle, incoming calls by role, smoke | 14 of 14 pass (4 failed before fix 3) |
| Code review of everything changed since 24 Oct (65 files, about 3,350 lines) | Fixes 2 to 5 and 7 below |
| Production database, read-only: migrations, Supabase advisors, Postgres error log (24 h), minute cron, AI summaries, calls, webhooks, callbacks, query volume, logins | Fixes 1 and 6, and the findings below |

Migrations: production has all 77 repository migrations applied, in order, so the four new ones apply cleanly with `supabase db push`.

## Fixed on this branch

### 1. Security: Supabase's public API could run 72 database functions

- **Cause.** `20261008100300_caredesk_rls` took EXECUTE away from PUBLIC with `alter default privileges in schema public ...`. Postgres cannot remove a global default with a per-schema one, so every function created after 8 Oct was executable by PUBLIC, which includes Supabase's `anon` and `authenticated` roles.
- **Impact.** The Supabase Data API (PostgREST 14) is running, so anyone with the public browser key could call these functions at `/rest/v1/rpc/...`. 62 are `SECURITY DEFINER` (they run as the owner and skip row-level security). Most refuse an unknown caller, but 13 check no identity at all, for example `callback_connected`, `callback_retry`, `advance_stage` and `journey_of` (each needs a record id). Tables and views were correctly closed.
- **Misuse.** None seen: the edge log has no `/rest/v1` or `/graphql/v1` request in the last 24 hours.
- **Fix.** `20261026190000_close_public_function_execute.sql` fixes the global default and revokes EXECUTE from PUBLIC, `anon` and `authenticated`. The Worker (`caredesk_app`) keeps its own grants; no function needed PUBLIC for it (checked in production).
- **Test.** `cloudflare/test/function-grants.test.mjs`: no function executable through PUBLIC, now or for functions added by later migrations. It lists the same 72 functions without the fix.

### 2. Callbacks: a long auto-dialled call led to a second call to the patient

- **Cause.** Production receives no MyOperator webhooks (see "Before go-live", item 2), so a CareDesk dial stays `ringing` until the call log lists it, and MyOperator lists a call only after it ends. The minute cron closes any call still `ringing` after 2 minutes as `failed`, and 5 minutes after the attempt `autodial_claim` puts its callback back in the queue (or marks it `unreachable` on the last attempt). When the call ends and the log shows it connected, the call becomes `completed`, but the callback was no longer `in_progress`, so it was left queued.
- **Impact.** Any auto-dialler call longer than 5 minutes: the patient is called again about an hour later (retry gap with the current settings: 2 attempts in 60 minutes), or is reported unreachable in the MIS although they were reached. The auto-dialler is on in production. No outbound call has run past 5 minutes yet (90th percentile talk time is 80 s), which is why it has not been seen.
- **Fix.** `20261026190200_callback_late_connection.sql`: when a callback's own latest call is confirmed connected (talk time 20 s or more), a `pending` or `unreachable` callback becomes `reached` (SLA met, no further dial, note on the callback). Everything else in `callback_call_ended` is unchanged.
- **Test.** `cloudflare/test/callback-late-connection.test.mjs` replays the production sequence: re-queued then confirmed, last attempt marked unreachable then confirmed, and a short drop-off that must stay queued.
- **Not fixable in code while webhooks are missing.** Without them CareDesk cannot tell a dial in progress from one that was never placed (the agent did not answer the ring on their own phone): MyOperator lists neither until the call ends, and usually never lists the second. So from 2 minutes into a click-to-call (5 minutes for an auto-dialled one) the agent looks free, and the auto-dialler can ring the agent's phone with the next callback mid-call; the screen shows the call as failed until its log entry arrives. Any time limit chosen in code would either keep this or block agents who simply missed a ring. Turning on the webhooks removes it.

### 3. Desktop notifications for calls and assignments (staff in a background tab)

- **Cause.** Commit `1a9fc20` (26 Oct, 17:25, in a commit titled "AI call summary ...") sent every device notification through the Capacitor plugin meant for the Android app, falling back to the browser only if the plugin failed to load. It always loads in a browser, so desktop users got Capacitor's generic web stand-in.
- **Impact.** Clicking the notification did not open CareDesk or the call; a call notification stayed on screen after the call ended or was dismissed; ids were the first character of the record id (about 16 values), so a later call or case-assignment notice could silently replace an earlier one without alerting.
- **Fix.** `src/lib/call-alerts.js`: the plugin is used only inside the Android app (`Capacitor.isNativePlatform()`); browsers use the Notification API again (click opens the call, closes on call end, re-alerts per call). Android ids are now a stable hash of the record id, and a failed schedule no longer throws.
- **Test.** The 12 incoming-call browser tests pass; 4 failed before the fix.

### 4. Post-service follow-up could message patients at night

- **Cause.** The follow-up added today (`20261026161000`) fires exactly 3 days after service completion, at any hour.
- **Impact.** A service completed at 23:30 sends the patient WhatsApp and e-mail at 23:30 saying "our Care investigator will connect with you today", and puts a callback in the investigator's queue in the middle of the night.
- **Fix.** `20261026190100_cron_minute_followup_hours_stale_calls.sql`: the minute cron claims a due follow-up only from 09:00 to 19:00 IST (anything due overnight goes at 09:00). The "Trigger follow-up now" button is unchanged.
- **Test.** Added to `cloudflare/test/patient-followup.test.mjs` (08:59 no, 09:00 yes, 18:59 yes, 19:00 no, 02:30 no).

### 5. Garbled character on the patient timeline

- **Cause.** Commit `172c531` (26 Oct) wrote `Â·` instead of `·` in the timeline line for every call ("Outbound call completed Â· answered in 12 s").
- **Fix.** `cloudflare/src/services/myoperator.ts`; `20261026190300_timeline_middle_dot.sql` repairs the 12 timeline rows already saved in production. No other garbled text was found in the code, templates, notifications or call notes.

### 6. Query budget: the minute cron's database queries more than halved

- **Cause.** The Cloudflare account's Hyperdrive free plan allows 100,000 queries a day, shared with SM ERP and SM-HBD-CRM; past it every screen shows "Database is unavailable" until 05:30 IST. Measured in production tonight with nobody signed in, CareDesk's minute cron sent 25 to 30 queries a minute (about 39,000 a day, 1,440 runs). Much of it was overhead: steps run in transactions of their own (4 extra queries each), a sweep that can no longer match anything (`mo-sync.ts`, superseded by the 2-minute sweep since 23 Oct), and a one-off repair of old "audio too short" AI failures that ran every minute although no such rows are left (processCall marks them itself now).
- **Fix.** The 2-minute sweep of calls left ringing is now a step inside `cron_minute` (the rule in CLAUDE.md for minute-cron steps; same statement, same place in the minute); the dead sweep and the finished repair are removed; the AI short / long call skip is one statement instead of a transaction.
- **Result.** An idle minute now costs **12 queries instead of 27**, about 17,300 a day instead of 38,900 (-56%).
- **Test.** `cloudflare/test/cron-query-budget.test.ts` runs the real scheduled handler against a database built from the migrations, counts every query it sends (BEGIN / COMMIT included), fails above 12, and checks the stale-call sweep still closes a call left ringing.

### 7. Post-service follow-up WhatsApp was always plain text

- **Cause.** Three days after the service the patient is usually outside WhatsApp's 24-hour window, where plain text is refused. Every other WhatsApp send uses the template's approved WABA name (Settings > Templates); the follow-up did not.
- **Fix.** `cloudflare/src/services/patient-followup.ts` sends T-11 as its WABA template when one is named, else as text (as before). Test: `cloudflare/test/patient-followup-delivery.test.ts`. To use it, see "Before go-live", item 5.

## Before go-live (actions for you)

1. **Ship this branch.** Merge `claude/nice-galileo-mr667q` into `main` and run `SHIP.bat`. Four migrations, all idempotent and additive; no downtime.
2. **Turn on MyOperator webhooks (most important).** Production has never received a MyOperator webhook: all 64 call events so far came from the call-log sync, and a "No MyOperator call events" alert fired today. Calls are still recorded, but only after they end (5 to 60 s later), so there is no pop-up while a call is ringing, and the mid-call problem under fix 2 remains. In the MyOperator panel, point the v2 webhook (with `call.ringing`), InCall and AfterCall at `https://hhcs-caredesk.secondmedichost.workers.dev/webhooks/myoperator` with the webhook key (see Settings > Telephony), then make one test call and check that Settings > Telephony shows it.
3. **Query budget.** After fix 6 the idle cron uses about 17,000 of the 100,000 daily queries; staff use during testing added about 20,000 a day, and a full team all day will add several times that, on a budget shared with two other apps. Recommended: move the Cloudflare account to Workers Paid (USD 5 a month; no daily Hyperdrive limit, more CPU per request). If not, watch Cloudflare > Hyperdrive > Metrics during the first day.
4. **Staff readiness.**
   - Of 18 active logins, 7 signed in during the last 7 days. Neither agent, the investigator, the medical desk login nor the two Hinduja logins has. Have each person sign in once today (password resets via Settings > Users).
   - Only 3 logins are linked to a MyOperator user (one agent, one supervisor, the administrator). The investigator and the second agent cannot click-to-call or take auto-dialled callbacks until linked (Settings > Telephony; dialling also links automatically when the MyOperator user has the same e-mail or phone).
   - Click-to-call and the auto-dialler ring the agent's own phone first. 17 dials in the last 7 days were never placed because that ring was not answered (13 of them auto-dialled). Agents need their MyOperator phone with them while marked Available.
5. **WhatsApp template for the follow-up.** Register T-11 (Post-Service Patient Follow-up) as a WhatsApp template in MyOperator / Meta and enter its approved name in Settings > Templates > T-11 > WABA template name. Until then the follow-up WhatsApp is usually refused (logged); the e-mail and the investigator callback still go. Note for every WhatsApp template in the app: the sender passes the template name only, so register templates without variables, or the variables need adding to the sender.

## Decisions to confirm (not blocking)

- **Field app shows patient phone numbers.** Today's change (`27a151f`) lets field staff, including Book My Medicare delivery staff, see and call the patient and caller numbers; until today the field app deliberately hid them. Confirm with Hinduja (Data Fiduciary under the DPDP Act).
- **Call recordings go to Groq.** Production's AI key is a Groq key, so call recordings are uploaded to Groq (USA) for transcription and summary. Confirm Hinduja has approved Groq as a sub-processor, or switch the key back to Gemini in Settings.
- **Two-factor sign-in.** No user has enrolled TOTP. Recommended at least for administrator, platform admin, supervisors and the Hinduja logins. Also turn on "Leaked password protection" in Supabase > Authentication.

## Later (hygiene)

- The minute cron still reads `integration_settings` four times (MyOperator, call-log sync state, AI, AI pause). One read would save about 4,300 queries a day; it touches the settings caches of four modules, so it is better done after launch.
- Supabase performance advisor: 108 foreign keys without an index and 36 duplicate permissive policies. No effect at today's volume; review after a month of data.
- WhatsApp sending assumes a 2-digit country code; numbers outside India would be split wrongly.
- The Workers AI fallback added today needs an `ai` binding in `wrangler.jsonc`; without it, it never runs (harmless).
- The browser tests are not part of the ship pipeline; add `npx playwright test` to `ship.yml` so a change like the one behind fix 3 is caught before it ships.
- Good news: the retired Workers on the old Cloudflare accounts are no longer running the cron against this database (only the current Worker's cron statements increase).

## Production snapshot (27 Oct 2026, about 00:15 IST)

- Minute cron: running every minute, current Worker only, call-log sync last OK a minute earlier.
- Postgres error log, last 24 h: no runtime errors.
- AI call summaries, last 7 days: 18 done, 1 skipped (too short), 0 failed.
- Calls, last 2 days: inbound 10 answered, 3 missed; outbound 2 completed, 5 not connected.
- Callbacks: none waiting.
- Post-service follow-ups: 1 scheduled (29 Oct, 15:47 IST, inside the new 09:00 to 19:00 window).
