# CareDesk go-live readiness report (27 Oct 2026)

Checked on the evening of 26 Oct 2026 (IST) against `main` at `27a151f`, plus the fixes on branch `claude/nice-galileo-mr667q`. Production was inspected read-only; nothing in production was changed.

## Verdict

**Ready to go live tomorrow**, once this branch is shipped and the four actions under "Before go-live" are done. Nothing found blocks the core workflow: in a real browser a case goes from enquiry to closed through every stage gate, and every automated check passes. Five defects were found and fixed (one security, two that would reach patients, two visible to staff).

## What was checked

| Check | Result |
|---|---|
| Typecheck, Worker and frontend (`tsc --noEmit`) | Pass |
| Worker unit and SQL workflow tests (`npm test`) | 43 files, 143 tests pass (2 files new) |
| API rehearsal: the real Worker against a database built from all 81 migrations (`npm run rehearse`) | 517 checks pass |
| Production build, API contract (47 frontend calls), lint | Pass |
| Browser tests (Playwright): case lifecycle, incoming calls by role, smoke | 14 of 14 pass (4 failed before fix 3) |
| Code review of everything changed since 24 Oct (65 files, about 3,350 lines) | 5 defects, fixed below |
| Production database, read-only: migrations, Supabase advisors, Postgres error log (24 h), minute cron, AI summaries, calls, webhooks, callbacks, query volume, logins | Findings below |

Migrations: production has all 77 repository migrations applied, in order, so the four new ones apply cleanly with `supabase db push`.

## Fixed on this branch

### 1. Security: Supabase's public API could run 72 database functions

- **Cause.** `20261008100300_caredesk_rls` took EXECUTE away from PUBLIC with `alter default privileges in schema public ...`. Postgres cannot remove a global default with a per-schema one, so every function created after 8 Oct was executable by PUBLIC, which includes Supabase's `anon` and `authenticated` roles.
- **Impact.** The Supabase Data API (PostgREST 14) is running, so anyone with the public browser key could call these functions at `/rest/v1/rpc/...`. 62 are `SECURITY DEFINER` (they run as the owner and skip row-level security). Most refuse an unknown caller, but 13 check no identity at all, for example `callback_connected`, `callback_retry`, `advance_stage` and `journey_of` (each needs a record id). Tables and views were correctly closed.
- **Misuse.** None seen: the edge log has no `/rest/v1` or `/graphql/v1` request in the last 24 hours.
- **Fix.** `20261026190000_close_public_function_execute.sql` fixes the global default and revokes EXECUTE from PUBLIC, `anon` and `authenticated`. The Worker (`caredesk_app`) keeps its own grants; no function needed PUBLIC for it (checked in production).
- **Test.** `cloudflare/test/function-grants.test.mjs`: no function executable through PUBLIC, now or for functions added by later migrations. It lists the same 72 functions without the fix.

### 2. Callbacks: a long auto-dialled call led to a second call to the patient

- **Cause.** Production receives no MyOperator webhooks (see "Before go-live", item 2), so a CareDesk dial stays `ringing` until the call log lists it, and MyOperator lists a call only after it ends. The call-log sync closes an unlisted dial as `failed` after 5 minutes. For an auto-dialled callback, `autodial_claim` then puts the callback back in the queue (or marks it `unreachable` on the last attempt). When the call ends and the log shows it connected, the call becomes `completed`, but the callback was no longer `in_progress`, so it was left queued.
- **Impact.** Any auto-dialler call longer than 5 minutes: the patient is called again about an hour later (retry gap with the current settings: 2 attempts in 60 minutes), or is reported unreachable in the MIS although they were reached. The auto-dialler is on in production. No outbound call has run past 5 minutes yet (90th percentile talk time is 80 s), which is why it has not been seen.
- **Fix.** `20261026190200_callback_late_connection.sql`: when a callback's own latest call is confirmed connected (talk time 20 s or more), a `pending` or `unreachable` callback becomes `reached` (SLA met, no further dial, note on the callback). Everything else in `callback_call_ended` is unchanged.
- **Test.** `cloudflare/test/callback-late-connection.test.mjs` replays the production sequence: re-queued then confirmed, last attempt marked unreachable then confirmed, and a short drop-off that must stay queued.
- **Still open while webhooks are missing.** During a call longer than 5 minutes the agent looks free, so the auto-dialler can ring the agent's phone with the next callback mid-call. Turning on the webhooks removes this.

### 3. Desktop notifications for calls and assignments (staff in a background tab)

- **Cause.** Commit `1a9fc20` (26 Oct, 17:25, in a commit titled "AI call summary ...") sent every device notification through the Capacitor plugin meant for the Android app, falling back to the browser only if the plugin failed to load. It always loads in a browser, so desktop users got Capacitor's generic web stand-in.
- **Impact.** Clicking the notification did not open CareDesk or the call; a call notification stayed on screen after the call ended or was dismissed; ids were the first character of the record id (about 16 values), so a later call or case-assignment notice could silently replace an earlier one without alerting.
- **Fix.** `src/lib/call-alerts.js`: the plugin is used only inside the Android app (`Capacitor.isNativePlatform()`); browsers use the Notification API again (click opens the call, closes on call end, re-alerts per call). Android ids are now a stable hash of the record id, and a failed schedule no longer throws.
- **Test.** The 12 incoming-call browser tests pass; 4 failed before the fix.

### 4. Post-service follow-up could message patients at night

- **Cause.** The follow-up added today (`20261026161000`) fires exactly 3 days after service completion, at any hour.
- **Impact.** A service completed at 23:30 sends the patient WhatsApp and e-mail at 23:30 saying "our Care Coordinator will connect with you today", and puts a callback in the coordinator's queue in the middle of the night.
- **Fix.** `20261026190100_patient_followup_daytime.sql`: the minute cron claims a due follow-up only from 09:00 to 19:00 IST (anything due overnight goes at 09:00). The "Trigger follow-up now" button is unchanged.
- **Test.** Added to `cloudflare/test/patient-followup.test.mjs` (08:59 no, 09:00 yes, 18:59 yes, 19:00 no, 02:30 no).

### 5. Garbled character on the patient timeline

- **Cause.** Commit `172c531` (26 Oct) wrote `Â·` instead of `·` in the timeline line for every call ("Outbound call completed Â· answered in 12 s").
- **Fix.** `cloudflare/src/services/myoperator.ts`; `20261026190300_timeline_middle_dot.sql` repairs the 12 timeline rows already saved in production. No other garbled text was found in the code, templates, notifications or call notes.

## Before go-live (actions for you)

1. **Ship this branch.** Merge `claude/nice-galileo-mr667q` into `main` and run `SHIP.bat`. Four migrations, all idempotent and additive; no downtime.
2. **Turn on MyOperator webhooks.** Production has never received a MyOperator webhook: all 64 call events so far came from the call-log sync, and a "No MyOperator call events" alert fired today. Calls are still recorded, but only after they end (5 to 60 s later), so there is no pop-up while a call is ringing, and problem 2 above depends on it. In the MyOperator panel, point the v2 webhook (with `call.ringing`), InCall and AfterCall at `https://hhcs-caredesk.secondmedichost.workers.dev/webhooks/myoperator` with the webhook key (see Settings > Telephony), then make one test call and check that Settings > Telephony shows it.
3. **Query budget (biggest operational risk).** The Cloudflare account's Hyperdrive free plan allows 100,000 queries a day, shared with SM ERP and SM-HBD-CRM; past it every screen shows "Database is unavailable" until 05:30 IST. Measured tonight with nobody signed in, CareDesk's minute cron alone uses about 25 to 30 queries a minute (about 36,000 to 43,000 a day). Staff use during testing added about 20,000 a day; a full team all day will add several times that. Recommended: move the account to Workers Paid (USD 5 a month; no daily Hyperdrive limit, more CPU per request) before go-live. If not, watch Cloudflare > Hyperdrive > Metrics during the first day.
4. **Staff readiness.**
   - Of 18 active logins, 7 signed in during the last 7 days. Neither agent, the coordinator, the medical desk login nor the two Hinduja logins has. Have each person sign in once today (password resets via Settings > Users).
   - Only 3 logins are linked to a MyOperator user (one agent, one supervisor, the administrator). The coordinator and the second agent cannot click-to-call or take auto-dialled callbacks until linked (Settings > Telephony; dialling also links automatically when the MyOperator user has the same e-mail or phone).
   - Click-to-call and the auto-dialler ring the agent's own phone first. 17 dials in the last 7 days were never placed because that ring was not answered (13 of them auto-dialled). Agents need their MyOperator phone with them while marked Available.

## Decisions to confirm (not blocking)

- **Field app shows patient phone numbers.** Today's change (`27a151f`) lets field staff, including Book My Medicare delivery staff, see and call the patient and caller numbers; until today the field app deliberately hid them. Confirm with Hinduja (Data Fiduciary under the DPDP Act).
- **Call recordings go to Groq.** Production's AI key is a Groq key, so call recordings are uploaded to Groq (USA) for transcription and summary. Confirm Hinduja has approved Groq as a sub-processor, or switch the key back to Gemini in Settings.
- **Two-factor sign-in.** No user has enrolled TOTP. Recommended at least for administrator, platform admin, supervisors and the Hinduja logins. Also turn on "Leaked password protection" in Supabase > Authentication.
- **WhatsApp follow-up.** The follow-up WhatsApp is sent as free text. Three days after the last chat it is outside WhatsApp's 24-hour window, so it will usually be refused (logged; the e-mail and the coordinator callback still go). Register a WhatsApp template for T-11 and set its provider template name to send it reliably.

## Later (hygiene)

- `select settings from integration_settings where provider = $1` is the most frequent query in production (several reads per cron run). Loading the settings once per run would save several thousand queries a day.
- Supabase performance advisor: 108 foreign keys without an index and 36 duplicate permissive policies. No effect at today's volume; review after a month of data.
- The note written on a dial closed by the call-log sync says "after 3-hour call-log recovery", but the sync closes it after 5 minutes (since `bd069ed`, 23 Oct).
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
